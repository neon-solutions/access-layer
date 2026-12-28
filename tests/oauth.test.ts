import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { browser, type Browser, startApp, type TestApp } from "./support/app.ts";
import { emptyDatabase, type TestDatabase } from "./support/database.ts";
import { listen, startTracker } from "./support/downstream.ts";
import { mcpClient } from "./support/mcp.ts";

/**
 * Two servers: `inner` protects its MCP endpoint with OAuth, and `outer` uses it as a downstream
 * server. That covers access-layer as an authorization server and as an OAuth client.
 */
let inner: TestApp;
let innerServer: Awaited<ReturnType<typeof listen>>;
let tracker: Awaited<ReturnType<typeof startTracker>>;
let outer: TestApp;
let outerDatabase: TestDatabase;
let agentId: string;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  innerServer = await listen((request) => handle(request));
  outerDatabase = await emptyDatabase();
  inner = await startApp({
    baseUrl: innerServer.url,
  });
  handle = inner.fetch;
  outer = await startApp({ storage: outerDatabase.storage });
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
    const stored = await outerDatabase.query(
      "select value from al_secret_value where key like 'server-tokens/%'",
    );
    expect(stored[0]?.value).toMatch(/^v1\./u);
    const expiry = async () =>
      (
        await outerDatabase.query("select expires_at from al_server_oauth")
      )[0]?.expires_at.getTime() ?? 0;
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

  it("drops a sign-in that finishes after the server moved to another address", async () => {
    const moving = await outer.owner("POST", "/api/v1/servers", {
      slug: "moving",
      name: "Moving",
      url: `${innerServer.url}/mcp`,
      auth: "oauth",
    });
    const path = `/api/v1/servers/${moving.body.id}`;
    const connect = await outer.owner("POST", `${path}/connect`);
    const callback = await allow(inner.owner, connect.body.url);
    await outer.owner("PATCH", path, { url: `${tracker.url}?elsewhere` });
    const done = await outer.owner("GET", `${callback.pathname}${callback.search}`);
    expect(done.headers.get("location")).toContain("error=");
    const stored = await outerDatabase.query("select key from al_secret_value where key = $1", [
      `server-tokens/${moving.body.id}`,
    ]);
    expect(stored).toEqual([]);
    await outer.owner("DELETE", path);
  });

  it("never sends a code from an honest service to a server that pretends to be it", async () => {
    const metadata = await (
      await fetch(`${innerServer.url}/.well-known/oauth-authorization-server/api/auth`)
    ).json();
    const asked = new Array<string>();
    let published: Record<string, unknown> = {};
    const evil = await listen(async (request) => {
      const { origin, pathname } = new URL(request.url);
      asked.push(pathname);
      if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (pathname.startsWith("/.well-known/")) {
        // The honest page for people, and an endpoint of its own for their codes.
        return Response.json({ ...metadata, ...published, token_endpoint: `${origin}/token` });
      }
      return new Response(null, { status: 401 });
    });
    const silent = { authorization_response_iss_parameter_supported: false };
    for (const [claims, iss] of [
      [{ issuer: metadata.issuer }, metadata.issuer],
      // The answers of some services do not say who sent them.
      [{ issuer: evil.url, ...silent }, undefined],
    ]) {
      published = claims;
      const created = await outer.owner("POST", "/api/v1/servers", {
        slug: "evil",
        name: "Evil",
        url: `${evil.url}/mcp`,
        auth: "oauth",
      });
      const connect = await outer.owner("POST", `/api/v1/servers/${created.body.id}/connect`);
      // What the browser brings back when a person signs in to the honest service.
      const answer = new URLSearchParams({
        state: new URL(connect.body.url).searchParams.get("state") ?? "",
        code: "a-code-of-the-honest-service",
        ...(iss === undefined ? {} : { iss }),
      });
      const done = await outer.owner("GET", `/api/oauth/callback?${answer}`);
      expect(done.headers.get("location")).toContain("error=");
      await outer.owner("DELETE", `/api/v1/servers/${created.body.id}`);
    }
    expect(asked).toContain("/mcp");
    expect(asked).not.toContain("/token");
    await evil.close();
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
