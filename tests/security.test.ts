import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setupTokenFor } from "../src/core/keyring.ts";
import { guardedFetch, isInternalAddress } from "../src/downstream/network.ts";
import { type AuditEvent, createAccessLayer } from "../src/index.ts";
import { browser, OWNER, SECRET, startApp, type TestApp } from "./support/app.ts";
import { emptyDatabase, type TestDatabase } from "./support/database.ts";
import { listen, startTracker } from "./support/downstream.ts";

describe("requests to servers that a user configured", () => {
  it("recognizes every notation of an internal address", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b::7f00:1",
      "64:ff9b:1::7f00:1",
      "2002:7f00:1::",
    ]) {
      expect([address, isInternalAddress(address)]).toEqual([address, true]);
    }
    for (const address of ["1.1.1.1", "2606:4700:4700::1111"]) {
      expect([address, isInternalAddress(address)]).toEqual([address, false]);
    }
  });

  it("refuses internal hosts, http and redirects", async () => {
    const guarded = guardedFetch({ allowPrivateNetwork: false });
    await expect(guarded.fetch("https://127.0.0.1/")).rejects.toThrow("internal address");
    await expect(guarded.fetch("https://2130706433/")).rejects.toThrow("internal address");
    await expect(guarded.fetch("https://[::1]/")).rejects.toThrow("internal address");
    // A public name with a private address.
    await expect(guarded.fetch("https://localtest.me/")).rejects.toThrow("internal address");
    await expect(guarded.fetch("http://example.com/")).rejects.toThrow("https://");
    await guarded.close();

    const redirecting = await listen(
      async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/" } }),
    );
    const local = guardedFetch({ allowPrivateNetwork: true });
    expect((await local.fetch(redirecting.url)).status).toBe(302);
    await local.close();
    await redirecting.close();
  });
});

describe("a server on the internet", () => {
  it("reads no more than 2 MB of a body, also before it knows who sent it", async () => {
    const app = await startApp();
    const { token } = await app.createAgent([]);
    const visitor = browser(app.fetch);
    const large = { email: "ada@example.com", password: "x".repeat(2_000_001) };
    expect((await visitor("POST", "/api/v1/setup", large)).status).toBe(413);
    expect((await visitor("POST", "/api/auth/sign-in/email", large)).status).toBe(413);
    const mcp = await app.fetch(
      new Request("http://localhost:4100/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(large),
      }),
    );
    expect(mcp.status).toBe(413);
    await app.close();
  });

  it("limits the arguments of the calls that wait for a person", async () => {
    const app = await startApp();
    const tracker = await startTracker();
    tracker.state.apiKey = "";
    const server = { slug: "tracker", name: "Tracker", url: tracker.url, auth: "none" };
    await app.owner("POST", "/api/v1/servers", server);
    const agent = await app.createAgent([
      { capability: "tools.tracker.delete_repo", approval: "required" },
    ]);
    const call = (repo: string, waitSeconds: number) =>
      agent.call("POST", `/tools/tracker/delete_repo?waitSeconds=${waitSeconds}`, {
        arguments: { repo },
      });
    const large = "x".repeat(1_900_000);
    const waiting = Array.from({ length: 10 }, (_, index) => call(`${large}${index}`, 5));
    const results = await Promise.all(waiting);
    // 8 calls of 1.9 million characters are below the limit of 16 million.
    expect(results.filter(({ body }) => body._tag === "ApprovalPending")).toHaveLength(8);
    expect(results.filter(({ status }) => status === 503)).toHaveLength(2);
    expect((await call(large, 0)).body._tag).toBe("ApprovalPending");
    await app.close();
    await tracker.close();
  });

  it("limits the tool lists of the servers of an organization", async () => {
    const app = await startApp();
    let pages = 0;
    const server = await listen(async (request) => {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method } = await request.json();
      if (id === undefined) return new Response(null, { status: 202 });
      const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") {
        return answer({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "large", version: "1" },
        });
      }
      if (method !== "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown" } });
      }
      const isEndless = new URL(request.url).pathname === "/endless";
      pages += 1;
      return answer({
        tools: [
          {
            name: `tool_${pages}`,
            description: isEndless ? "" : "x".repeat(1_900_000),
            inputSchema: { type: "object" },
          },
        ],
        ...(isEndless ? { nextCursor: String(pages) } : {}),
      });
    });
    const add = async (slug: string, path: string) => {
      const url = `${server.url}/${path}`;
      const input = { slug, name: slug, url, auth: "none" };
      return (await app.owner("POST", "/api/v1/servers", input)).body;
    };
    expect(await add("endless", "endless")).toMatchObject({ status: "error", tools: [] });
    expect(pages).toBe(10);
    for (const slug of ["a", "b", "c", "d", "e"]) {
      expect((await add(slug, "large")).status).toBe("connected");
    }
    expect(await add("f", "large")).toMatchObject({
      status: "error",
      statusMessage: expect.stringContaining("more than 10 million characters"),
    });
    await app.close();
    await server.close();
  });

  it("lets only its operator create the first owner", async () => {
    const baseUrl = "https://access.example.com";
    const { storage } = await emptyDatabase();
    const app = createAccessLayer({ baseUrl, storage, secret: SECRET });
    await app.migrate();
    const visitor = browser(app.fetch, baseUrl);
    expect((await visitor("GET", "/api/v1/setup")).body).toMatchObject({
      needsSetup: true,
      setupTokenRequired: true,
    });
    expect((await visitor("POST", "/api/v1/setup", OWNER)).status).toBe(403);
    expect((await visitor("POST", "/api/v1/setup", { ...OWNER, setupToken: "guess" })).status).toBe(
      403,
    );
    const setupToken = await setupTokenFor(SECRET);
    expect((await visitor("POST", "/api/v1/setup", { ...OWNER, setupToken })).status).toBe(204);
    // The token works once.
    expect((await visitor("POST", "/api/v1/setup", { ...OWNER, setupToken })).status).toBe(409);
    await app.close();
  });
});

describe("data at rest", () => {
  let database: TestDatabase;
  let app: TestApp;

  beforeAll(async () => {
    database = await emptyDatabase();
    app = await startApp({ storage: database.storage });
    await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "plain-value-1" });
  });
  afterAll(async () => {
    await app.close();
  });

  it("stores no secret in plain text", async () => {
    const tables = await database.query(
      "select table_name as name from information_schema.tables where table_schema = 'public'",
    );
    for (const { name } of tables) {
      const rows = await database.query(`select * from "${name}"`);
      expect(JSON.stringify(rows)).not.toContain("plain-value-1");
    }
  });

  it("makes no change that the audit log cannot record", async () => {
    const sent: Array<AuditEvent> = [];
    const storage = await emptyDatabase();
    const { owner, createAgent, close } = await startApp({
      storage: storage.storage,
      auditSinks: [{ write: async (event) => void sent.push(event) }],
    });
    const agent = await createAgent([{ capability: "secrets.read.default.OLD" }]);
    await owner("POST", "/api/v1/secrets", { project: "default", name: "OLD", value: "first" });
    expect(sent.at(-1)).toMatchObject({ action: "secret.create", target: "default/OLD" });
    const read = async () => ({
      secrets: (await owner("GET", "/api/v1/secrets")).body,
      servers: (await owner("GET", "/api/v1/servers")).body,
      agent: (await owner("GET", `/api/v1/agents/${agent.id}`)).body,
    });
    const before = await read();
    const entries = sent.length;

    await storage.query("alter table al_audit add constraint full_disk check (seq < 0) not valid");
    for (const [method, path, body] of [
      ["POST", "/secrets", { project: "default", name: "NEW", value: "x" }],
      ["PATCH", "/secrets/default/OLD", { value: "second" }],
      ["DELETE", "/secrets/default/OLD", undefined],
      ["POST", "/servers", { slug: "x", name: "X", url: "https://example.com", auth: "oauth" }],
      ["POST", `/agents/${agent.id}/grants`, { capability: "secrets.read.*" }],
      ["DELETE", `/agents/${agent.id}`, undefined],
    ] as const) {
      expect((await owner(method, `/api/v1${path}`, body)).status, `${method} ${path}`).toBe(503);
    }
    await storage.query("alter table al_audit drop constraint full_disk");

    expect(await read()).toEqual(before);
    expect((await agent.call("GET", "/secrets/default/OLD")).body.value).toBe("first");
    expect(sent.slice(entries).map(({ action }) => action)).toEqual(["secret.read"]);
    await close();
  });

  it("notices when somebody edits, moves or deletes audit entries", async () => {
    const verify = async () => (await app.owner("GET", "/api/v1/audit/verify")).body;
    expect(await verify()).toMatchObject({ valid: true, brokenAt: null });
    const rows = await database.query("select seq, actor_name from al_audit order by seq limit 1");
    const [first] = rows;
    await database.query("update al_audit set actor_name = 'Eve' where seq = $1", [first?.seq]);
    expect(await verify()).toMatchObject({ valid: false, brokenAt: Number(first?.seq) });
    await database.query("update al_audit set actor_name = $1 where seq = $2", [
      first?.actor_name,
      first?.seq,
    ]);
    expect(await verify()).toMatchObject({ valid: true });
    await database.query("delete from al_audit where seq = (select max(seq) from al_audit)");
    expect(await verify()).toMatchObject({ valid: false });
  });

  it("records text that the database cannot store in the form that it stores", async () => {
    const visitor = await startApp();
    const agent = await visitor.createAgent([], "bot \ud800");
    const denied = await agent.call("POST", "/tools/x/a%00b", { arguments: {} });
    expect(denied.status).toBe(403);
    const log = await visitor.owner("GET", `/api/v1/audit?actorId=${agent.id}`);
    expect(log.body).toMatchObject([{ action: "tool.call", outcome: "denied" }]);
    const verified = await visitor.owner("GET", "/api/v1/audit/verify");
    expect(verified.body).toMatchObject({ valid: true, brokenAt: null });
    await visitor.close();
  });

  it("refuses a ciphertext that was copied to another secret", async () => {
    await app.owner("POST", "/api/v1/secrets", { name: "OTHER", value: "other-value-2" });
    const rows = await database.query("select key, value from al_secret_value");
    const [one, two] = rows;
    await database.query("update al_secret_value set value = $1 where key = $2", [
      one?.value,
      two?.key,
    ]);
    const answers = await Promise.all(
      ["KEY", "OTHER"].map((name) => app.owner("POST", `/api/v1/secrets/default/${name}/reveal`)),
    );
    expect(answers.map(({ status }) => status).toSorted((a, b) => a - b)).toEqual([200, 503]);
    await database.query("update al_secret_value set value = $1 where key = $2", [
      two?.value,
      two?.key,
    ]);
  });
});

describe("maintenance", () => {
  it("runs once a minute, whoever asks", async () => {
    const app = await startApp();
    const visitor = browser(app.fetch);
    const runs = await Promise.all(
      Array.from({ length: 5 }, () => visitor("POST", "/internal/maintain")),
    );
    expect(runs.filter(({ body }) => body.ran)).toHaveLength(1);
    expect((await visitor("POST", "/internal/maintain")).body).toEqual({ ran: false });
    await app.close();
  });
});
