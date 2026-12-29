import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { browser, startApp, type TestApp } from "./support/app.ts";
import { startTracker } from "./support/downstream.ts";
import { mcpClient } from "./support/mcp.ts";

let app: TestApp;
let tracker: Awaited<ReturnType<typeof startTracker>>;

beforeAll(async () => {
  app = await startApp();
  tracker = await startTracker("v2026_07_28");
  tracker.state.apiKey = "";
  await app.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "none",
  });
  await app.owner("POST", "/api/v1/projects", { slug: "billing", name: "Billing" });
  for (const [project, name, value] of [
    ["default", "OPENAI_KEY", "sk-openai"],
    ["billing", "STRIPE_KEY", "sk_test_123"],
    ["billing", "STRIPE_WEBHOOK", "whsec_1"],
  ]) {
    await app.owner("POST", "/api/v1/secrets", {
      project,
      name,
      value,
      note: `Note about ${name}`,
      tags: ["payments"],
    });
  }
});
afterAll(async () => {
  await app.close();
  await tracker.close();
});

describe("secrets for agents", () => {
  it("lets an agent read exactly what was granted and nothing else", async () => {
    const agent = await app.createAgent([{ capability: "secrets.read.billing.STRIPE_KEY" }]);
    const read = await agent.call("GET", "/secrets/billing/STRIPE_KEY");
    expect(read.body).toMatchObject({ value: "sk_test_123", note: "Note about STRIPE_KEY" });
    expect((await agent.call("GET", "/secrets/billing/STRIPE_WEBHOOK")).status).toBe(403);
    const write = await agent.call("PUT", "/secrets/billing/STRIPE_KEY", { value: "x" });
    expect(write.status).toBe(403);
    // A name that does not exist looks the same as one that is not granted.
    const unknown = await agent.call("GET", "/secrets/billing/NOTHING");
    expect(unknown.status).toBe(403);
  });

  it("covers a project or the whole vault with a wildcard", async () => {
    const billing = await app.createAgent([{ capability: "secrets.read.billing.*" }]);
    expect((await billing.call("GET", "/secrets/billing/STRIPE_WEBHOOK")).status).toBe(200);
    expect((await billing.call("GET", "/secrets/default/OPENAI_KEY")).status).toBe(403);
    const all = await app.createAgent([{ capability: "secrets.read.*" }]);
    expect((await all.call("GET", "/secrets/default/OPENAI_KEY")).status).toBe(200);
  });

  it("lets an agent read a secret with the longest name", async () => {
    const name = "A".repeat(128);
    await app.owner("POST", "/api/v1/secrets", { project: "default", name, value: "long" });
    const agent = await app.createAgent([{ capability: `secrets.read.default.${name}` }]);
    expect((await agent.call("GET", `/secrets/default/${name}`)).body.value).toBe("long");
  });

  it("lets an agent add a secret with its details when it may write", async () => {
    const agent = await app.createAgent([{ capability: "secrets.write.billing.*" }]);
    const written = await agent.call("PUT", "/secrets/billing/PADDLE_KEY", {
      value: "pdl_1",
      note: "Created by the agent",
      expiresAt: "2099-01-01T00:00:00Z",
    });
    expect(written.body).toMatchObject({ name: "PADDLE_KEY", note: "Created by the agent" });
    expect((await agent.call("GET", "/secrets/billing/PADDLE_KEY")).status).toBe(403);
  });

  it("stops handing out an expired secret and says so", async () => {
    await app.owner("POST", "/api/v1/secrets", {
      name: "OLD_KEY",
      value: "old",
      expiresAt: "2020-01-01T00:00:00Z",
    });
    const agent = await app.createAgent([{ capability: "secrets.read.default.OLD_KEY" }]);
    const read = await agent.call("GET", "/secrets/default/OLD_KEY");
    expect(read.status).toBe(410);
    const listed = await mcpClient(app, agent.token).tool("list_secrets", {});
    expect(listed.text).toContain("default/OLD_KEY [read]");
    expect(listed.text).toContain("expired 2020-01-01");
  });

  it("describes secrets over MCP without their values", async () => {
    const agent = await app.createAgent([{ capability: "secrets.read.*" }]);
    const listed = await mcpClient(app, agent.token).tool("list_secrets", { project: "billing" });
    expect(listed.text).toContain("billing/STRIPE_KEY [read]");
    expect(listed.text).toContain("Note about STRIPE_KEY");
    expect(listed.text).toContain("tags: payments");
    expect(listed.text).toContain("access-layer run --secret billing/");
    expect(listed.text).not.toContain("sk_test_123");
    expect(listed.text).not.toContain("OPENAI_KEY");
  });
});

describe("grants", () => {
  it("keeps the server wildcard for dotted and long tool names", async () => {
    const agent = await app.createAgent([{ capability: "tools.tracker.*" }]);
    for (const name of ["issues.by_repo.list", "a.".repeat(160) + "list"]) {
      // A covered name reaches the catalog lookup, even if the server has no such tool.
      const missing = await agent.call("POST", `/tools/tracker/${name}`, { arguments: {} });
      expect(missing.body._tag).toBe("UpstreamError");
      const other = await agent.call("POST", `/tools/tracker2/${name}`, { arguments: {} });
      expect(other.status).toBe(403);
    }
  });

  it("applies constraints to the arguments", async () => {
    const agent = await app.createAgent([
      { capability: "tools.tracker.create_issue", constraints: { repo: "acme/web" } },
    ]);
    const args = (repo: string) => ({ arguments: { repo, title: "Hi" } });
    expect((await agent.call("POST", "/tools/tracker/create_issue", args("acme/web"))).status).toBe(
      200,
    );
    const refused = await agent.call("POST", "/tools/tracker/create_issue", args("acme/api"));
    expect(refused.status).toBe(403);
    expect(refused.body.message).toContain('allows only repo: "acme/web"');
  });

  it("refuses a limit that it does not understand", async () => {
    const agent = await app.createAgent([]);
    const capability = "tools.tracker.create_issue";
    for (const grant of [
      { capability, constraints: { repo: { equals: "acme/web" } } },
      { capability, constraints: { repo: {} } },
      { capability, constraint: { repo: "acme/web" } },
      { capability, expires: "2030-01-01T00:00:00Z" },
    ]) {
      const added = await app.owner("POST", `/api/v1/agents/${agent.id}/grants`, grant);
      expect([grant, added.status]).toEqual([grant, 400]);
    }
    expect((await agent.call("GET", "/access")).body.tools).toEqual([]);
  });

  it("cannot be revoked from another organization", async () => {
    const open = await startApp({ signups: "open" });
    const agent = await open.createAgent([{ capability: "secrets.read.*" }]);
    const detail = await open.owner("GET", `/api/v1/agents/${agent.id}`);
    const stranger = browser(open.fetch);
    await stranger("POST", "/api/auth/sign-up/email", {
      name: "Eve",
      email: "eve@example.com",
      password: "a long password",
    });
    const created = await stranger("POST", "/api/auth/organization/create", {
      name: "Evil",
      slug: "evil",
    });
    await stranger("POST", "/api/auth/organization/set-active", {
      organizationId: created.body.id,
    });
    const own = await stranger("POST", "/api/v1/agents", { name: "Mine" });
    const [grant] = detail.body.grants;
    const path = `/api/v1/agents/${own.body.id}/grants/${grant.id}`;
    expect((await stranger("DELETE", path)).status).toBe(404);
    expect((await open.owner("GET", `/api/v1/agents/${agent.id}`)).body.grants).toHaveLength(1);
    await open.close();
  });

  it("stops working when it is revoked", async () => {
    const agent = await app.createAgent([{ capability: "tools.tracker.add" }]);
    const detail = await app.owner("GET", `/api/v1/agents/${agent.id}`);
    const [grant] = detail.body.grants;
    await app.owner("DELETE", `/api/v1/agents/${agent.id}/grants/${grant.id}`);
    const call = await agent.call("POST", "/tools/tracker/add", { arguments: { a: 1, b: 2 } });
    expect(call.status).toBe(403);
  });

  it("turns a request into a temporary grant", async () => {
    const agent = await app.createAgent([]);
    const ask = (expiresInMinutes: number) =>
      mcpClient(app, agent.token).tool("request_access", {
        capabilities: ["tools.tracker.add"],
        reason: "I need to add numbers",
        expiresInMinutes,
      });
    await ask(600);
    const asked = await ask(30);
    expect(asked.text).toContain("Asked for tools.tracker.add");
    const requests = await app.owner("GET", "/api/v1/requests");
    const [request, ...others] = requests.body.filter(
      (entry: { agentId: string }) => entry.agentId === agent.id,
    );
    expect(others).toEqual([]);
    expect(request).toMatchObject({ reason: "I need to add numbers", expiresInMinutes: 30 });
    await app.owner("POST", `/api/v1/requests/${request.id}`, { decision: "approve" });
    const access = await agent.call("GET", "/access");
    expect(access.body.tools).toHaveLength(1);
    const detail = await app.owner("GET", `/api/v1/agents/${agent.id}`);
    const minutes = (Date.parse(detail.body.grants[0].expiresAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(25);
    expect(minutes).toBeLessThanOrEqual(30);
  });
});

describe("the audit log", () => {
  it("has every access, chained and without values", async () => {
    const agent = await app.createAgent([{ capability: "secrets.read.billing.STRIPE_KEY" }]);
    await agent.call("GET", "/secrets/billing/STRIPE_KEY");
    await agent.call("GET", "/secrets/default/OPENAI_KEY");
    const log = await app.owner("GET", `/api/v1/audit?actorId=${agent.id}`);
    expect(
      log.body.map((entry: Record<string, unknown>) => [entry["action"], entry["outcome"]]),
    ).toEqual([
      ["secret.access", "denied"],
      ["secret.read", "ok"],
    ]);
    const all = await app.owner("GET", "/api/v1/audit?limit=1000");
    expect(JSON.stringify(all.body)).not.toMatch(/sk_test_123|sk-openai|whsec_1/u);
    const verified = await app.owner("GET", "/api/v1/audit/verify");
    expect(verified.body).toMatchObject({ valid: true, brokenAt: null });
  });
});
