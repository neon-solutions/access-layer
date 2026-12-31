import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAgentClient } from "../src/api/client.ts";
import { startApp, type TestApp } from "./support/app.ts";
import { emptyDatabase, type TestDatabase } from "./support/database.ts";
import { listen, startTracker } from "./support/downstream.ts";

const RIGHT = { capability: "agents.grant" };
const KEY = "secrets.read.default.KEY";

let app: TestApp;
let database: TestDatabase;
let server: Awaited<ReturnType<typeof listen>>;
let tracker: Awaited<ReturnType<typeof startTracker>>;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  server = await listen((request) => handle(request));
  database = await emptyDatabase();
  app = await startApp({ baseUrl: server.url, storage: database.storage });
  handle = app.fetch;
  tracker = await startTracker();
  tracker.state.apiKey = "";
  await app.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "none",
  });
  await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "the-value" });
});
afterAll(async () => {
  await app.close();
  await server.close();
  await tracker.close();
});

const activeGrants = async (id: string) =>
  (await app.owner("GET", `/api/v1/agents/${id}`)).body.grants.filter(
    ({ status }: { status: string }) => status === "active",
  );

describe("access to everything", () => {
  const everything = (id: string, body = {}) =>
    app.owner("POST", `/api/v1/agents/${id}/grants/everything`, body);

  it("replaces the grants that ask or limit, and the open requests", async () => {
    const agent = await app.createAgent([
      { capability: "tools.tracker.*" },
      { capability: "tools.tracker.delete_repo", approval: "required" },
      { capability: "tools.tracker.create_issue", constraints: { repo: "acme/web" } },
      { capability: "secrets.read.default.*", approval: "required", expiresInMinutes: 5 },
      RIGHT,
    ]);
    await agent.call("POST", "/requests", { capabilities: [KEY], reason: "Needed" });
    expect((await agent.call("GET", "/secrets/default/KEY")).status).not.toBe(200);

    expect(await everything(agent.id, { reason: "Runs the company" })).toMatchObject({
      status: 200,
      body: [
        { capability: "tools.*", approval: "auto", expiresAt: null, reason: "Runs the company" },
        { capability: "secrets.read.*" },
        { capability: "secrets.write.*" },
      ],
    });
    const grants = await activeGrants(agent.id);
    expect(grants.map(({ capability }: { capability: string }) => capability).toSorted()).toEqual([
      "agents.grant",
      "secrets.read.*",
      "secrets.write.*",
      "tools.*",
    ]);
    const { body: requests } = await app.owner("GET", "/api/v1/requests");
    expect(requests.filter(({ agentId }: { agentId: string }) => agentId === agent.id)).toEqual([]);

    const call = (tool: string, args: unknown) =>
      agent.call("POST", `/tools/tracker/${tool}`, { arguments: args });
    expect((await call("delete_repo", { repo: "a/b" })).status).toBe(200);
    expect((await call("create_issue", { repo: "other/repo", title: "Hi" })).status).toBe(200);
    expect((await agent.call("GET", "/secrets/default/KEY")).body.value).toBe("the-value");
    expect((await agent.call("PUT", "/secrets/default/NEW", { value: "x" })).status).toBe(200);
  });

  it("can ask a person for every use", async () => {
    const agent = await app.createAgent([{ capability: KEY }]);
    expect((await everything(agent.id, { approval: "required" })).status).toBe(200);
    expect((await agent.call("GET", "/secrets/default/KEY")).body._tag).toBe("ApprovalPending");
  });

  it("takes no end, because the earlier grants would not come back", async () => {
    const agent = await app.createAgent([]);
    expect((await everything(agent.id, { expiresInMinutes: 5 })).status).toBe(400);
  });

  it("does nothing for an agent that somebody deletes at the same time", async () => {
    const { id } = await app.createAgent([{ capability: KEY }], "Ending");
    const [{ org_id }] = await database.query("select org_id from al_audit_head");
    const [, granted] = await database.overlap(org_id, [
      () => app.owner("DELETE", `/api/v1/agents/${id}`),
      () => everything(id),
    ]);
    expect([200, 404]).toContain(granted?.status);
    expect(
      await database.query(
        `select id from "agentCapabilityGrant" where "agentId" = $1 and status = 'active'`,
        [id],
      ),
    ).toEqual([]);
  });
});

describe("an agent that gives access to other agents", () => {
  const giver = (grants: Parameters<TestApp["createAgent"]>[0], name: string) =>
    app.createAgent([RIGHT, ...grants], name);

  it("passes on its own access", async () => {
    const lead = await giver([{ capability: "tools.*" }, { capability: "secrets.read.*" }], "Lead");
    const helper = await app.createAgent([], "Helper");
    const client = createAgentClient({ baseUrl: server.url, token: lead.token });
    const granted = await client.grantAccess({
      agent: "Helper",
      capabilities: [KEY, "tools.tracker.*", KEY],
      reason: "Weekly report",
      expiresInMinutes: 60,
    });
    expect(granted).toMatchObject([
      { capability: KEY, approval: "auto", reason: "From Lead: Weekly report" },
      { capability: "tools.tracker.*" },
    ]);
    expect(granted.every(({ expiresAt }) => expiresAt !== null)).toBe(true);
    expect((await helper.call("GET", "/secrets/default/KEY")).body.value).toBe("the-value");
    const { body: log } = await app.owner("GET", `/api/v1/audit?actorId=${lead.id}`);
    expect(log).toMatchObject([
      { action: "grant.create", target: "tools.tracker.*", actorName: "Lead" },
      { action: "grant.create", target: KEY, detail: { agent: "Helper" } },
    ]);
  });

  it("needs the right to do it", async () => {
    const agent = await app.createAgent([{ capability: KEY }], "Without");
    await app.createAgent([], "Other");
    const body = { agent: "Other", capabilities: [KEY], reason: "Why" };
    expect((await agent.call("POST", "/grants", body)).status).toBe(403);
    // The answer does not say which agents exist.
    const unknown = await agent.call("POST", "/grants", { ...body, agent: "Nobody" });
    expect(unknown).toMatchObject({ status: 403 });
    expect(unknown.body.message).not.toContain("Other");
    const { body: log } = await app.owner("GET", `/api/v1/audit?actorId=${agent.id}`);
    expect(log[0]).toMatchObject({ action: "agent.grant", outcome: "denied" });
  });

  it("cannot pass on more than it has", async () => {
    const lead = await giver(
      [
        { capability: "tools.tracker.*" },
        { capability: "tools.tracker.delete_repo", approval: "required" },
        { capability: "tools.tracker.create_issue", constraints: { repo: "acme/web" } },
        { capability: KEY },
      ],
      "Limited",
    );
    const target = await app.createAgent([], "Target");
    const give = (...capabilities: ReadonlyArray<string>) =>
      lead.call("POST", "/grants", { agent: "Target", capabilities, reason: "Why" });
    for (const capability of [
      "tools.*",
      "tools.tracker.*",
      "tools.tracker.delete_repo",
      "tools.tracker.create_issue",
      "secrets.read.default.*",
      "secrets.write.default.KEY",
      "agents.grant",
    ]) {
      const refused = await give(KEY, capability);
      expect(refused.status).toBe(403);
      expect(refused.body.message).toContain(capability);
    }
    expect(await activeGrants(target.id)).toEqual([]);
    expect((await give(KEY, "tools.tracker.add")).status).toBe(200);
  });

  it("cannot give access for longer than it has it", async () => {
    const lead = await giver([{ capability: KEY, expiresInMinutes: 5 }], "Short");
    await app.createAgent([], "Long");
    const body = { agent: "Long", capabilities: [KEY], reason: "Why", expiresInMinutes: 600 };
    const { body: granted } = await lead.call("POST", "/grants", body);
    const own = (await activeGrants(lead.id)).find(
      ({ capability }: { capability: string }) => capability === KEY,
    );
    expect(granted[0].expiresAt).toBe(own.expiresAt);
  });

  it("names the agents, and refuses itself and a name that two agents have", async () => {
    const lead = await giver([{ capability: KEY }], "Namer");
    await app.createAgent([], "Twin");
    await app.createAgent([], "Twin");
    const give = (agent: string) =>
      lead.call("POST", "/grants", { agent, capabilities: [KEY], reason: "Why" });
    const unknown = await give("Nobody");
    expect(unknown).toMatchObject({ status: 404 });
    expect(unknown.body.message).toContain("Twin");
    expect((await give("Namer")).status).toBe(404);
    expect((await give("Twin")).body.message).toContain("Several agents");
  });

  it("asks a person when its right says so", async () => {
    const lead = await app.createAgent(
      [{ ...RIGHT, approval: "required" }, { capability: KEY }],
      "Careful",
    );
    const target = await app.createAgent([], "Waiting");
    const body = { agent: "Waiting", capabilities: [KEY], reason: "Why" };
    // Nobody has to answer a request that cannot work.
    const impossible = { ...body, capabilities: ["secrets.write.default.KEY"] };
    expect((await lead.call("POST", "/grants", impossible)).status).toBe(403);
    const pending = await lead.call("POST", "/grants", body);
    expect(pending.body._tag).toBe("ApprovalPending");
    expect(await activeGrants(target.id)).toEqual([]);
    const approval = `/api/v1/approvals/${pending.body.approvalId}`;
    expect((await app.owner("GET", approval)).body).toMatchObject({
      capability: "agents.grant",
      arguments: body,
    });
    await app.owner("POST", approval, { decision: "approve" });
    expect((await lead.call("POST", "/grants", body)).status).toBe(200);
    expect(await activeGrants(target.id)).toMatchObject([{ capability: KEY }]);
  });

  it("needs a new approval for another agent with the same name", async () => {
    const lead = await app.createAgent(
      [{ ...RIGHT, approval: "required" }, { capability: KEY }],
      "Asking",
    );
    const first = await app.createAgent([], "Reports");
    const body = { agent: "Reports", capabilities: [KEY], reason: "Why" };
    const { body: pending } = await lead.call("POST", "/grants", body);
    await app.owner("POST", `/api/v1/approvals/${pending.approvalId}`, { decision: "approve" });
    await app.owner("PATCH", `/api/v1/agents/${first.id}`, { name: "Old reports" });
    const second = await app.createAgent([], "Reports");
    expect((await lead.call("POST", "/grants", body)).body._tag).toBe("ApprovalPending");
    expect(await activeGrants(second.id)).toEqual([]);
  });

  it.each([KEY, RIGHT.capability])("waits for an open change that ends its %s", async (lost) => {
    const target = await app.createAgent([], `Without ${lost}`);
    const lead = await giver([{ capability: KEY }], `Losing ${lost}`);
    const own = (await activeGrants(lead.id)).find(
      ({ capability }: { capability: string }) => capability === lost,
    );
    const [{ org_id }] = await database.query("select org_id from al_audit_head");
    // The first call of an agent writes when it was last used, which would already wait.
    await lead.call("GET", "/access");
    const answers = await database.overlap(org_id, [
      () => app.owner("DELETE", `/api/v1/agents/${lead.id}/grants/${own.id}`),
      () =>
        lead.call("POST", "/grants", {
          agent: `Without ${lost}`,
          capabilities: [KEY],
          reason: "Why",
        }),
    ]);
    const { body: entries } = await app.owner("GET", "/api/v1/audit?limit=2");
    const log = entries.map(({ action }: { action: string }) => action).toReversed();
    // PGlite can finish the second change first. Then the agent still had its access.
    expect([
      [200, 403, "grant.revoke", "agent.grant", 0],
      [200, 200, "grant.create", "grant.revoke", 1],
    ]).toContainEqual([
      ...answers.map(({ status }) => status),
      ...log,
      (await activeGrants(target.id)).length,
    ]);
  });

  it("does not outlast a shorter right that starts at the same time", async () => {
    const target = await app.createAgent([], "Shortened");
    const lead = await giver([{ capability: KEY }], "Shortening");
    const [{ org_id }] = await database.query("select org_id from al_audit_head");
    await lead.call("GET", "/access");
    const body = { agent: "Shortened", capabilities: [KEY], reason: "Why" };
    const [short, given] = await database.overlap(org_id, [
      () =>
        app.owner("POST", `/api/v1/agents/${lead.id}/grants`, { ...RIGHT, expiresInMinutes: 5 }),
      () => lead.call("POST", "/grants", body),
    ]);
    const { body: entries } = await app.owner("GET", "/api/v1/audit?limit=2");
    const [current] = await activeGrants(target.id);
    // PGlite can run them in any order.
    expect([
      [403, "agent.grant", undefined],
      [200, "grant.create", null],
      [200, "grant.create", short?.body.expiresAt],
    ]).toContainEqual([given?.status, entries[0].action, current?.expiresAt]);
    const lasting = entries[0].actorName === "Shortening" && current?.expiresAt === null;
    expect(lasting).toBe(false);
  });

  it("gives nothing to an agent that somebody deletes at the same time", async () => {
    const target = await app.createAgent([], "Deleted");
    const lead = await giver([{ capability: KEY }], "Deleting");
    const [{ org_id }] = await database.query("select org_id from al_audit_head");
    await lead.call("GET", "/access");
    const [, given] = await database.overlap(org_id, [
      () => app.owner("DELETE", `/api/v1/agents/${target.id}`),
      () => lead.call("POST", "/grants", { agent: "Deleted", capabilities: [KEY], reason: "Why" }),
    ]);
    expect([200, 404]).toContain(given?.status);
    const left = await database.query(
      `select id from "agentCapabilityGrant" where "agentId" = $1 and status = 'active'`,
      [target.id],
    );
    expect(left).toEqual([]);
  });

  it("logs a refusal after the answer of a person", async () => {
    const lead = await app.createAgent(
      [{ ...RIGHT, approval: "required" }, { capability: KEY }],
      "Changed",
    );
    await app.createAgent([], "Unlucky");
    const body = { agent: "Unlucky", capabilities: [KEY], reason: "Why" };
    const pending = await lead.call("POST", "/grants", body);
    await app.owner("POST", `/api/v1/approvals/${pending.body.approvalId}`, {
      decision: "approve",
    });
    await app.owner("POST", `/api/v1/agents/${lead.id}/grants`, {
      capability: KEY,
      approval: "required",
    });
    expect((await lead.call("POST", "/grants", body)).status).toBe(403);
    const { body: entries } = await app.owner("GET", "/api/v1/audit?action=agent.grant&limit=1");
    expect(entries).toMatchObject([
      {
        outcome: "denied",
        actorName: "Changed",
        detail: { agent: "Unlucky", capabilities: [KEY] },
      },
    ]);
  });
});
