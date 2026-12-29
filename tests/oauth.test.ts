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
let innerDatabase: TestDatabase;
let agentId: string;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  innerServer = await listen((request) => handle(request));
  outerDatabase = await emptyDatabase();
  innerDatabase = await emptyDatabase();
  inner = await startApp({
    baseUrl: innerServer.url,
    storage: innerDatabase.storage,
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
  expect(
    (await user("POST", "/api/v1/oauth/agent", { agentId, oauthQuery: page.search })).status,
  ).toBe(204);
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
    // The honest service names itself in its answers, whatever the other server says about that.
    for (const claims of [{ issuer: metadata.issuer }, { issuer: evil.url, ...silent }]) {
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
        iss: metadata.issuer,
      });
      const done = await outer.owner("GET", `/api/oauth/callback?${answer}`);
      expect(done.headers.get("location")).toContain("error=");
      await outer.owner("DELETE", `/api/v1/servers/${created.body.id}`);
    }
    expect(asked).toContain("/mcp");
    expect(asked).not.toContain("/token");
    await evil.close();
  });

  it("keeps what a service says about a refresh out of the log and the status", async () => {
    let answerRefresh = () => new Response(null, { status: 500 });
    const service = await listen(async (request) => {
      const { origin, pathname } = new URL(request.url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (pathname.startsWith("/.well-known/")) {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (pathname === "/token") {
        const params = new URLSearchParams(await request.text());
        if (params.get("grant_type") === "refresh_token") return answerRefresh();
        return Response.json({
          access_token: "first",
          refresh_token: "again",
          token_type: "Bearer",
        });
      }
      if (!request.headers.has("authorization")) return new Response(null, { status: 401 });
      return tracker.handle(request);
    });
    await outer.owner("POST", "/api/v1/secrets", { name: "CLIENT", value: "client-demo" });
    // The agent may know this login, and the secret of the client is a part of it.
    const login = "client-demo:password-of-the-login";
    await outer.owner("POST", "/api/v1/secrets", { name: "LOGIN", value: login });
    const created = await outer.owner("POST", "/api/v1/servers", {
      slug: "talkative",
      name: "Talkative",
      url: `${service.url}/mcp`,
      auth: "oauth",
      oauth: { clientId: "demo", clientSecret: "default/CLIENT" },
    });
    const path = `/api/v1/servers/${created.body.id}`;
    const connect = await outer.owner("POST", `${path}/connect`);
    const state = new URL(connect.body.url).searchParams.get("state") ?? "";
    await outer.owner("GET", `/api/oauth/callback?${new URLSearchParams({ state, code: "code" })}`);
    expect((await outer.owner("GET", path)).body.status).toBe("connected");
    const agent = await outer.createAgent([
      { capability: "secrets.read.default.LOGIN" },
      { capability: "tools.talkative.add" },
    ]);
    await agent.call("GET", "/secrets/default/LOGIN");

    for (const [error, said] of [
      ["invalid_client", "gave no token: invalid_client"],
      [login, "gave no token: status 400"],
      ["invalid_grant", "ended the sign-in: invalid_grant"],
    ] as const) {
      answerRefresh = () =>
        Response.json({ error, error_description: `Revoked login ${login}` }, { status: 400 });
      await outerDatabase.query(
        "update al_server_oauth set expires_at = now() - interval '1 minute' where server_id = $1",
        [created.body.id],
      );
      const call = await agent.call("POST", "/tools/talkative/add", { arguments: { a: 1, b: 2 } });
      expect(call.body.message).toContain(said);
      const log = await outer.owner("GET", `/api/v1/audit?actorId=${agent.id}`);
      expect(log.body[0]).toMatchObject({ action: "tool.result", outcome: "error" });
      expect(log.body[0].detail.error).toContain(said);
      const { body: server } = await outer.owner("GET", path);
      expect(JSON.stringify([call.body, log.body, server])).not.toContain("password-of");
    }
    const { status, statusMessage } = (await outer.owner("GET", path)).body;
    expect(status).toBe("needs_auth");
    expect(statusMessage).toContain("ended the sign-in: invalid_grant");
    await outer.owner("DELETE", path);
    await service.close();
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

/** The query of the page /connect, when a new client starts to sign in. */
const openConnect = async () => {
  const redirect = "http://localhost:4567/callback";
  const client = await browser(inner.fetch, innerServer.url)("POST", "/api/auth/oauth2/register", {
    redirect_uris: [redirect],
    token_endpoint_auth_method: "none",
  });
  const query = new URLSearchParams({
    client_id: client.body.client_id,
    redirect_uri: redirect,
    response_type: "code",
    scope: "mcp",
    state: "state",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
  });
  const started = await inner.owner("GET", `/api/auth/oauth2/authorize?${query}`);
  return new URL(started.headers.get("location") ?? started.body.url);
};

describe("OAuth clients", () => {
  it("cannot sign in as an agent of somebody else", async () => {
    const chosen = await inner.owner("POST", "/api/v1/oauth/agent", {
      agentId: "nothing",
      oauthQuery: "",
    });
    expect(chosen.status).toBe(404);
  });

  it("cannot finish a sign-in as an agent that ended in the meantime", async () => {
    const created = await inner.owner("POST", "/api/v1/agents", {
      name: "Short",
      expiresInMinutes: 5,
    });
    const id: string = created.body.id;
    const page = await openConnect();
    expect(
      (await inner.owner("POST", "/api/v1/oauth/agent", { agentId: id, oauthQuery: page.search }))
        .status,
    ).toBe(204);
    await innerDatabase.query(`update agent set "endsAt" = now() where id = $1`, [id]);
    const continued = await inner.owner("POST", "/api/auth/oauth2/continue", {
      postLogin: true,
      oauth_query: page.search.slice(1),
    });
    expect(continued).toMatchObject({
      status: 400,
      body: { message: "Choose an agent for this client first" },
    });
  });

  it("cannot use the agent that a person chose for another client", async () => {
    const created = await inner.owner("POST", "/api/v1/agents", { name: "Chosen" });
    const [first, second] = [await openConnect(), await openConnect()];
    const goOn = (page: URL) =>
      inner.owner("POST", "/api/auth/oauth2/continue", {
        postLogin: true,
        oauth_query: page.search.slice(1),
      });
    const choice = { agentId: created.body.id, oauthQuery: first.search };
    expect((await inner.owner("POST", "/api/v1/oauth/agent", choice)).status).toBe(204);
    expect(await goOn(second)).toMatchObject({
      status: 400,
      body: { message: "Choose an agent for this client first" },
    });
    const next = new URL((await goOn(first)).body.url);
    const consent = (page: URL) =>
      inner.owner("POST", "/api/auth/oauth2/consent", {
        accept: true,
        oauth_query: page.search.slice(1),
      });
    expect((await consent(second)).status).toBe(400);
    const done = new URL((await consent(next)).body.url);
    expect(done.searchParams.get("code")).toEqual(expect.any(String));
  });
});
