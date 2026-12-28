import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pglite } from "../src/adapters/pglite.ts";
import { browser, type Browser, startApp, type TestApp } from "./support/app.ts";
import { listen, startTracker } from "./support/downstream.ts";
import { mcpClient } from "./support/mcp.ts";

/**
 * Two servers: `inner` protects its MCP endpoint with OAuth, and `outer` uses it as a downstream
 * server. That covers access-layer as an authorization server and as an OAuth client.
 */
let inner: TestApp;
let innerServer: Awaited<ReturnType<typeof listen>>;
let innerDatabase: PGlite;
let tracker: Awaited<ReturnType<typeof startTracker>>;
let outer: TestApp;
let outerDatabase: PGlite;
let agentId: string;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  innerServer = await listen((request) => handle(request));
  innerDatabase = new PGlite();
  outerDatabase = new PGlite();
  inner = await startApp({
    baseUrl: innerServer.url,
    storage: pglite({ client: innerDatabase }),
  });
  handle = inner.fetch;
  outer = await startApp({ storage: pglite({ client: outerDatabase }) });
  tracker = await startTracker();
  tracker.state.apiKey = "";
  await inner.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "none",
  });
  ({ id: agentId } = await inner.createAgent([{ capability: "tools.tracker.add" }], "Outer"));
});
afterAll(async () => {
  await outer.close();
  await inner.close();
  await innerServer.close();
  await tracker.close();
});

/** What the /connect page does: pick the agent, and allow the client. */
const allow = async (user: Browser, authorizeUrl: string) => {
  const target = new URL(authorizeUrl);
  const started = await user("GET", `${target.pathname}${target.search}`);
  const page = new URL(started.headers.get("location") ?? started.body.url);
  expect(page.pathname).toBe("/connect");
  expect((await user("POST", "/api/v1/oauth/agent", { agentId })).status).toBe(204);
  const continued = await user("POST", "/api/auth/oauth2/continue", {
    postLogin: true,
    oauth_query: page.search.slice(1),
  });
  const next = new URL(continued.body.url);
  if (next.pathname !== "/connect") return next;
  const consented = await user("POST", "/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: next.search.slice(1),
  });
  return new URL(consented.body.url);
};

describe("a downstream server with OAuth", () => {
  let serverId: string;

  it("is connected in the browser and lists its tools", async () => {
    const created = await outer.owner("POST", "/api/v1/servers", {
      slug: "inner",
      name: "Inner",
      url: `${innerServer.url}/mcp`,
      auth: "oauth",
    });
    expect(created.body.status).toBe("needs_auth");
    serverId = created.body.id;
    const connect = await outer.owner("POST", `/api/v1/servers/${serverId}/connect`);
    expect(connect.body).toEqual({ url: expect.any(String) });
    const callback = await allow(inner.owner, connect.body.url);
    expect(callback.pathname).toBe("/api/oauth/callback");
    const done = await outer.owner("GET", `${callback.pathname}${callback.search}`);
    expect(done.headers.get("location")).toContain(`/servers/${serverId}`);
    const server = await outer.owner("GET", `/api/v1/servers/${serverId}`);
    expect(server.body).toMatchObject({ status: "connected", statusMessage: null });
    expect(server.body.tools).toHaveLength(5);
  });

  it("acts as the chosen agent", async () => {
    const { token } = await outer.createAgent([{ capability: "tools.inner.*" }]);
    const run = await mcpClient(outer, token).tool("execute", {
      code: `return await tools.inner.execute({ code: "return (await tools.tracker.add({ a: 20, b: 22 })).sum" });`,
    });
    expect(run.text).toBe("42");
  });

  it("stores the tokens encrypted and refreshes them before they expire", async () => {
    const stored = await outerDatabase.query<{ value: string }>(
      "select value from al_secret_value where key like 'server-tokens/%'",
    );
    expect(stored.rows[0]?.value).toMatch(/^v1\./u);
    const expiry = async () =>
      (
        await outerDatabase.query<{ expires_at: Date }>("select expires_at from al_server_oauth")
      ).rows[0]?.expires_at.getTime() ?? 0;
    await outerDatabase.query(
      "update al_server_oauth set expires_at = now() - interval '1 minute'",
    );
    // Many calls at once share one refresh, because the refresh token works once.
    const checks = await Promise.all(
      Array.from({ length: 5 }, () => outer.owner("POST", `/api/v1/servers/${serverId}/check`)),
    );
    expect(checks.map(({ body }) => body.status)).toEqual(
      Array.from({ length: 5 }, () => "connected"),
    );
    expect(await expiry()).toBeGreaterThan(Date.now() + 30 * 60_000);
  });

  it("asks for a new sign-in when the agent was removed", async () => {
    await inner.owner("DELETE", `/api/v1/agents/${agentId}`);
    const check = await outer.owner("POST", `/api/v1/servers/${serverId}/check`);
    expect(check.body.status).toBe("needs_auth");
  });

  it("refuses a callback that another user started", async () => {
    const connect = await outer.owner("POST", `/api/v1/servers/${serverId}/connect`);
    const state = new URL(connect.body.url).searchParams.get("state") ?? "";
    const stranger = await browser(outer.fetch)(
      "GET",
      `/api/oauth/callback?state=${encodeURIComponent(state)}&code=x`,
    );
    expect(stranger.headers.get("location")).toContain("/servers?error=");
  });
});

describe("OAuth clients", () => {
  it("cannot sign in as an agent of somebody else", async () => {
    const chosen = await inner.owner("POST", "/api/v1/oauth/agent", { agentId: "nothing" });
    expect(chosen.status).toBe(404);
  });
});
