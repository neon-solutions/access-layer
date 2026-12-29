import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startApp, type TestApp } from "./support/app.ts";
import { startTracker } from "./support/downstream.ts";
import { mcpClient } from "./support/mcp.ts";

let app: TestApp;
let tracker: Awaited<ReturnType<typeof startTracker>>;

beforeAll(async () => {
  app = await startApp();
  tracker = await startTracker("v2026_07_28");
  tracker.state.apiKey = "";
  await app.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "none",
  });
});
afterAll(async () => {
  await app.close();
  await tracker.close();
});

describe("approvals", () => {
  const askThenResume = async (decision: "approve" | "deny") => {
    const agent = await app.createAgent([
      { capability: "tools.tracker.create_issue" },
      { capability: "tools.tracker.delete_repo", approval: "required" },
    ]);
    const client = mcpClient(app, agent.token);
    const before = tracker.state.issues.length;
    const execution = client.tool("execute", {
      code: `const issue = await tools.tracker.create_issue({ repo: "a/b", title: "Before" });
        const deleted = await tools.tracker.delete_repo({ repo: "a/b" });
        return { issue, deleted };`,
    });
    let pending: { id: string; agentId: string; arguments: unknown } | undefined;
    while (!pending) {
      const list = await app.owner("GET", "/api/v1/approvals?status=pending");
      pending = list.body.find((entry: { agentId: string }) => entry.agentId === agent.id);
    }
    return { agent, client, before, execution, pending, decision };
  };

  it("waits for a person and goes on after the approval", async () => {
    const { before, execution, pending } = await askThenResume("approve");
    expect(pending.arguments).toEqual({ repo: "a/b" });
    await app.owner("POST", `/api/v1/approvals/${pending.id}`, { decision: "approve" });
    const result = await execution;
    expect(JSON.parse(result.text)).toMatchObject({ deleted: "Deleted a/b" });
    expect(tracker.state.issues).toHaveLength(before + 1);
  });

  it("throws in the program when the person says no", async () => {
    const { execution, pending } = await askThenResume("deny");
    await app.owner("POST", `/api/v1/approvals/${pending.id}`, {
      decision: "deny",
      reason: "Keep it",
    });
    const result = await execution;
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Keep it");
  });

  it("does not call the tool when the grant was revoked in the meantime", async () => {
    const { agent, execution, pending } = await askThenResume("approve");
    const detail = await app.owner("GET", `/api/v1/agents/${agent.id}`);
    for (const { id, approval } of detail.body.grants) {
      if (approval === "required") {
        await app.owner("DELETE", `/api/v1/agents/${agent.id}/grants/${id}`);
      }
    }
    await app.owner("POST", `/api/v1/approvals/${pending.id}`, { decision: "approve" });
    const result = await execution;
    expect(result.isError).toBe(true);
    expect(result.text).toContain("No grant allows tools.tracker.delete_repo");
  });

  it("resumes a put-aside execution without repeating finished calls", async () => {
    const { client, before, execution, pending } = await askThenResume("approve");
    const waiting = await execution;
    expect(waiting.text).toContain("status: awaiting_approval");
    expect(waiting.text).toContain(`/approvals/${pending.id}`);
    const executionId = /executionId: (\S+)/u.exec(waiting.text)?.[1];
    await app.owner("POST", `/api/v1/approvals/${pending.id}`, { decision: "approve" });
    const resumed = await client.tool("resume", { executionId });
    expect(JSON.parse(resumed.text)).toMatchObject({ deleted: "Deleted a/b" });
    expect(tracker.state.issues).toHaveLength(before + 1);
    const again = await client.tool("resume", { executionId });
    expect(again.text).toBe(resumed.text);
  });

  it("keeps an approved execution when its agent runs too many programs", async () => {
    const { agent, client, execution, pending } = await askThenResume("approve");
    const executionId = /executionId: (\S+)/u.exec((await execution).text)?.[1];
    await app.owner("POST", `/api/v1/approvals/${pending.id}`, { decision: "approve" });
    const code = `return await tools.tracker.delete_repo({ repo: "c/d" });`;
    const others = Array.from({ length: 8 }, () => client.tool("execute", { code }));
    let waiting = 0;
    while (waiting < 8) {
      const list = await app.owner("GET", "/api/v1/approvals?status=pending");
      waiting = list.body.filter((entry: { agentId: string }) => entry.agentId === agent.id).length;
    }
    const refused = await client.tool("resume", { executionId });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain("Too many programs");
    await Promise.all(others);
    const resumed = await client.tool("resume", { executionId });
    expect(JSON.parse(resumed.text)).toMatchObject({ deleted: "Deleted a/b" });
  });

  it("counts a program until its last call ends, also when it did not wait for the call", async () => {
    const agent = await app.createAgent([
      { capability: "tools.tracker.delete_repo", approval: "required" },
    ]);
    const client = mcpClient(app, agent.token);
    const pending = async () => {
      const list = await app.owner("GET", "/api/v1/approvals?status=pending");
      return list.body.filter((entry: { agentId: string }) => entry.agentId === agent.id);
    };
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        client.tool("execute", {
          code: `tools.tracker.delete_repo({ repo: "left/${index}" }); return "early";`,
        }),
      ),
    );
    expect(answers.map(({ text }) => text)).toEqual(Array.from({ length: 8 }, () => "early"));
    const next = () => client.tool("execute", { code: "return 1;" });
    expect((await next()).text).toContain("Too many programs");
    while ((await pending()).length < 8);
    for (const { id } of await pending()) {
      await app.owner("POST", `/api/v1/approvals/${id}`, { decision: "deny" });
    }
    await expect.poll(async () => (await next()).text, { timeout: 5000 }).toBe("1");
  });

  it("allows one call per approval, or every call for a while", async () => {
    const agent = await app.createAgent([
      { capability: "tools.tracker.delete_repo", approval: "required" },
    ]);
    const remove = () =>
      agent.call("POST", "/tools/tracker/delete_repo", { arguments: { repo: "a/b" } });
    const first = await remove();
    expect(first.body._tag).toBe("ApprovalPending");
    await app.owner("POST", `/api/v1/approvals/${first.body.approvalId}`, { decision: "approve" });
    expect((await remove()).status).toBe(200);
    const second = await remove();
    expect(second.status).toBe(409);
    await app.owner("POST", `/api/v1/approvals/${second.body.approvalId}`, {
      decision: "approve",
      allowForMinutes: 60,
    });
    expect((await remove()).status).toBe(200);
    expect((await remove()).status).toBe(200);
  });

  it.each([1, 600])("caps a %i-minute approval at the original expiry", async (allowForMinutes) => {
    const agent = await app.createAgent([
      { capability: "tools.tracker.delete_repo", approval: "required", expiresInMinutes: 5 },
    ]);
    const original = await app.owner("GET", `/api/v1/agents/${agent.id}`);
    const [source] = original.body.grants;
    const deadline = Date.parse(source.expiresAt);
    expect(deadline).toBe(Date.parse(source.createdAt) + 5 * 60_000);
    const asked = await agent.call("POST", "/tools/tracker/delete_repo", {
      arguments: { repo: "a/b" },
    });
    expect(asked.body._tag).toBe("ApprovalPending");
    const approved = await app.owner("POST", `/api/v1/approvals/${asked.body.approvalId}`, {
      decision: "approve",
      allowForMinutes,
    });
    expect(approved.status).toBe(200);
    const { body } = await app.owner("GET", `/api/v1/agents/${agent.id}`);
    expect(body.grants).toHaveLength(2);
    expect(body.grants).toContainEqual(source);
    const temporary = body.grants.find((grant: { approval: string }) => grant.approval === "auto");
    const requested = Date.parse(temporary.createdAt) + allowForMinutes * 60_000;
    expect(Date.parse(temporary.expiresAt)).toBe(Math.min(requested, deadline));
  });
});
