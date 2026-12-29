import { Effect } from "effect";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentStatus, registerAgent, signRequest } from "../src/cli/agent-key.ts";
import { limitsText } from "../web/src/lib/format.ts";
import { agentClient, startApp, type TestApp } from "./support/app.ts";
import { listen } from "./support/downstream.ts";

let app: TestApp;
let server: Awaited<ReturnType<typeof listen>>;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  server = await listen((request) => handle(request));
  app = await startApp({ baseUrl: server.url });
  handle = app.fetch;
  await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "value" });
});
afterAll(async () => {
  await app.close();
  await server.close();
});

const register = () =>
  Effect.runPromise(
    registerAgent({
      baseUrl: server.url,
      name: "Codex",
      hostName: "laptop",
      capabilities: ["secrets.read.default.KEY"],
    }),
  );

describe("an agent with its own key", () => {
  it("works after a person approved it, and its first request becomes a grant request", async () => {
    const { key, url } = await register();
    const page = new URL(url);
    expect(page.pathname).toBe("/approve");
    const status = () => Effect.runPromise(agentStatus({ baseUrl: server.url, key }));
    expect(await status()).toBe("pending");

    const code = page.searchParams.get("code") ?? "";
    const claim = await app.owner("GET", `/api/v1/claims/${key.agentId}?code=${code}`);
    expect(claim.body).toMatchObject({
      name: "Codex",
      hostName: "laptop",
      capabilities: ["secrets.read.default.KEY"],
    });
    expect((await app.owner("GET", `/api/v1/claims/${key.agentId}?code=AAAA-AAAA`)).status).toBe(
      404,
    );
    const accepted = await app.owner("POST", `/api/v1/claims/${key.agentId}`, {
      code,
      decision: "approve",
    });
    expect(accepted.status).toBe(204);
    expect(await status()).toBe("active");

    const read = async () =>
      agentClient(
        app.fetch,
        await Effect.runPromise(signRequest({ baseUrl: server.url, key })),
        server.url,
      )("GET", "/secrets/default/KEY");
    // Connecting the agent gives it no access.
    expect((await read()).status).toBe(403);
    const { body: requests } = await app.owner("GET", "/api/v1/requests");
    expect(requests).toMatchObject([
      { agentName: "Codex", capability: "secrets.read.default.KEY", reason: null },
    ]);
    await app.owner("POST", `/api/v1/requests/${requests[0].id}`, { decision: "approve" });
    expect((await read()).body.value).toBe("value");
  });

  it("cannot replay a signed request", async () => {
    const { key, url } = await register();
    await app.owner("POST", `/api/v1/claims/${key.agentId}`, {
      code: new URL(url).searchParams.get("code"),
      decision: "approve",
    });
    const token = await Effect.runPromise(signRequest({ baseUrl: server.url, key }));
    const call = agentClient(app.fetch, token, server.url);
    expect((await call("GET", "/access")).status).toBe(200);
    expect((await call("GET", "/access")).status).toBe(401);
  });

  it("cannot make the server fetch an address, or change its own access", async () => {
    const post = (path: string, body: unknown, token = "") =>
      app.fetch(
        new Request(`${server.url}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        }),
      );
    const { privateKey } = await generateKeyPair("EdDSA");
    const token = await new SignJWT({ host_jwks_url: "http://169.254.169.254/keys" })
      .setProtectedHeader({ alg: "EdDSA", typ: "host+jwt" })
      .setIssuer("x")
      .setAudience(`${server.url}/api/auth`)
      .setExpirationTime("60s")
      .sign(privateKey);
    // Better Auth reads the token with anything behind it, so the check has to do the same.
    for (const suffix of ["", " x", ", x"]) {
      const registration = { name: "x", mode: "delegated" };
      const byUrl = await post("/agent/register", registration, `${token}${suffix}`);
      expect(byUrl.status).toBe(400);
      expect(await byUrl.text()).toContain("Key URLs do not work");
    }
    const logout = await post("/oauth2/register", {
      redirect_uris: ["https://example.com/callback"],
      backchannel_logout_uri: "http://169.254.169.254/",
    });
    expect(logout.status).toBe(400);
    for (const path of [
      "/agent/request-capability",
      "/agent/revoke",
      "/agent/reactivate",
      "/oauth2/create-client",
      "/oauth2/update-client",
    ]) {
      expect([path, (await post(path, {})).status]).toEqual([path, 404]);
    }
    // The API of access-layer decides about agents, so the server offers no Agent Auth to others.
    for (const path of ["/.well-known/agent-configuration", "/api/auth/agent-configuration"]) {
      const answer = await app.fetch(new Request(`${server.url}${path}`));
      expect([path, answer.status]).toEqual([path, 404]);
    }
  });

  it("can ask for limits when it registers, and the person sees which argument they are for", async () => {
    const keys = await Promise.all([generateKeyPair("EdDSA"), generateKeyPair("EdDSA")]);
    const [host, agent] = await Promise.all(
      keys.map(async ({ publicKey }) => {
        const { kty = "", crv = "", x = "" } = await exportJWK(publicKey);
        return { kty, crv, x, kid: await calculateJwkThumbprint({ kty, crv, x }) };
      }),
    );
    const token = await new SignJWT({ host_public_key: host, agent_public_key: agent })
      .setProtectedHeader({ alg: "EdDSA", typ: "host+jwt" })
      .setIssuer(host?.kid ?? "")
      .setAudience(`${server.url}/api/auth`)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(keys[0].privateKey);
    // The second letter is Cyrillic, so the limit is for another argument than `repo`.
    const constraints = { "r\u0435po": "acme/web" };
    const answer = await app.fetch(
      new Request(`${server.url}/api/auth/agent/register`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: "Look-alike",
          mode: "delegated",
          capabilities: [{ name: "tools.tracker.delete_repo", constraints }],
        }),
      }),
    );
    expect(answer.status).toBe(200);
    const { agent_id: id, approval } = await answer.json();
    const decision = { code: approval.user_code, decision: "approve" };
    expect((await app.owner("POST", `/api/v1/claims/${id}`, decision)).status).toBe(204);
    const { body: requests } = await app.owner("GET", "/api/v1/requests");
    const request = requests.find(({ agentId }: { agentId: string }) => agentId === id);
    expect(request.constraints).toEqual(constraints);
    expect(limitsText(request.constraints)).toBe(String.raw`{"r\u0435po":"acme/web"}`);
  });

  it("stays out when the person says no", async () => {
    const { key, url } = await register();
    await app.owner("POST", `/api/v1/claims/${key.agentId}`, {
      code: new URL(url).searchParams.get("code"),
      decision: "deny",
    });
    const token = await Effect.runPromise(signRequest({ baseUrl: server.url, key }));
    expect((await agentClient(app.fetch, token, server.url)("GET", "/access")).status).toBe(401);
  });
});
