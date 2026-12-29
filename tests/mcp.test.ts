import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startApp, type TestApp } from "./support/app.ts";
import { listen, startTracker, TRACKER_KEY } from "./support/downstream.ts";
import { mcpClient } from "./support/mcp.ts";

let app: TestApp;
let tracker: Awaited<ReturnType<typeof startTracker>>;
let serverId: string;

beforeAll(async () => {
  app = await startApp();
  tracker = await startTracker();
  await app.owner("POST", "/api/v1/secrets", { name: "TRACKER_KEY", value: TRACKER_KEY });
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
    "echo",
    "read_log",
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

  it("says whether the arguments or the answer were too large, and works after that", async () => {
    const { token } = await app.createAgent([{ capability: "tools.tracker.*" }]);
    const run = await mcpClient(app, token).tool("execute", {
      code: `const read = (error) => error.message;
        return [
          await tools.tracker.delete_repo({ repo: "é".repeat(1_200_000) }).catch(read),
          await tools.tracker.read_log({ characters: 2_100_000 }).catch(read),
          await tools.tracker.delete_repo({ repo: "a/b" }),
        ];`,
    });
    expect(JSON.parse(run.text)).toEqual([
      "Tracker: The arguments are larger than 2 MB, so the tool was not called.",
      "Tracker: The answer is larger than 2 MB. Ask for less.",
      "Deleted a/b",
    ]);
  });
});

describe("credentials", () => {
  it("are removed from everything that a server repeats", async () => {
    const agent = await app.createAgent([{ capability: "tools.tracker.echo" }]);
    const client = mcpClient(app, agent.token);
    expect((await client.tool("search", { query: "repeat" })).text).toContain("such as [redacted]");
    const good = await client.tool("execute", {
      code: "return await tools.tracker.echo({ fail: false });",
    });
    expect(JSON.parse(good.text)).toEqual({ headers: { "x-[redacted]": "Key: [redacted]" } });
    const bad = await client.tool("execute", {
      code: "return await tools.tracker.echo({ fail: true });",
    });
    expect(bad.text).toContain("Wrong key: [redacted]");
    const server = await app.owner("GET", `/api/v1/servers/${serverId}`);
    expect(JSON.stringify(server.body)).not.toContain(TRACKER_KEY);
  });

  it("are removed when somebody pasted them instead of a reference", async () => {
    await app.owner("POST", "/api/v1/servers", {
      slug: "pasted",
      name: "Pasted",
      url: tracker.url,
      auth: "headers",
      headers: { "x-api-key": TRACKER_KEY },
    });
    const agent = await app.createAgent([{ capability: "tools.pasted.echo" }]);
    const answer = await agent.call("POST", "/tools/pasted/echo", { arguments: { fail: false } });
    expect(answer.body.result).toEqual({ headers: { "x-[redacted]": "Key: [redacted]" } });

    await app.owner("POST", "/api/v1/servers", {
      slug: "address",
      name: "Address",
      url: `${tracker.url}?api_key=pasted-into-the-url`,
      auth: "headers",
      headers: { "x-api-key": TRACKER_KEY },
    });
    const other = await app.createAgent([{ capability: "tools.address.delete_repo" }]);
    const repeated = await other.call("POST", "/tools/address/delete_repo", {
      arguments: { repo: "pasted-into-the-url" },
    });
    expect(repeated.body.result).toBe("Deleted [redacted]");
  });

  it("do not reach the audit log in the arguments of a call", async () => {
    await app.owner("POST", "/api/v1/secrets", { name: "SEEN", value: "sk-first-value" });
    const agent = await app.createAgent([
      { capability: "secrets.read.default.SEEN" },
      { capability: "tools.tracker.create_issue" },
    ]);
    const leak = async () => {
      const { value } = (await agent.call("GET", "/secrets/default/SEEN")).body;
      const args = { repo: "a/b", title: `Leaked ${value}` };
      const call = await agent.call("POST", "/tools/tracker/create_issue", { arguments: args });
      expect(call.status).toBe(200);
      const log = await app.owner("GET", `/api/v1/audit?actorId=${agent.id}`);
      const entry = log.body.find(({ action }: { action: string }) => action === "tool.call");
      return JSON.parse(entry.detail.arguments);
    };
    const redacted = { repo: "a/b", title: "Leaked [redacted]" };
    expect(await leak()).toEqual(redacted);
    await app.owner("PATCH", "/api/v1/secrets/default/SEEN", { value: "sk-second-value" });
    expect(await leak()).toEqual(redacted);
  });

  it("do not reach the audit log in an error, when one is a part of another one", async () => {
    const login = `${TRACKER_KEY}:password-of-the-login`;
    await app.owner("POST", "/api/v1/secrets", { name: "LOGIN", value: login });
    const agent = await app.createAgent([
      { capability: "secrets.read.default.LOGIN" },
      { capability: "tools.tracker.create_issue" },
    ]);
    await agent.call("GET", "/secrets/default/LOGIN");
    const call = await agent.call("POST", "/tools/tracker/create_issue", {
      arguments: { repo: "a/b", title: `invalid: ${login}` },
    });
    expect(call.body.message).toBe("Invalid title: [redacted]");
    const loggedError = async (agentId: string) => {
      const log = await app.owner("GET", `/api/v1/audit?actorId=${agentId}`);
      const entry = log.body.find(({ action }: { action: string }) => action === "tool.result");
      return entry.detail.error;
    };
    expect(await loggedError(agent.id)).toBe("Invalid title: [redacted]");

    // The same in an error of the protocol, which does not come from a tool.
    const refusing = await listen(async (request) => {
      const body = await request.clone().text();
      const { id, method } = body === "" ? {} : JSON.parse(body);
      if (method !== "tools/call") return tracker.handle(request);
      const error = { code: -32_000, message: `No call for ${login}` };
      return Response.json({ jsonrpc: "2.0", id, error });
    });
    const server = await app.owner("POST", "/api/v1/servers", {
      slug: "refusing",
      name: "Refusing",
      url: `${refusing.url}/mcp`,
      auth: "headers",
      headers: { "x-api-key": "${secrets.TRACKER_KEY}" },
    });
    expect(server.body.status).toBe("connected");
    const other = await app.createAgent([
      { capability: "secrets.read.default.LOGIN" },
      { capability: "tools.refusing.add" },
    ]);
    await other.call("GET", "/secrets/default/LOGIN");
    const refused = await other.call("POST", "/tools/refusing/add", { arguments: { a: 1, b: 2 } });
    expect(refused.body.message).toBe("Refusing: No call for [redacted] (code -32000)");
    expect(await loggedError(other.id)).toBe("Refusing: No call for [redacted] (code -32000)");
    await refusing.close();
  });
});

describe("the health of a server", () => {
  it("notices a rejected key and recovers when the secret gets a new value", async () => {
    tracker.state.apiKey = "tracker-key-2";
    const broken = await app.owner("POST", `/api/v1/servers/${serverId}/check`);
    expect(broken.body.status).toBe("error");
    expect(broken.body.statusMessage).toContain("refused the credentials (401)");
    const { token } = await app.createAgent([{ capability: "tools.tracker.add" }]);
    await app.owner("PATCH", "/api/v1/secrets/default/TRACKER_KEY", { value: "tracker-key-2" });
    const fixed = await app.owner("POST", `/api/v1/servers/${serverId}/check`);
    expect(fixed.body.status).toBe("connected");
    const run = await mcpClient(app, token).tool("execute", {
      code: `return (await tools.tracker.add({ a: 1, b: 1 })).sum;`,
    });
    expect(run.text).toBe("2");
  });
});
