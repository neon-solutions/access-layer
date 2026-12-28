import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startApp, type TestApp } from "./support/app.ts";
import { startTracker } from "./support/downstream.ts";
import { mcpClient } from "./support/mcp.ts";

let app: TestApp;
let tracker: Awaited<ReturnType<typeof startTracker>>;
let serverId: string;

beforeAll(async () => {
  app = await startApp();
  tracker = await startTracker();
  await app.owner("POST", "/api/v1/secrets", { name: "TRACKER_KEY", value: "key-1" });
  const server = await app.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "headers",
    headers: { "x-api-key": "${secrets.TRACKER_KEY}" },
  });
  expect(server.body).toMatchObject({ status: "connected" });
  expect(server.body.tools.map((tool: { name: string }) => tool.name)).toEqual([
    "add",
    "create_issue",
    "delete_repo",
  ]);
  serverId = server.body.id;
});
afterAll(async () => {
  await app.close();
  await tracker.close();
});

describe("the MCP endpoint", () => {
  it("refuses a request without a credential and says where to sign in", async () => {
    const { status, headers } = await mcpClient(app, "alt_wrong").initialize();
    expect(status).toBe(401);
    expect(headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
  });

  it("serves clients with sessions without giving them a session", async () => {
    const { token } = await app.createAgent([{ capability: "tools.tracker.add" }]);
    const client = mcpClient(app, token);
    const started = await client.initialize();
    expect(started.body.result.protocolVersion).toBe("2025-06-18");
    expect(started.headers.get("mcp-session-id")).toBeNull();
    const { body } = await client.send("tools/list", {}, { "mcp-protocol-version": "2025-06-18" });
    expect(body.result.tools.map((tool: { name: string }) => tool.name).toSorted()).toEqual([
      "execute",
      "list_secrets",
      "request_access",
      "resume",
      "search",
    ]);
  });

  it("shows and runs only the granted tools", async () => {
    const { token } = await app.createAgent([
      { capability: "tools.tracker.add" },
      { capability: "tools.tracker.create_issue" },
    ]);
    const client = mcpClient(app, token);
    const found = await client.tool("search", { query: "issue" });
    expect(found.text).toContain("tools.tracker.create_issue(args: {");
    expect(found.text).not.toContain("delete_repo");
    const run = await client.tool("execute", {
      code: `const { sum } = await tools.tracker.add({ a: 2, b: 3 });
        const issue = await tools.tracker.create_issue({ repo: "a/b", title: "Sum " + sum });
        return { sum, issue };`,
    });
    expect(JSON.parse(run.text)).toEqual({ sum: 5, issue: { number: 1 } });
    expect(tracker.state.issues).toEqual(["Sum 5"]);
    const refused = await client.tool("execute", {
      code: `return await tools.tracker.delete_repo({ repo: "a/b" });`,
    });
    expect(refused.isError).toBe(true);
  });

  it("hands a failed tool call to the program", async () => {
    const { token } = await app.createAgent([{ capability: "tools.tracker.*" }]);
    const run = await mcpClient(app, token).tool("execute", {
      code: `try { await tools.tracker.create_issue({ repo: "a/b", title: "invalid" }); }
        catch (error) { return "caught: " + error.message; }`,
    });
    expect(run.text).toBe("caught: Invalid title");
  });
});

describe("the health of a server", () => {
  it("notices a rejected key and recovers when the secret gets a new value", async () => {
    tracker.state.apiKey = "key-2";
    const broken = await app.owner("POST", `/api/v1/servers/${serverId}/check`);
    expect(broken.body.status).toBe("error");
    expect(broken.body.statusMessage).toContain("refused the credentials (401)");
    const { token } = await app.createAgent([{ capability: "tools.tracker.add" }]);
    await app.owner("PATCH", "/api/v1/secrets/default/TRACKER_KEY", { value: "key-2" });
    const fixed = await app.owner("POST", `/api/v1/servers/${serverId}/check`);
    expect(fixed.body.status).toBe("connected");
    const run = await mcpClient(app, token).tool("execute", {
      code: `return (await tools.tracker.add({ a: 1, b: 1 })).sum;`,
    });
    expect(run.text).toBe("2");
  });
});
