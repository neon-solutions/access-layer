import { Effect } from "effect";
import { afterAll, expect, it } from "vitest";

import { sharedPrograms } from "../oracles/shared.ts";
import { BASE_URL } from "../support/app.ts";
import { histories } from "./resume-model.ts";

const { cases, duplicate, premature } = await histories();
const programs = sharedPrograms();
afterAll(programs.close);

it("covers all legal histories", () => {
  // No answer, one answer in any slot, or two answers in any two slots.
  expect(new Set(cases.map(({ actions }) => actions.join())).size).toBe(1 + 3 * 2 + 3 * 4);
});

it("detects a duplicate publish on an unanswered resume", () => {
  expect(
    duplicate.actions.some(
      (action, i) =>
        action === "resume" &&
        duplicate.checkpoints[i]?.pending &&
        duplicate.checkpoints[i]?.sent === 1,
    ),
  ).toBe(true);
});

it("detects completion after the program catches the first denial", () => {
  expect(premature.actions.find((action) => action !== "resume")).toBe("deny");
});

const capability = "tools.notebook.publish";
const code = (run: string) => `
  const args = {run: ${JSON.stringify(run)}, text: "same", ms: 0};
  const answers = [await tools.notebook.note(args)];
  for (let i = 0; i < 2; i++) {
    try { answers.push(await tools.notebook.publish(args)) }
    catch (error) { answers.push(error.message) }
  }
  console.log("finished");
  return answers;`;

it.each(cases)("resumes through $actions", async ({ actions, checkpoints }) => {
  const { run, createAgent, organizationId, userId, notebook, Executions, Approvals } =
    await programs.get();
  const agent = await createAgent([
    { capability: "tools.notebook.note" },
    { capability, approval: "required" },
  ]);
  const actor = { type: "user", id: userId, name: "Ada" } as const;
  const ids: string[] = [];
  const answers = ["#1"];
  const statuses: string[] = [];
  let executionId: string | undefined;

  for (const [index, expected] of checkpoints.entries()) {
    const action = actions[index - 1];
    // Rebuild the execution service to force every resume to use persistent state.
    const observed = await run(
      Effect.gen(function* () {
        const executions = yield* Executions;
        const approvals = yield* Approvals;
        if (action === "approve" || action === "deny") {
          const approvalId = ids.at(-1);
          if (!approvalId) throw new Error("Missing approval request");
          yield* approvals.decide({
            organizationId,
            approvalId,
            decision: action,
            reason: `denied at ${index}`,
            userId,
            actor,
          });
        }
        const result =
          executionId === undefined
            ? yield* executions.run({ agent, code: code(agent.agentId), waitMs: 0 })
            : yield* executions.resume({ agent, executionId, waitMs: 0 });
        const requests = (yield* approvals.list({ organizationId, pending: false })).filter(
          (request) => request.agentId === agent.agentId,
        );
        return { result, requests };
      }),
    );
    const { result, requests } = observed;
    const arrivals = notebook.arrivals.filter((call) => call.run === agent.agentId);
    expect(arrivals.map(({ tool, text }) => [tool, text])).toEqual([
      ["note", "same"],
      ...Array.from({ length: expected.sent }, () => ["publish", "same"]),
    ]);
    expect(requests).toHaveLength(expected.requests);
    const pending = requests.filter(({ status }) => status === "pending");
    expect(pending).toHaveLength(Number(expected.pending));
    if (pending[0] && ids.length < expected.requests) ids.push(pending[0].id);
    if (result.status === "awaiting_approval") executionId ??= result.executionId;
    if (action === "approve" || action === "deny") {
      statuses.push(action === "approve" ? "used" : "denied");
      answers.push(
        action === "approve" ? `#${expected.sent + 1}` : `This call was denied: denied at ${index}`,
      );
    }
    expect(result).toEqual(
      expected.pending
        ? {
            status: "awaiting_approval",
            executionId,
            approvals: [{ capability, url: `${BASE_URL}/approvals/${ids.at(-1)}` }],
          }
        : { status: "completed", result: answers, logs: ["finished"] },
    );
    expect(ids.map((id) => requests.find((request) => request.id === id)?.status)).toEqual([
      ...statuses,
      ...(expected.pending ? ["pending"] : []),
    ]);
  }
});
