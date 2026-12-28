import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentStatus, registerAgent, signRequest } from "../src/cli/agent-key.ts";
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
      { agentName: "Codex", capability: "secrets.read.default.KEY" },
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
