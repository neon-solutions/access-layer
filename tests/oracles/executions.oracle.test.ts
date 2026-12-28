/*
This oracle owns the programs that agents run. It owns `src/services/executions.ts`.

```ts
executions.run({ agent, code, waitMs })             // → { status: "awaiting_approval", executionId, approvals }
executions.resume({ agent, executionId, waitMs })   // → { status: "completed", result, logs }
```

A program creates issues and asks a person before it publishes them. After the approval it starts
again from the top. When it takes another path than before, it creates issues a second time, or it
publishes something that nobody has seen.

The laws:

- "once": For every program, whatever order its answers come in and whenever a person answers, each
  of its calls reaches the server exactly once. README.md, "MCP".
- "same path": What a call sends depends only on answers that the program has seen, and the program
  sees all answers in one order, however often it is resumed. docs/security.md, "Code mode".
- "answers": The program waits until a person answered each call that needs approval, names those
  calls, and gets the refusals as errors. The same section.
- "interrupted": A call that was on its way when the server stopped is not repeated, and the program
  hears about it. The same section.
- "resumed by": Only the agent that started a program resumes it, for 24 hours. The same section.
- "time": A program has five minutes, and the agent hears when the runtime fails. The same section.
- "places": An agent, an organization and a server run only so many programs at the same time.
  docs/security.md, "Limits".

The server numbers the calls that it gets. A program that sends the numbers it has seen so far
shows its path, so the check compares only what the server got with what the program returned.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import fc from "fast-check";
import { afterAll } from "vitest";

import type { CodeRuntime } from "../../src/adapters/contracts.ts";
import type { Unavailable } from "../../src/api/errors.ts";
import type { ExecutionResult } from "../../src/services/executions.ts";
import { sharedPrograms } from "./shared.ts";
import { attemptAsync, byCheckpoint } from "./support.ts";

const programs = sharedPrograms();
afterAll(programs.close);

/** `publish` needs approval. */
type Tool = "note" | "publish";
interface Branch {
  readonly tool: Tool;
  /**
   * Some calls are equal, and some depend on the time and on random numbers. A string or a function
   * is no object with arguments, so that call goes nowhere.
   */
  readonly text: "a" | "b" | "random" | "string" | "function";
  /** How long the server takes. */
  readonly ms: number;
  /** A second call, which sends what the program has seen until then. */
  readonly next: Tool | null;
}
interface Plan {
  /** They start at the same time. */
  readonly branches: ReadonlyArray<Branch>;
  /** How many of the open approvals a person answers before the program is resumed. */
  readonly answers: "all" | "one";
  /** The answers of the person, one after the other. */
  readonly refuse: ReadonlyArray<boolean>;
  /** The agent gets another tool while the program waits. */
  readonly newTool: boolean;
}

const tool = fc.constantFrom<Tool>("note", "note", "publish");
const plan: fc.Arbitrary<Plan> = fc.record({
  branches: fc.array(
    fc.record({
      tool,
      text: fc.constantFrom<Branch["text"]>("a", "a", "b", "b", "random", "string", "function"),
      ms: fc.constantFrom(0, 10, 20),
      next: fc.option(tool, { nil: null }),
    }),
    { minLength: 1, maxLength: 4 },
  ),
  answers: fc.constantFrom("all" as const, "one" as const),
  refuse: fc.array(fc.constantFrom(false, false, true), { minLength: 0, maxLength: 3 }),
  newTool: fc.boolean(),
});

const codeOf = ({ branches }: Plan, run: string) => `
  const seen = [];
  const tools_ = Object.keys(tools.notebook).length;
  const call = async (tool, text, ms) => {
    const wrong = { string: "text", function: () => "text" }[text];
    try {
      seen.push(await tools.notebook[tool](wrong ?? { run: ${JSON.stringify(run)}, text, ms }));
    } catch (error) {
      seen.push(error.message);
    }
  };
  await Promise.all(${JSON.stringify(branches)}.map(async ({ tool, text, ms, next }) => {
    await call(tool, text === "random" ? "random " + Math.random() + " " + Date.now() : text, ms);
    if (next) await call(next, "after " + tools_ + JSON.stringify(seen), ms);
  }));
  console.log("done");
  return seen;`;

const isWrong = ({ text }: Branch) => text === "string" || text === "function";

/** The calls that need a server. */
const callsOf = (branches: ReadonlyArray<Branch>) =>
  branches.flatMap((branch) => [
    ...(isWrong(branch) ? [] : [branch.tool]),
    ...(branch.next ? [branch.next] : []),
  ]);

const note: Branch = { tool: "note", text: "a", ms: 0, next: null };
const calm = { answers: "all", refuse: [], newTool: false } as const;

interface Expected {
  readonly calls: number;
  readonly refused: number;
  readonly wrong: number;
}

const DENIED = "This call was denied: Not now";
const WRONG = "A tool takes one object with named arguments";

oracleProperty<Plan, Expected>({
  id: "executions/same-path",
  owns: ["src/services/executions.ts"],
  law: {
    statement:
      "For every program, whatever order its answers come in and whenever a person answers, each call reaches the server exactly once, and the program sees all answers in one order, however often it is resumed. It ends with every answer, and a refusal is an error in the program, like a call without named arguments.",
    authority:
      'README.md, "MCP": `resume` continues the program without repeating the calls that finished. docs/security.md, "Code mode": how a program goes on after an approval.',
    limits: "At most four calls at the same time, and one more after each of them.",
  },
  histories: {
    arbitrary: plan,
    runs: 15,
    fixedSeeds: [1],
    states: [
      "no approval",
      "resumed",
      "resumed twice",
      "refused",
      "equal calls",
      "answers in another order than the calls",
      "new tool while it waits",
      "random",
      "wrong arguments",
    ],
    // The gap check judges the schemas of the module with the first history only.
    constructed: [
      {
        name: "two approvals one after the other",
        enters: ["resumed twice", "refused", "wrong arguments"],
        build: () => ({
          ...calm,
          answers: "one",
          refuse: [true],
          branches: [
            { ...note, tool: "publish", next: "note" },
            { ...note, tool: "publish", text: "b", next: "publish" },
            { ...note, text: "function" },
            { ...note, text: "string", next: "note" },
          ],
        }),
      },
      {
        name: "the later call answers first",
        enters: ["no approval", "answers in another order than the calls"],
        build: () => ({
          ...calm,
          branches: [
            { ...note, ms: 20 },
            { ...note, text: "b", next: "note" },
          ],
        }),
      },
      {
        name: "the path depends on the order of the answers",
        enters: ["resumed", "answers in another order than the calls"],
        build: () => ({
          ...calm,
          branches: [
            { ...note, ms: 20, next: "publish" },
            { ...note, text: "b", next: "note" },
          ],
        }),
      },
      {
        name: "equal calls with different answers",
        enters: ["resumed", "equal calls"],
        build: () => ({
          ...calm,
          branches: [
            { ...note, ms: 10, next: "note" },
            { ...note, ms: 10, next: "publish" },
            { ...note, ms: 10 },
          ],
        }),
      },
      {
        name: "another tool appears while the program waits",
        enters: ["resumed", "new tool while it waits", "random"],
        build: () => ({
          ...calm,
          newTool: true,
          branches: [
            { ...note, text: "random", next: "note" },
            { ...note, tool: "publish" },
          ],
        }),
      },
    ],
  },
  reached: ({ branches, answers, refuse, newTool }) => {
    const publishes = callsOf(branches).filter((each) => each === "publish").length;
    const rounds = answers === "one" ? publishes : Number(publishes > 0);
    const equal = branches.filter(
      (each, index) =>
        each.text !== "random" &&
        !isWrong(each) &&
        branches.some(
          (one, at) =>
            at < index && one.tool === each.tool && one.text === each.text && one.ms === each.ms,
        ),
    );
    const states: ReadonlyArray<readonly [string, boolean]> = [
      ["no approval", publishes === 0],
      ["resumed", rounds > 0],
      ["resumed twice", rounds > 1],
      ["refused", refuse.slice(0, publishes).includes(true)],
      ["equal calls", equal.length > 0],
      [
        "answers in another order than the calls",
        branches.some((each, index) => branches.slice(index).some((later) => later.ms < each.ms)),
      ],
      ["new tool while it waits", newTool && rounds > 0],
      ["random", branches.some(({ text }) => text === "random")],
      ["wrong arguments", branches.some(isWrong)],
    ];
    return states.flatMap(([state, entered]) => (entered ? [state] : []));
  },
  model: ({ branches, refuse }) => {
    const calls = callsOf(branches);
    const publishes = calls.filter((each) => each === "publish").length;
    return {
      calls: calls.length,
      refused: refuse.slice(0, publishes).filter(Boolean).length,
      wrong: branches.filter(isWrong).length,
    };
  },
  driver: (history, observe) =>
    attemptAsync(observe, async () => {
      const { run, createAgent, organizationId, userId, notebook, Approvals, Executions, Grants } =
        await programs.get();
      const agent = await createAgent([
        { capability: "tools.notebook.note" },
        { capability: "tools.notebook.publish", approval: "required" },
      ]);
      const actor = { type: "user", id: userId, name: "Ada" } as const;
      await run(
        Effect.gen(function* () {
          const executions = yield* Executions;
          const approvals = yield* Approvals;
          const grants = yield* Grants;
          const code = codeOf(history, agent.agentId);
          const refuse = [...history.refuse];
          let result: ExecutionResult = yield* executions.run({ agent, code, waitMs: 0 });
          let executionId = "";
          for (let round = 0; result.status === "awaiting_approval" && round < 10; round += 1) {
            executionId = result.executionId;
            // Requests of the same moment have no order, and the person needs one.
            const open = (yield* approvals.list({ organizationId, pending: true }))
              .filter(({ agentId }) => agentId === agent.agentId)
              .toSorted((one, two) =>
                JSON.stringify(one.arguments) < JSON.stringify(two.arguments) ? -1 : 1,
              );
            observe(
              `round ${round}`,
              JSON.stringify(
                result.approvals.map(({ url }) => String(url.split("/").at(-1))).toSorted(),
              ) === JSON.stringify(open.map(({ id }) => id).toSorted()) && open.length > 0,
            );
            if (round === 0 && history.newTool) {
              yield* grants.add({
                organizationId,
                agentId: agent.agentId,
                agentName: agent.name,
                userId,
                actor,
                grant: { capability: "tools.notebook.other" },
              });
            }
            for (const { id } of history.answers === "one" ? open.slice(0, 1) : open) {
              yield* approvals.decide({
                organizationId,
                approvalId: id,
                decision: refuse.shift() ? "deny" : "approve",
                reason: "Not now",
                userId,
                actor,
              });
            }
            result = yield* executions.resume({ agent, executionId, waitMs: 0 });
          }
          observe("result", result);
          if (executionId !== "") {
            observe("again", yield* executions.resume({ agent, executionId, waitMs: 0 }));
          }
          observe(
            "arrivals",
            notebook.arrivals.flatMap((each) =>
              // Random numbers differ between two programs, but not between two runs of one.
              each.run === agent.agentId ? [each.text.replace(/^random .*/u, "random")] : [],
            ),
          );
        }),
      );
    }),
  check: (_, observations, { calls, refused, wrong }) => {
    const seen = byCheckpoint(observations);
    const result = seen.get("result");
    const arrivals = seen.get("arrivals");
    const error = differs("error", "once", seen.get("error"), undefined);
    if (error) return error;
    const answers: ReadonlyArray<unknown> =
      typeof result === "object" &&
      result !== null &&
      "result" in result &&
      Array.isArray(result.result)
        ? result.result
        : [];
    const texts: ReadonlyArray<unknown> = Array.isArray(arrivals) ? arrivals : [];
    const rounds = observations.flatMap(({ checkpoint, value }) =>
      checkpoint.startsWith("round") ? [value] : [],
    );
    // Each call that sends what the program has seen: a prefix of what it returned.
    const after = texts.flatMap((text) => {
      const [, count, list] = /^after (\d)(.*)$/u.exec(String(text)) ?? [];
      return list === undefined ? [] : [{ tools: count, seen: JSON.parse(list) }];
    });
    return (
      differs(
        "status",
        "answers",
        { ...Object(result), result: null },
        {
          status: "completed",
          result: null,
          logs: ["done"],
        },
      ) ??
      differs("arrivals", "once", texts.length, calls - refused) ??
      differs(
        "answers",
        "once",
        answers
          .flatMap((answer) => (answer === DENIED || answer === WRONG ? [] : [String(answer)]))
          .toSorted(),
        texts.map((_text, index) => `#${index + 1}`).toSorted(),
      ) ??
      differs(
        "refusals",
        "answers",
        [DENIED, WRONG].map((error) => answers.filter((answer) => answer === error).length),
        [refused, wrong],
      ) ??
      differs(
        "path",
        "same path",
        after,
        after.map(({ seen: before }) => ({ tools: "2", seen: answers.slice(0, before.length) })),
      ) ??
      differs(
        "approvals",
        "answers",
        rounds.every((each) => each === true),
        true,
      ) ??
      (seen.has("again") ? differs("again", "answers", seen.get("again"), result) : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a finished call goes out again",
      law: "once",
      history: { constructed: "the path depends on the order of the answers" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "arrivals" && Array.isArray(entry.value)
            ? { ...entry, value: [...entry.value, "a"] }
            : entry,
        ),
    },
  ],
});

interface Stopped {
  /** How many calls come before the one that the server is working on when it stops. */
  readonly before: number;
  readonly after: number;
  /** The last call needs approval, so the program starts a third time. */
  readonly publish: boolean;
}

const LOST =
  "An earlier run stopped during this call to notebook.note, so nobody knows if it took effect. It was not repeated.";

oracleProperty<Stopped, ReadonlyArray<string>>({
  id: "executions/interrupted",
  owns: ["src/services/executions.ts"],
  law: {
    statement:
      "For every moment in which the server stops, no call goes out twice. The program gets an error for the call that was on its way, and goes on with the others.",
    authority: 'docs/security.md, "Code mode": what happens when the server stops during a call.',
    limits: "Calls one after the other.",
  },
  histories: {
    arbitrary: fc.record({
      before: fc.nat({ max: 2 }),
      after: fc.nat({ max: 2 }),
      publish: fc.boolean(),
    }),
    runs: 5,
    fixedSeeds: [1],
    states: ["finished calls before", "goes on", "starts a third time"],
    constructed: [
      {
        name: "the server stops during the second call",
        enters: ["finished calls before", "goes on"],
        build: () => ({ before: 1, after: 1, publish: false }),
      },
      {
        name: "the program waits for an approval after the server stopped",
        enters: ["starts a third time"],
        build: () => ({ before: 1, after: 0, publish: true }),
      },
    ],
  },
  reached: ({ before, after, publish }) => [
    ...(before > 0 ? ["finished calls before"] : []),
    ...(after > 0 ? ["goes on"] : []),
    ...(publish ? ["starts a third time"] : []),
  ],
  model: ({ before, after, publish }) => {
    const calls = before + 1 + after + Number(publish);
    return Array.from({ length: calls }, (_, index) => (index === before ? LOST : `#${index + 1}`));
  },
  driver: ({ before, after, publish }, observe) =>
    attemptAsync(observe, async () => {
      const { run, query, createAgent, organizationId, userId, notebook, Approvals, Executions } =
        await programs.get();
      const agent = await createAgent([
        { capability: "tools.notebook.note" },
        { capability: "tools.notebook.publish", approval: "required" },
      ]);
      const arrivals = () => notebook.arrivals.filter((each) => each.run === agent.agentId).length;
      const branches = [
        ...Array.from({ length: before }, () => ({ tool: "note", ms: 0 })),
        { tool: "note", ms: 150 },
        ...Array.from({ length: after }, () => ({ tool: "note", ms: 0 })),
        ...(publish ? [{ tool: "publish", ms: 0 }] : []),
      ];
      const code = `const seen = [];
        for (const { tool, ms } of ${JSON.stringify(branches)}) {
          const call = { run: ${JSON.stringify(agent.agentId)}, text: "a", ms };
          seen.push(await tools.notebook[tool](call).catch((error) => error.message));
        }
        return seen;`;
      await run(
        Effect.gen(function* () {
          const executions = yield* Executions;
          const fiber = yield* Effect.forkChild(executions.run({ agent, code, waitMs: 0 }));
          while (arrivals() <= before) yield* Effect.sleep("2 millis");
          yield* Fiber.interrupt(fiber);
          const [stopped] = yield* Effect.promise(() =>
            query(`select id from al_execution where agent_id = $1`, [agent.agentId]),
          );
          const executionId = String(stopped.id);
          const early = yield* Effect.result(executions.resume({ agent, executionId, waitMs: 0 }));
          // Another server could still be working on it, until its time is over.
          observe("early", Result.isFailure(early) ? early.failure._tag : "resumed");
          yield* Effect.promise(() =>
            query(
              `update al_execution set running_until = running_until - interval '6 minutes'
               where id = $1`,
              [executionId],
            ),
          );
          let result = yield* executions.resume({ agent, executionId, waitMs: 0 });
          if (publish) {
            observe("waits", result.status);
            const approvals = yield* Approvals;
            const open = yield* approvals.list({ organizationId, pending: true });
            for (const { id, agentId } of open) {
              if (agentId !== agent.agentId) continue;
              yield* approvals.decide({
                organizationId,
                approvalId: id,
                decision: "approve",
                reason: undefined,
                userId,
                actor: { type: "user", id: userId, name: "Ada" },
              });
            }
            result = yield* executions.resume({ agent, executionId, waitMs: 0 });
          }
          observe("result", result);
          observe("arrivals", arrivals());
        }),
      );
    }),
  check: ({ publish }, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "interrupted", seen.get("error"), undefined) ??
      differs("early", "interrupted", seen.get("early"), "Conflict") ??
      differs(
        "waits",
        "interrupted",
        seen.get("waits"),
        publish ? "awaiting_approval" : undefined,
      ) ??
      differs("result", "interrupted", seen.get("result"), {
        status: "completed",
        result: expected,
        logs: [],
      }) ??
      differs("arrivals", "interrupted", seen.get("arrivals"), expected.length) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the call goes out again",
      law: "interrupted",
      history: { constructed: "the server stops during the second call" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "arrivals" ? { ...entry, value: 4 } : entry)),
    },
  ],
});

interface Resumed {
  readonly by: "its agent" | "another agent";
  /** The hours since the first run. */
  readonly hours: 0 | 23 | 25;
  /** Whether the database still has a readable answer of the first call. */
  readonly damaged: boolean;
  /** What the program does after the approval. */
  readonly ends: "returns" | "throws";
}

oracleProperty<Resumed, string>({
  id: "executions/resumed-by",
  owns: ["src/services/executions.ts"],
  law: {
    statement:
      "Only the agent that started a program can resume it, for 24 hours. When its stored answers cannot be read, the program stops, and nothing goes out again.",
    authority: 'docs/security.md, "Code mode": who can resume a program and for how long.',
    limits: "One finished call and one that waits.",
  },
  histories: {
    arbitrary: fc.record({
      by: fc.constantFrom("its agent" as const, "its agent" as const, "another agent" as const),
      hours: fc.constantFrom<0 | 23 | 25>(0, 23, 25),
      damaged: fc.constantFrom(false, false, true),
      ends: fc.constantFrom("returns" as const, "throws" as const),
    }),
    runs: 6,
    fixedSeeds: [1],
    states: ["another agent", "in time", "too late", "damaged", "throws"],
    constructed: [
      {
        name: "another agent resumes it",
        enters: ["another agent"],
        build: () => ({ by: "another agent", hours: 0, damaged: false, ends: "returns" }),
      },
      {
        name: "its agent resumes it after 23 hours",
        enters: ["in time"],
        build: () => ({ by: "its agent", hours: 23, damaged: false, ends: "returns" }),
      },
      {
        name: "the program throws after the approval",
        enters: ["throws"],
        build: () => ({ by: "its agent", hours: 0, damaged: false, ends: "throws" }),
      },
      {
        name: "its agent resumes it after 25 hours",
        enters: ["too late"],
        build: () => ({ by: "its agent", hours: 25, damaged: false, ends: "returns" }),
      },
      {
        name: "the answer of the first call is damaged",
        enters: ["damaged"],
        build: () => ({ by: "its agent", hours: 0, damaged: true, ends: "returns" }),
      },
    ],
  },
  reached: ({ by, hours, damaged, ends }) => {
    if (by === "another agent") return ["another agent"];
    if (hours === 25) return ["too late"];
    if (damaged) return ["damaged"];
    return [...(hours === 23 ? ["in time"] : []), ...(ends === "throws" ? ["throws"] : [])];
  },
  model: ({ by, hours, damaged, ends }) => {
    if (by === "another agent" || hours === 25) return "NotFound";
    if (damaged) return "Unavailable";
    return ends === "throws"
      ? 'failed: "Error: Not good" ["first"]'
      : 'completed: ["#1","#2"] ["first"]';
  },
  driver: ({ by, hours, damaged, ends }, observe) =>
    attemptAsync(observe, async () => {
      const { run, query, createAgent, organizationId, userId, notebook, Approvals, Executions } =
        await programs.get();
      const grants = [
        { capability: "tools.notebook.note" },
        { capability: "tools.notebook.publish", approval: "required" },
      ];
      const [agent, another] = [await createAgent(grants), await createAgent(grants)];
      const arrivals = () => notebook.arrivals.filter((each) => each.run === agent.agentId).length;
      const input = `{ run: ${JSON.stringify(agent.agentId)}, text: "a", ms: 0 }`;
      const code = `const first = await tools.notebook.note(${input});
        console.log("first");
        const second = await tools.notebook.publish(${input});
        ${ends === "throws" ? 'throw new Error("Not good");' : ""}
        return [first, second];`;
      await run(
        Effect.gen(function* () {
          const executions = yield* Executions;
          const approvals = yield* Approvals;
          const first = yield* executions.run({ agent, code, waitMs: 0 });
          if (first.status !== "awaiting_approval") return observe("first", first);
          const [asked] = first.approvals;
          yield* approvals.decide({
            organizationId,
            approvalId: String(asked?.url.split("/").at(-1)),
            decision: "approve",
            reason: undefined,
            userId,
            actor: { type: "user", id: userId, name: "Ada" },
          });
          observe("capability", asked?.capability);
          const { executionId } = first;
          yield* Effect.promise(async () => {
            await query(
              `update al_execution set expires_at = expires_at - $2::int * interval '1 hour'
               where id = $1`,
              [executionId, hours],
            );
            if (damaged) {
              await query(
                `update al_execution_call set outcome = 'damaged' where execution_id = $1`,
                [executionId],
              );
            }
          });
          const resume = Effect.result(
            executions.resume({
              agent: by === "its agent" ? agent : another,
              executionId,
              waitMs: 0,
            }),
          );
          const result = yield* resume;
          const textOf = (answer: typeof result) => {
            if (Result.isFailure(answer)) return answer.failure._tag;
            const { success } = answer;
            if (success.status === "awaiting_approval") return success.status;
            const value = success.status === "failed" ? success.error : success.result;
            return `${success.status}: ${JSON.stringify(value)} ${JSON.stringify(success.logs)}`;
          };
          observe("result", textOf(result));
          observe("arrivals", arrivals());
          if (Result.isSuccess(result)) observe("again", textOf(yield* resume));
        }),
      );
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    const ended = expected.includes(":");
    return (
      differs("error", "resumed by", seen.get("error"), undefined) ??
      differs("capability", "resumed by", seen.get("capability"), "tools.notebook.publish") ??
      differs("result", "resumed by", seen.get("result"), expected) ??
      differs("arrivals", "resumed by", seen.get("arrivals"), ended ? 2 : 1) ??
      differs("again", "resumed by", seen.get("again"), ended ? expected : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: "another agent gets the result",
      law: "resumed by",
      history: { constructed: "another agent resumes it" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "result" ? { ...entry, value: 'completed: ["#1","#2"]' } : entry,
        ),
    },
  ],
});

type Move =
  | {
      readonly do: "start";
      readonly organization: 0 | 1 | 2;
      readonly agent: 0 | 1 | 2;
      readonly programs: number;
    }
  /** The oldest programs end. */
  | { readonly do: "end"; readonly programs: number };

const start = (organization: 0 | 1 | 2, agent: 0 | 1 | 2, count: number): Move => ({
  do: "start",
  organization,
  agent,
  programs: count,
});

/** The places after each move, and how many of the new programs got one. */
const placesOf = (moves: ReadonlyArray<Move>) => {
  let running: ReadonlyArray<Extract<Move, { do: "start" }>> = [];
  return moves.map((move) => {
    if (move.do === "end") {
      running = running.slice(move.programs);
      return 0;
    }
    const own = running.filter(({ organization }) => organization === move.organization);
    const left = Math.min(
      8 - own.filter(({ agent }) => agent === move.agent).length,
      16 - own.length,
      32 - running.length,
      move.programs,
    );
    running = [...running, ...Array.from({ length: left }, () => move)];
    return left;
  });
};

oracleProperty<ReadonlyArray<Move>, ReadonlyArray<number>>({
  id: "executions/places",
  owns: ["src/services/executions.ts"],
  law: {
    statement:
      "For every order of programs that start and end, at most 8 programs of an agent, 16 of an organization and 32 in total run at the same time. Another one gets an error, and a program that ends makes room.",
    authority: 'docs/security.md, "Limits": programs at the same time on one server.',
    limits: "The programs run on an adapter that only waits, because 32 threads take 640 MB.",
  },
  histories: {
    arbitrary: fc.array(
      fc.oneof(
        {
          weight: 4,
          arbitrary: fc.record({
            do: fc.constant("start" as const),
            organization: fc.constantFrom<0 | 1 | 2>(0, 0, 1, 2),
            agent: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
            programs: fc.integer({ min: 1, max: 9 }),
          }),
        },
        {
          weight: 1,
          arbitrary: fc.record({
            do: fc.constant("end" as const),
            programs: fc.integer({ min: 1, max: 9 }),
          }),
        },
      ),
      { minLength: 1, maxLength: 8 },
    ),
    runs: 15,
    fixedSeeds: [1],
    states: ["agent is full", "organization is full", "server is full", "room again"],
    constructed: [
      {
        name: "nine programs of one agent",
        enters: ["agent is full"],
        build: () => [start(0, 0, 9)],
      },
      {
        name: "seventeen programs of one organization, and one of another",
        enters: ["organization is full"],
        build: () => [start(0, 0, 8), start(0, 1, 7), start(0, 2, 2), start(1, 0, 1)],
      },
      {
        name: "thirty-three programs",
        enters: ["server is full", "room again"],
        build: () => [
          start(0, 0, 8),
          start(0, 1, 8),
          start(1, 0, 8),
          start(1, 1, 7),
          start(2, 0, 2),
          { do: "end", programs: 1 },
          start(2, 0, 2),
        ],
      },
    ],
  },
  reached: (moves) => {
    const places = placesOf(moves);
    let running: ReadonlyArray<Extract<Move, { do: "start" }>> = [];
    const states: Array<string> = [];
    for (const [index, move] of moves.entries()) {
      if (move.do === "end") {
        if (states.length > 0) states.push("room again");
        running = running.slice(move.programs);
        continue;
      }
      const left = places[index] ?? 0;
      running = [...running, ...Array.from({ length: left }, () => move)];
      if (left === move.programs) continue;
      const own = running.filter(({ organization }) => organization === move.organization);
      if (own.filter(({ agent }) => agent === move.agent).length === 8)
        states.push("agent is full");
      if (own.length === 16) states.push("organization is full");
      if (running.length === 32) states.push("server is full");
    }
    return states;
  },
  model: placesOf,
  driver: (moves, observe) =>
    attemptAsync(observe, async () => {
      const { run, Executions } = await programs.get();
      const started: Array<string> = [];
      const ends: Array<() => void> = [];
      const waiting: CodeRuntime = {
        run: ({ code }) =>
          new Promise((resolve) => {
            started.push(code);
            ends.push(() => resolve({ type: "completed", value: null, logs: [] }));
          }),
      };
      const accepted = await run(
        Effect.gen(function* () {
          const executions = yield* Executions;
          const fibers: Array<Fiber.Fiber<ExecutionResult, Unavailable>> = [];
          const counts: Array<number> = [];
          for (const move of moves) {
            if (move.do === "end") {
              for (const end of ends.splice(0, move.programs)) end();
              for (const fiber of fibers.splice(0, move.programs)) yield* Fiber.join(fiber);
              counts.push(0);
              continue;
            }
            const agent = {
              agentId: `agent_${move.organization}_${move.agent}`,
              name: "Claude",
              organizationId: `places_${move.organization}`,
              organization: "Acme",
            };
            let count = 0;
            for (let index = 0; index < move.programs; index += 1) {
              const code = `return "${fibers.length} ${counts.length} ${index}"`;
              const fiber = yield* Effect.forkChild(executions.run({ agent, code, waitMs: 0 }));
              while (!started.includes(code) && fiber.pollUnsafe() === undefined) {
                yield* Effect.sleep("1 millis");
              }
              const exit = fiber.pollUnsafe();
              if (exit === undefined) {
                fibers.push(fiber);
                count += 1;
              } else if (!JSON.stringify(exit).includes("Too many programs run")) {
                observe("another answer", JSON.stringify(exit));
              }
            }
            counts.push(count);
          }
          for (const end of ends) end();
          return counts;
        }),
        waiting,
      );
      observe("accepted", accepted);
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "places", seen.get("error"), undefined) ??
      differs("another answer", "places", seen.get("another answer"), undefined) ??
      differs("accepted", "places", seen.get("accepted"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a ninth program of an agent",
      law: "places",
      history: { constructed: "nine programs of one agent" },
      corrupt: () => [{ checkpoint: "accepted", value: [9] }],
    },
  ],
});

interface Timed {
  /** When the program ends. */
  readonly seconds: number;
  /** The runtime can fail, such as when it finds no memory for a thread. */
  readonly runtime: "works" | "fails";
}

oracleProperty<Timed, string>({
  id: "executions/time",
  owns: ["src/services/executions.ts"],
  law: {
    statement:
      "A program that is not done after five minutes ends with an error. When the runtime itself fails before that, the agent gets an error too.",
    authority:
      'docs/security.md, "Code mode": how long a program may take, and what happens when the runtime fails.',
    limits: "The program runs on an adapter that waits on the clock of the test.",
  },
  histories: {
    arbitrary: fc.record({
      seconds: fc.constantFrom(1, 299, 300, 301, 400),
      runtime: fc.constantFrom("works" as const, "works" as const, "fails" as const),
    }),
    runs: 4,
    fixedSeeds: [1],
    states: ["in time", "too long", "the runtime fails"],
    constructed: [
      {
        name: "one second less",
        enters: ["in time"],
        build: () => ({ seconds: 299, runtime: "works" }),
      },
      {
        name: "one second more",
        enters: ["too long"],
        build: () => ({ seconds: 301, runtime: "works" }),
      },
      {
        name: "the runtime fails after a second",
        enters: ["the runtime fails"],
        build: () => ({ seconds: 1, runtime: "fails" }),
      },
    ],
  },
  reached: ({ seconds, runtime }) => {
    if (seconds === 300) return [];
    if (seconds > 300) return ["too long"];
    return [runtime === "works" ? "in time" : "the runtime fails"];
  },
  model: ({ seconds, runtime }) => {
    if (seconds === 300) return "either";
    if (seconds > 300) return "failed: The program took longer than 5 minutes";
    return runtime === "works"
      ? "completed"
      : "Unavailable: Running the program failed. The server log has the cause.";
  },
  driver: ({ seconds, runtime }, observe) =>
    attemptAsync(observe, async () => {
      const { run, Executions } = await programs.get();
      const clock = { end: () => {}, started: false, stopped: false };
      const slow: CodeRuntime = {
        run: ({ signal }) =>
          new Promise((resolve, reject) => {
            clock.started = true;
            clock.end = () =>
              runtime === "works"
                ? resolve({ type: "completed", value: null, logs: [] })
                : reject(new Error("No memory for a thread"));
            signal.addEventListener("abort", () => {
              clock.stopped = true;
            });
          }),
      };
      const agent = {
        agentId: `slow_${seconds}_${runtime}`,
        name: "Claude",
        organizationId: "slow",
        organization: "Acme",
      };
      const result = await run(
        Effect.gen(function* () {
          const executions = yield* Executions;
          const fiber = yield* Effect.forkChild(
            executions.run({ agent, code: "return 1", waitMs: 0 }),
          );
          const settle = TestClock.withLive(Effect.sleep("2 millis"));
          while (!clock.started) yield* settle;
          yield* settle;
          yield* TestClock.adjust(`${seconds} seconds`);
          clock.end();
          return yield* Effect.result(Fiber.join(fiber));
        }).pipe(Effect.provide(TestClock.layer())),
        slow,
      );
      const textOf = () => {
        if (Result.isFailure(result)) return `${result.failure._tag}: ${result.failure.message}`;
        const { success } = result;
        return success.status === "failed" ? `failed: ${success.error}` : success.status;
      };
      observe("result", textOf());
      observe("stopped", clock.stopped);
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    if (expected === "either")
      return differs("error", "time", seen.get("error"), undefined) ?? pass;
    return (
      differs("error", "time", seen.get("error"), undefined) ??
      differs("result", "time", seen.get("result"), expected) ??
      differs("stopped", "time", seen.get("stopped"), expected.startsWith("failed")) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the program goes on",
      law: "time",
      history: { constructed: "one second more" },
      corrupt: () => [
        { checkpoint: "result", value: "completed" },
        { checkpoint: "stopped", value: false },
      ],
    },
  ],
});
