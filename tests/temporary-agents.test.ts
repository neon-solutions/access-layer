import { setTimeout } from "node:timers/promises";

import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { registerAgent, signRequest } from "../src/cli/agent-key.ts";
import { agentClient, startApp, type TestApp } from "./support/app.ts";
import { emptyDatabase, type TestDatabase } from "./support/database.ts";
import { listen } from "./support/downstream.ts";

let app: TestApp;
let database: TestDatabase;
let server: Awaited<ReturnType<typeof listen>>;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  server = await listen((request) => handle(request));
  database = await emptyDatabase();
  app = await startApp({ baseUrl: server.url, storage: database.storage });
  handle = app.fetch;
  await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "value" });
});
afterAll(async () => {
  await app.close();
  await server.close();
});

const endIn = (id: string, seconds: number) =>
  database.query(`update agent set "endsAt" = now() + $1 * interval '1 second' where id = $2`, [
    seconds,
    id,
  ]);

/** An agent for an hour that may read the secret, with a token. */
const temporaryAgent = async (name: string, grant: Record<string, unknown> = {}) => {
  const { body } = await app.owner("POST", "/api/v1/agents", { name, expiresInMinutes: 60 });
  const path = `/api/v1/agents/${body.id}`;
  const capability = "secrets.read.default.KEY";
  expect((await app.owner("POST", `${path}/grants`, { capability, ...grant })).status).toBe(200);
  const token = await app.owner("POST", `${path}/tokens`, { name: "test" });
  const call = agentClient(app.fetch, token.body.token, server.url);
  return { id: String(body.id), path, expiresAt: String(body.expiresAt), call };
};

describe("a temporary agent", () => {
  it("works until its time is over, and loses everything then", async () => {
    const { id, path, expiresAt, call } = await temporaryAgent("For an hour");
    const minutes = (Date.parse(expiresAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(59);
    expect(minutes).toBeLessThanOrEqual(60);
    expect((await call("GET", "/secrets/default/KEY")).body.value).toBe("value");

    await endIn(id, -1);
    const late = await call("GET", "/secrets/default/KEY");
    expect(late).toMatchObject({ status: 401, body: { message: "This agent expired" } });
    // Nobody can give it more access or another credential.
    expect((await app.owner("GET", path)).status).toBe(404);
    expect((await app.owner("POST", `${path}/tokens`, { name: "again" })).status).toBe(404);
    const { body: agents } = await app.owner("GET", "/api/v1/agents");
    expect(agents.map((agent: { id: string }) => agent.id)).not.toContain(id);
    const { body: overview } = await app.owner("GET", "/api/v1/overview");
    expect(overview).toMatchObject({ agents: 0, agentHasConnected: false });

    expect((await app.maintain()).ran).toBe(true);
    expect(await database.query("select status from agent where id = $1", [id])).toEqual([
      { status: "revoked" },
    ]);
    const grants = `select distinct status from "agentCapabilityGrant" where "agentId" = $1`;
    expect(await database.query(grants, [id])).toEqual([{ status: "revoked" }]);
    const tokens = "select id from al_agent_token where agent_id = $1";
    expect(await database.query(tokens, [id])).toEqual([]);
    const { body: log } = await app.owner("GET", "/api/v1/audit?action=agent.expire");
    expect(log).toMatchObject([{ target: "For an hour", detail: { agentId: id } }]);
  });

  it("does not keep the maintenance from the other agents when its removal fails", async () => {
    const stuck = await temporaryAgent("Stuck");
    const next = await temporaryAgent("Next");
    await endIn(stuck.id, -2);
    await endIn(next.id, -1);
    await database.query("update al_claim set claimed_at = now() - interval '1 hour'");
    await database.query(`create function refuse() returns trigger language plpgsql as
      $$ begin raise exception 'refused'; end $$`);
    await database.query(`create trigger refuse before update on agent for each row
      when (new.name = 'Stuck' and new.status = 'revoked') execute function refuse()`);
    expect((await app.maintain()).ran).toBe(true);
    const statuses = await database.query("select name, status from agent where id = any($1)", [
      [stuck.id, next.id],
    ]);
    expect(Object.fromEntries(statuses.map(({ name, status }) => [name, status]))).toEqual({
      Stuck: "active",
      Next: "revoked",
    });
    await database.query("drop trigger refuse on agent");
  });

  it("stays out with its own key too, however often it signs a request", async () => {
    const { key, url } = await Effect.runPromise(
      registerAgent({ baseUrl: server.url, name: "Codex", hostName: "laptop", capabilities: [] }),
    );
    const accepted = await app.owner("POST", `/api/v1/claims/${key.agentId}`, {
      code: new URL(url).searchParams.get("code"),
      decision: "approve",
      expiresInMinutes: 30,
    });
    expect(accepted.status).toBe(204);
    const access = async () => {
      const token = await Effect.runPromise(signRequest({ baseUrl: server.url, key }));
      return (await agentClient(app.fetch, token, server.url)("GET", "/access")).status;
    };
    expect(await access()).toBe(200);
    await endIn(key.agentId, -1);
    expect([await access(), await access()]).toEqual([401, 401]);
    // The key does not come back after the removal either.
    await database.query("update al_claim set claimed_at = now() - interval '1 hour'");
    expect((await app.maintain()).ran).toBe(true);
    expect([await access(), await access()]).toEqual([401, 401]);
  });

  it("gets nothing for a call that a person approves after its time", async () => {
    const { id, call } = await temporaryAgent("Slow", { approval: "required" });
    await endIn(id, 2);
    const waiting = call("GET", "/secrets/default/KEY?waitSeconds=20");
    await setTimeout(2_100);
    const { body: open } = await app.owner("GET", "/api/v1/approvals");
    const approved = await app.owner("POST", `/api/v1/approvals/${open[0].id}`, {
      decision: "approve",
    });
    expect(approved.status).toBe(200);
    expect(await waiting).toMatchObject({ status: 403, body: { message: "This agent expired" } });
    const { body: log } = await app.owner("GET", "/api/v1/audit?outcome=denied");
    expect(log).toMatchObject([{ action: "secret.access", detail: { expired: true } }]);
  });

  it("hears that it expired when nobody answers in its time", async () => {
    const { id, call } = await temporaryAgent("Unanswered", { approval: "required" });
    await endIn(id, 1);
    expect(await call("GET", "/secrets/default/KEY?waitSeconds=2")).toMatchObject({
      status: 403,
      body: { message: "This agent expired" },
    });
  });

  it("needs a time in the future, and an agent without one stays", async () => {
    for (const expiresInMinutes of [0, -5, 1.5, 600_000]) {
      const answer = await app.owner("POST", "/api/v1/agents", { name: "x", expiresInMinutes });
      expect([expiresInMinutes, answer.status]).toEqual([expiresInMinutes, 400]);
    }
    const { body } = await app.owner("POST", "/api/v1/agents", { name: "Stays" });
    expect(body.expiresAt).toBeNull();
  });
});
