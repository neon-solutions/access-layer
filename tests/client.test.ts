import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAgentClient } from "../src/api/client.ts";
import { startApp, type TestApp } from "./support/app.ts";
import { listen, startTracker } from "./support/downstream.ts";

let app: TestApp;
let server: Awaited<ReturnType<typeof listen>>;
let tracker: Awaited<ReturnType<typeof startTracker>>;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  server = await listen((request) => handle(request));
  app = await startApp({ baseUrl: server.url });
  handle = app.fetch;
  tracker = await startTracker();
  tracker.state.apiKey = "";
  await app.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "none",
  });
  await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "first" });
});
afterAll(async () => {
  await app.close();
  await server.close();
  await tracker.close();
});

describe("the client for programs", () => {
  it("works with secrets, tools and requests", async () => {
    const { token } = await app.createAgent([
      { capability: "secrets.read.default.KEY" },
      { capability: "secrets.write.default.KEY" },
      { capability: "tools.tracker.create_issue" },
    ]);
    const agent = createAgentClient({ baseUrl: server.url, token });
    expect(await agent.access()).toMatchObject({
      secrets: [{ name: "KEY" }],
      tools: [{ name: "create_issue" }],
    });
    expect(await agent.readSecret("KEY")).toBe("first");
    await agent.writeSecret("default/KEY", { value: "second" });
    expect(await agent.readSecret("default/KEY")).toBe("second");
    // Programs pass optional fields that are not set.
    const issue = { repo: "a/b", title: "From a program", label: undefined };
    expect(await agent.callTool("tracker", "create_issue", issue)).toEqual({
      number: expect.any(Number),
    });
    await expect(agent.callTool("tracker", "delete_repo", { repo: "a/b" })).rejects.toThrow(
      "No grant allows tools.tracker.delete_repo",
    );
    await expect(agent.callTool("tracker", "create_issue", { number: 1n })).rejects.toThrow(
      TypeError,
    );
    const requests = await agent.requestAccess({
      capabilities: ["tools.tracker.delete_repo"],
      reason: "Clean up",
    });
    expect(requests).toMatchObject([{ capability: "tools.tracker.delete_repo" }]);
  });

  it("waits for a person", async () => {
    const { token, id } = await app.createAgent([
      { capability: "tools.tracker.delete_repo", approval: "required" },
    ]);
    const agent = createAgentClient({ baseUrl: server.url, token, waitSeconds: 10 });
    const call = agent.callTool("tracker", "delete_repo", { repo: "c/d" });
    let pending: { id: string } | undefined;
    while (!pending) {
      const list = await app.owner("GET", "/api/v1/approvals?status=pending");
      pending = list.body.find((entry: { agentId: string }) => entry.agentId === id);
    }
    await app.owner("POST", `/api/v1/approvals/${pending.id}`, { decision: "approve" });
    expect(await call).toBe("Deleted c/d");
  });
});
