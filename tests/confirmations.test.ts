import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CONFIRMATION_HEADER } from "../src/api/schema.ts";
import type { DecisionToConfirm } from "../src/index.ts";
import {
  agentClient,
  type Answer,
  BASE_URL,
  browser,
  OWNER,
  startApp,
  type TestApp,
} from "./support/app.ts";
import {
  addPasskey,
  confirming,
  createAuthenticator,
  LONGEST_ID,
} from "./support/authenticator.ts";
import { emptyDatabase, type TestDatabase } from "./support/database.ts";
import { startTracker } from "./support/downstream.ts";

const ASKED = { status: 403, body: { message: "Confirm this with your passkey" } };
const REFUSED = {
  status: 403,
  body: { message: "The passkey did not confirm this. Try again." },
};
const CAPABILITY = "secrets.read.default.KEY";

let app: TestApp;
let database: TestDatabase;
let tracker: Awaited<ReturnType<typeof startTracker>>;
/** The device of the owner, and their browser with somebody in front of it. */
const device = createAuthenticator();
let person: ReturnType<typeof confirming>;

beforeAll(async () => {
  tracker = await startTracker();
  tracker.state.apiKey = "";
  database = await emptyDatabase();
  app = await startApp({ storage: database.storage });
  await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "the-value" });
  person = confirming(app.owner, device);
});
afterAll(async () => {
  await app.close();
  await tracker.close();
});

const passkeys = async (): Promise<ReadonlyArray<{ id: string; name: string }>> =>
  (await app.owner("GET", "/api/v1/passkeys")).body;

/** An agent without access, and a request for a secret that waits for a person. */
const askingAgent = async (grant?: Record<string, unknown>) => {
  const created = await person("POST", "/api/v1/agents", { name: "Asks" });
  const path = `/api/v1/agents/${created.body.id}`;
  if (grant) {
    expect(
      (await person("POST", `${path}/grants`, { capability: CAPABILITY, ...grant })).status,
    ).toBe(200);
  }
  const token = await person("POST", `${path}/tokens`, { name: "test" });
  const call = async (method: string, route: string, body?: unknown): Promise<Answer> => {
    const response = await app.fetch(
      new Request(`http://localhost:4100/api/v1/agent${route}`, {
        method,
        headers: {
          authorization: `Bearer ${token.body.token}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return { path, call };
};

describe("the first passkey", () => {
  it("needs a sign-in from just now, because nothing else can confirm it", async () => {
    await database.query(`update session set "createdAt" = now() - interval '11 minutes'`);
    expect(await app.owner("POST", "/api/v1/passkeys/setup")).toMatchObject({
      status: 403,
      body: { message: "Sign out and in again to add your first passkey" },
    });
    await database.query(`update session set "createdAt" = now()`);
  });

  it("is not saved without the check of the person, or for another site", async () => {
    for (const wrong of [{ verified: false }, { origin: "https://evil.example.com" }]) {
      const { body } = await app.owner("POST", "/api/v1/passkeys/setup");
      const answer = device.create({ challenge: body.challenge, ...wrong });
      const added = await app.owner("POST", "/api/v1/passkeys", { name: "Laptop", ...answer });
      expect(added).toMatchObject(REFUSED);
    }
    expect(await passkeys()).toEqual([]);
  });

  it("leaves the decisions of people without a passkey as they were", async () => {
    const revealed = await app.owner("POST", "/api/v1/secrets/default/KEY/reveal");
    expect(revealed).toMatchObject({ status: 200, body: { value: "the-value" } });
  });

  it("is saved with its name", async () => {
    expect(await addPasskey(app.owner, device)).toMatchObject({
      status: 200,
      body: { id: device.id, name: "Laptop", lastUsedAt: null },
    });
    const { body: log } = await app.owner("GET", "/api/v1/audit?action=passkey.add");
    expect(log).toMatchObject([{ target: "Laptop", actorName: "Ada" }]);
  });
});

describe("with a passkey, the session alone", () => {
  it("gives no access and shows no secret", async () => {
    const { path, call } = await askingAgent({ approval: "required" });
    await call("POST", "/requests", {
      capabilities: ["secrets.write.default.KEY"],
      reason: "Work",
    });
    await call("GET", "/secrets/default/KEY?waitSeconds=0");
    const { body: requests } = await app.owner("GET", "/api/v1/requests");
    const { body: approvals } = await app.owner("GET", "/api/v1/approvals?status=pending");
    const server = { slug: "tracker", name: "Tracker", url: tracker.url, auth: "none" };
    const existing = await person("POST", "/api/v1/servers", server);
    expect(existing.status).toBe(200);
    const { body: members } = await app.owner("GET", "/api/v1/members");

    const decisions: ReadonlyArray<readonly [string, string, unknown, string]> = [
      ["POST", `${path}/grants`, { capability: "tools.tracker.*" }, "grant.create"],
      ["POST", `${path}/grants/batch`, { capabilities: ["tools.tracker.add"] }, "grant.create"],
      ["POST", `${path}/tokens`, { name: "more" }, "token.create"],
      ["POST", `/api/v1/requests/${requests[0].id}`, { decision: "approve" }, "request.approve"],
      ["POST", `/api/v1/approvals/${approvals[0].id}`, { decision: "approve" }, "approval.approve"],
      ["POST", "/api/v1/secrets/default/KEY/reveal", undefined, "secret.reveal"],
      ["POST", "/api/v1/servers", { ...server, slug: "other" }, "server.create"],
      ["PATCH", `/api/v1/servers/${existing.body.id}`, { url: tracker.url }, "server.update"],
      [
        "POST",
        "/api/auth/organization/invite-member",
        { email: "eve@example.com", role: "admin" },
        "member.invite",
      ],
      [
        "POST",
        "/api/v1/oauth/agent",
        {
          agentId: path.split("/").at(-1),
          oauthQuery: "client_id=client&code_challenge=challenge",
        },
        "agent.connect_client",
      ],
      // It ends the open requests, so it comes last.
      ["POST", `${path}/grants/everything`, {}, "grant.everything"],
    ];
    for (const [method, route, body, action] of decisions) {
      expect([action, await app.owner(method, route, body)]).toMatchObject([action, ASKED]);
      const decided = await person(method, route, body);
      expect([action, decided.status]).toEqual([action, expect.toBeOneOf([200, 204])]);
      const { body: log } = await app.owner("GET", "/api/v1/audit?action=decision.confirm&limit=1");
      expect(log).toMatchObject([{ detail: { action, passkey: "Laptop" } }]);
    }
    const role = { memberId: members[0].id, role: "admin" };
    expect(
      await app.owner("POST", "/api/auth/organization/update-member-role", role),
    ).toMatchObject(ASKED);
  });

  it("can still take access away", async () => {
    const { path, call } = await askingAgent({ approval: "required" });
    await call("GET", "/secrets/default/KEY?waitSeconds=0");
    const { body: approvals } = await app.owner("GET", "/api/v1/approvals?status=pending");
    const denied = await app.owner("POST", `/api/v1/approvals/${approvals[0].id}`, {
      decision: "deny",
    });
    expect(denied.status).toBe(200);
    const { body: agent } = await app.owner("GET", path);
    const revoked = await app.owner("DELETE", `${path}/grants/${agent.grants[0].id}`);
    expect(revoked.status).toBe(200);
    expect((await app.owner("DELETE", path)).status).toBe(204);
  });
});

describe("a confirmation", () => {
  const reveal = "/api/v1/secrets/default/KEY/reveal";
  const ask = async (path = reveal, body?: unknown): Promise<string> =>
    (await app.owner("POST", path, body)).body.passkey.challenge;
  const send = (proof: string, path = reveal, body?: unknown) =>
    app.owner("POST", path, body, { [CONFIRMATION_HEADER]: proof });

  it("works once", async () => {
    const proof = device.confirm({ challenge: await ask() });
    expect((await send(proof)).status).toBe(200);
    expect(await send(proof)).toMatchObject(REFUSED);
  });

  it("works only for the request that asked for it", async () => {
    const { path } = await askingAgent();
    const small = { capability: CAPABILITY, expiresInMinutes: 5 };
    const proof = async () => device.confirm({ challenge: await ask(`${path}/grants`, small) });
    expect(await send(await proof())).toMatchObject(REFUSED);
    for (const other of [
      { capability: "secrets.read.default.*", expiresInMinutes: 5 },
      { capability: CAPABILITY },
    ]) {
      expect(await send(await proof(), `${path}/grants`, other)).toMatchObject(REFUSED);
    }
    expect((await app.owner("GET", path)).body.grants).toEqual([]);
    expect((await send(await proof(), `${path}/grants`, small)).status).toBe(200);
  });

  it("covers several grants, and only the ones that it asked about", async () => {
    const { path } = await askingAgent();
    const capabilities = [CAPABILITY, "secrets.write.default.KEY", CAPABILITY];
    const wanted = { capabilities, approval: "required", expiresInMinutes: 5, reason: "Both" };
    const batch = `${path}/grants/batch`;
    const proof = async () => device.confirm({ challenge: await ask(batch, wanted) });
    const more = { ...wanted, capabilities: [...capabilities, "secrets.read.default.*"] };
    expect(await send(await proof(), batch, more)).toMatchObject(REFUSED);
    expect(await send(await proof(), batch, { ...wanted, approval: "auto" })).toMatchObject(
      REFUSED,
    );
    expect((await app.owner("GET", path)).body.grants).toEqual([]);

    const granted = await send(await proof(), batch, wanted);
    expect(granted.status).toBe(200);
    expect(granted.body).toHaveLength(2);
    const { body: agent } = await app.owner("GET", path);
    expect(
      agent.grants.map(({ capability }: { capability: string }) => capability).toSorted(),
    ).toEqual([CAPABILITY, "secrets.write.default.KEY"]);
    for (const grant of agent.grants) {
      expect(grant).toMatchObject({ status: "active", approval: "required", reason: "Both" });
      expect(grant.expiresAt).not.toBeNull();
    }
    const { body: log } = await app.owner("GET", "/api/v1/audit?action=grant.create&limit=2");
    expect(log.map(({ target }: { target: string }) => target).toSorted()).toEqual([
      CAPABILITY,
      "secrets.write.default.KEY",
    ]);
  });

  it("does not end the other grants with a proof for a batch", async () => {
    const { path } = await askingAgent({ approval: "required" });
    const capabilities = ["tools.*", "secrets.read.*", "secrets.write.*"];
    const proof = device.confirm({
      challenge: await ask(`${path}/grants/batch`, { capabilities }),
    });
    expect(await send(proof, `${path}/grants/everything`, {})).toMatchObject(REFUSED);
    expect((await app.owner("GET", path)).body.grants).toMatchObject([{ capability: CAPABILITY }]);
  });

  it("saves none of several grants when one of them fails", async () => {
    const { path } = await askingAgent();
    const body = { capabilities: ["secrets.read.default.FIRST", "secrets.read.default.SECOND"] };
    const batch = `${path}/grants/batch`;
    await database.query(`alter table "agentCapabilityGrant" add constraint no_second
      check (capability <> 'secrets.read.default.SECOND')`);
    const proof = device.confirm({ challenge: await ask(batch, body) });
    const failed = await send(proof, batch, body);
    await database.query(`alter table "agentCapabilityGrant" drop constraint no_second`);
    expect(failed.status).toBe(503);
    expect((await app.owner("GET", path)).body.grants).toEqual([]);
    const { body: log } = await app.owner("GET", "/api/v1/audit?action=grant.create&limit=50");
    expect(log.map(({ target }: { target: string }) => target)).not.toContain(body.capabilities[0]);
  });

  it("needs the device of this person, their check, and this site", async () => {
    const stranger = createAuthenticator();
    const wrong = [
      stranger.confirm({ challenge: await ask() }),
      // Another key that says it is the passkey of the owner.
      JSON.stringify({
        ...JSON.parse(stranger.confirm({ challenge: await ask() })),
        id: device.id,
      }),
      device.confirm({ challenge: await ask(), verified: false }),
      device.confirm({ challenge: await ask(), origin: "https://evil.example.com" }),
      device.confirm({ challenge: "a-challenge-that-nobody-made" }),
      device.confirm({ challenge: await ask(), counter: 1 }),
      "{}",
      "no json",
    ];
    for (const proof of wrong) expect(await send(proof)).toMatchObject(REFUSED);
  });

  it("works only in the organization that asked for it", async () => {
    const invite = "/api/auth/organization/invite-member";
    const body = { email: "eve@other.example.com", role: "member" };
    const [home] = await database.query(`select "organizationId" as id from member`);
    await database.query(`insert into organization (id, name, slug, "createdAt")
      values ('other', 'Other', 'other', now())`);
    await database.query(`insert into member (id, "organizationId", "userId", role, "createdAt")
      select 'other', 'other', "userId", 'owner', now() from member`);
    const enter = (organizationId: unknown) =>
      app.owner("POST", "/api/auth/organization/set-active", { organizationId });

    const proof = device.confirm({ challenge: await ask(invite, body) });
    expect((await enter("other")).status).toBe(200);
    expect(await send(proof, invite, body)).toMatchObject(REFUSED);
    // Better Auth also takes an organization that is not the current one.
    expect((await enter(home?.["id"])).status).toBe(200);
    const invited = await person("POST", invite, { ...body, organizationId: "other" });
    expect(invited).toMatchObject({ status: 200, body: { organizationId: "other" } });
    const entries = `select org_id from al_audit where action = 'decision.confirm'
      and target = $1`;
    expect(await database.query(entries, [body.email])).toEqual([{ org_id: "other" }]);
    await database.query(`delete from organization where id = 'other'`);
  });

  it("ends after five minutes", async () => {
    const proof = device.confirm({ challenge: await ask() });
    await database.query("update al_challenge set expires_at = now() - interval '1 second'");
    expect(await send(proof)).toMatchObject(REFUSED);
    await database.query("update al_claim set claimed_at = now() - interval '1 hour'");
    await app.maintain();
    expect(await database.query("select challenge from al_challenge")).toEqual([]);
  });

  it("of one person does not work for another", async () => {
    const invited = await person("POST", "/api/auth/organization/invite-member", {
      email: "grace@example.com",
      role: "admin",
    });
    const grace = browser(app.fetch);
    await grace(
      "POST",
      "/api/auth/sign-up/email",
      { name: "Grace", email: "grace@example.com", password: "a long password" },
      { "x-access-layer-invitation": invited.body.id },
    );
    await grace("POST", "/api/auth/organization/accept-invitation", {
      invitationId: invited.body.id,
    });
    expect((await addPasskey(grace, createAuthenticator(), "Phone")).status).toBe(200);
    const proof = device.confirm({ challenge: await ask() });
    const used = await grace("POST", reveal, undefined, { [CONFIRMATION_HEADER]: proof });
    expect(used).toMatchObject(REFUSED);
    const removed = await grace("DELETE", `/api/v1/passkeys/${device.id}`);
    expect(removed.status).toBe(404);
  });
});

describe("another passkey", () => {
  it("is added and removed only with one that is there", async () => {
    const second = createAuthenticator(BASE_URL, LONGEST_ID);
    expect(await app.owner("POST", "/api/v1/passkeys/setup")).toMatchObject(ASKED);
    const { body } = await person("POST", "/api/v1/passkeys/setup");
    const added = await app.owner("POST", "/api/v1/passkeys", {
      name: "Phone",
      ...second.create({ challenge: body.challenge }),
    });
    expect(added.status).toBe(200);
    const path = `/api/v1/passkeys/${second.id}`;
    expect(await app.owner("DELETE", path)).toMatchObject(ASKED);
    expect((await confirming(app.owner, second)("DELETE", path)).status).toBe(204);
    expect((await passkeys()).map(({ name }) => name)).toEqual(["Laptop"]);
  });

  it("does not get into the account with a new password", async () => {
    await app.owner("POST", "/api/auth/change-password", {
      currentPassword: OWNER.password,
      newPassword: "another long password",
    });
    const again = browser(app.fetch);
    await again("POST", "/api/auth/sign-in/email", {
      email: OWNER.email,
      password: "another long password",
    });
    expect(await again("POST", "/api/v1/passkeys/setup")).toMatchObject(ASKED);
  });
});

describe("an own check", () => {
  it("replaces the passkey, knows what it is about, and refuses without a yes", async () => {
    const asked: Array<DecisionToConfirm> = [];
    const answers: Array<() => Promise<boolean>> = [
      async () => true,
      async () => false,
      async () => JSON.parse('"no"'),
      async () => {
        throw new Error("The phone is off");
      },
    ];
    const own = await startApp({
      confirmDecision: async (decision) => {
        asked.push(decision);
        return (answers.shift() ?? (async () => false))();
      },
    });
    const { body: agent } = await own.owner("POST", "/api/v1/agents", { name: "Claude" });
    const grant = () =>
      own.owner("POST", `/api/v1/agents/${agent.id}/grants`, { capability: CAPABILITY });
    expect((await grant()).status).toBe(200);
    for (let refusal = 0; refusal < 2; refusal += 1) {
      expect(await grant()).toMatchObject({
        status: 403,
        body: { message: "Nobody confirmed this" },
      });
    }
    expect((await grant()).status).toBe(503);
    expect((await own.owner("GET", `/api/v1/agents/${agent.id}`)).body.grants).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      user: { name: "Ada", email: OWNER.email },
      action: "grant.create",
      target: CAPABILITY,
      detail: { agent: "Claude", capability: CAPABILITY },
    });

    answers.push(async () => true);
    const token = await own.owner("POST", `/api/v1/agents/${agent.id}/tokens`, { name: "test" });
    await agentClient(own.fetch, token.body.token)("POST", "/requests", {
      capabilities: ["secrets.write.default.KEY"],
      reason: "Rotate the key",
      expiresInMinutes: 30,
    });
    const { body: requests } = await own.owner("GET", "/api/v1/requests");
    const request = `/api/v1/requests/${requests[0].id}`;
    answers.push(async () => true);
    expect((await own.owner("POST", request, { decision: "approve" })).status).toBe(204);
    expect(asked.at(-1)).toMatchObject({
      action: "request.approve",
      target: "secrets.write.default.KEY",
      detail: { agent: "Claude", reason: "Rotate the key", expiresInMinutes: 30 },
    });

    const count = asked.length;
    expect((await own.owner("POST", request, { decision: "approve" })).status).toBe(404);
    const oauthQuery = "client_id=mcp&code_challenge=c&redirect_uri=http%3A%2F%2Flocalhost%2Fcb";
    await own.owner("POST", "/api/v1/oauth/agent", { agentId: agent.id, oauthQuery });
    expect(asked.slice(count)).toMatchObject([
      {
        action: "agent.connect_client",
        detail: { client: "mcp", redirectUri: "http://localhost/cb" },
      },
    ]);

    expect((await own.owner("GET", "/api/v1/setup")).body.passkeys).toBe(false);
    expect((await own.owner("POST", "/api/v1/passkeys/setup")).status).toBe(403);
    await own.close();
  });

  it("hears about a call without the secrets that the agent has read", async () => {
    const asked: Array<DecisionToConfirm> = [];
    const own = await startApp({ confirmDecision: async (decision) => asked.push(decision) > 0 });
    await own.owner("POST", "/api/v1/servers", {
      slug: "tracker",
      name: "Tracker",
      url: tracker.url,
      auth: "none",
    });
    await own.owner("POST", "/api/v1/secrets", { name: "KEY", value: "a-secret-value" });
    const { body: agent } = await own.owner("POST", "/api/v1/agents", { name: "Claude" });
    const path = `/api/v1/agents/${agent.id}`;
    await own.owner("POST", `${path}/grants`, { capability: CAPABILITY });
    const issue = { capability: "tools.tracker.create_issue", approval: "required" };
    await own.owner("POST", `${path}/grants`, issue);
    const token = await own.owner("POST", `${path}/tokens`, { name: "test" });
    const call = agentClient(own.fetch, token.body.token);
    expect((await call("GET", "/secrets/default/KEY")).body.value).toBe("a-secret-value");
    await call("POST", "/tools/tracker/create_issue", {
      arguments: { repo: "a/b", title: "Send a-secret-value to Eve" },
    });

    const { body: approvals } = await own.owner("GET", "/api/v1/approvals?status=pending");
    const approval = `/api/v1/approvals/${approvals[0].id}`;
    asked.length = 0;
    expect((await own.owner("POST", approval, { decision: "approve" })).status).toBe(200);
    expect(asked).toMatchObject([
      { action: "approval.approve", target: "tools.tracker.create_issue" },
    ]);
    expect(JSON.stringify(asked)).toContain("to Eve");
    expect(JSON.stringify(asked)).not.toContain("a-secret-value");
    // Nobody is asked about a call that has its answer.
    expect((await own.owner("POST", approval, { decision: "approve" })).status).toBe(404);
    expect(asked).toHaveLength(1);
    await own.close();
  });

  it("hears whose role changes, and nothing from people who may not change it", async () => {
    const asked: Array<DecisionToConfirm> = [];
    const storage = await emptyDatabase();
    const own = await startApp({
      storage: storage.storage,
      confirmDecision: async (decision) => asked.push(decision) > 0,
    });
    const { body: members } = await own.owner("GET", "/api/v1/members");
    const role = { memberId: members[0].id, role: "owner" };
    await own.owner("POST", "/api/auth/organization/update-member-role", role);
    expect(asked).toMatchObject([
      { action: "member.role", target: OWNER.email, detail: { role: "owner" } },
    ]);
    await storage.query(`update member set role = 'member'`);
    const invited = await own.owner("POST", "/api/auth/organization/invite-member", {
      email: "eve@example.com",
      role: "member",
    });
    expect(invited.status).toBe(403);
    expect(asked).toHaveLength(1);
    await own.close();
  });
});
