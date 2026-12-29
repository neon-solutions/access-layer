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
  hears about it. Each call has its own audit entry, even when two notes have identical arguments.
  docs/security.md, "Code mode" and "Audit log".
- "resumed by": Only the agent that started a program resumes it, for 24 hours. The same section.
- "time": A program has five minutes, and the agent hears when the runtime fails. The same section.
- "places": An agent, an organization and a server run only so many programs at the same time.
  docs/security.md, "Limits".

The server numbers the calls that it gets. A program that sends the numbers it has seen so far
shows its path, so the check compares only what the server got with what the program returned.
*/
import { createHash } from "node:crypto";

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Cause, Effect, Fiber, Logger, Predicate, Result } from "effect";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import { afterAll } from "vitest";

import type { CodeRuntime, ToolOutcome } from "../../src/adapters/contracts.ts";
import type { Unavailable } from "../../src/api/errors.ts";
import type { ExecutionResult } from "../../src/services/executions.ts";
import type { TestPrograms } from "./programs.ts";
import { attemptAsync, byCheckpoint } from "./support.ts";

// Load dependencies once. The driver observes a failed import just like a failed startup.
const programs = await import("./programs.ts").then(
  ({ startPrograms }) => ({ startPrograms }),
  (error: unknown) => ({ error }),
);
let startedPrograms: TestPrograms | undefined;
const getPrograms = async () => {
  if ("error" in programs) throw programs.error;
  return (startedPrograms ??= await programs.startPrograms());
};
afterAll(async () => {
  await startedPrograms?.close();
});

/** Some calls settle after their program has already ended. */
const trackCalls = (quickJs: CodeRuntime) => {
  const calls: Array<Promise<ToolOutcome>> = [];
  const seeds: Array<{ now: number; random: number }> = [];
  const recorded: CodeRuntime = {
    run: (input) => {
      seeds.push({ now: input.seed.now, random: input.seed.random });
      return quickJs.run({
        ...input,
        callTool: (call) => {
          const answer = input.callTool(call);
          calls.push(answer);
          return answer;
        },
      });
    },
  };
  return { calls, recorded, seeds };
};

/** `publish` needs approval. */
type Tool = "note" | "publish";
const tool = fc.constantFrom<Tool>("note", "note", "publish");

interface Stopped {
  /** Calls that start together. The server answers the quick ones before it stops. */
  readonly quick: number;
  readonly throws: boolean;
  readonly slow: number;
  /** How many of the quick answers it could not save. */
  readonly unsaved: number;
  /** A pair sends the same snapshot of the replies twice after the restart. */
  readonly later: ReadonlyArray<Tool | "pair">;
}

const continuation = ({ later }: Stopped) =>
  later.flatMap((step) => (step === "pair" ? ["note", "note"] : [step]));

const LOST =
  "An earlier run stopped during this call to notebook.note, so nobody knows if it took effect. It was not repeated.";

/** The calls whose answers got lost. One of them has to be on its way when the server stops. */
const lostOf = ({ quick, slow, unsaved }: Stopped) => slow + Math.min(unsaved, quick);

oracleProperty<Stopped, { readonly calls: number; readonly lost: number; readonly waits: number }>({
  id: "executions/interrupted",
  owns: ["src/services/executions.ts"],
  law: {
    statement:
      "For every moment in which the server stops, no call goes out twice. The program gets an error for each call that was on its way, and goes on with the others. When it starts again later, it sees everything in the same order again.",
    authority: 'docs/security.md, "Code mode": what happens when the server stops during a call.',
    limits: "The server stops once. A row without an answer stands for one that was not saved.",
  },
  histories: {
    arbitrary: fc.record({
      quick: fc.nat({ max: 3 }),
      throws: fc.boolean(),
      slow: fc.integer({ min: 1, max: 2 }),
      unsaved: fc.nat({ max: 2 }),
      later: fc.array(fc.oneof(tool, fc.constant("pair" as const)), { maxLength: 4 }),
    }),
    runs: 8,
    fixedSeeds: [1],
    fixed: [
      {
        name: "a failed continuation sends identical notes with separate audit entries",
        history: { throws: true, quick: 1, slow: 1, unsaved: 0, later: ["pair"] },
        enters: ["repeated notes", "stored failure"],
      },
      {
        name: "a resumed program logs both replies before throwing",
        history: { throws: true, quick: 1, slow: 1, unsaved: 0, later: [] },
        enters: ["finished calls before", "stored failure"],
      },
      {
        name: "the server stops during the first call",
        history: { throws: false, quick: 0, slow: 1, unsaved: 0, later: [] },
        enters: ["no saved answer"],
      },
      {
        name: "a lost reply before a saved one followed by a publish",
        history: { throws: false, quick: 2, slow: 1, unsaved: 1, later: ["publish"] },
        enters: ["unsaved before saved", "starts a third time"],
      },
    ],
    states: [
      "repeated notes",
      "stored failure",
      "finished calls before",
      "several lost",
      "unsaved before saved",
      "starts a third time",
      "no saved answer",
    ],
    constructed: [
      {
        name: "two identical notes precede a publish that needs approval",
        enters: ["repeated notes", "starts a third time"],
        build: () => ({ throws: false, quick: 1, slow: 1, unsaved: 0, later: ["pair", "publish"] }),
      },
      {
        name: "a failed program keeps its error and logs when resumed again",
        enters: ["stored failure"],
        build: () => ({ throws: true, quick: 1, slow: 1, unsaved: 0, later: [] }),
      },
      {
        name: "the server stops before either reply",
        enters: ["no saved answer", "several lost"],
        build: () => ({
          throws: false,
          quick: 0,
          slow: 2,
          unsaved: 0,
          later: ["publish", "publish"],
        }),
      },
      {
        name: "the server stops during the second call",
        enters: ["finished calls before"],
        build: () => ({ throws: false, quick: 1, slow: 1, unsaved: 0, later: ["note"] }),
      },
      {
        name: "two answers were not saved, and the program waits for two approvals later",
        enters: [
          "finished calls before",
          "several lost",
          "unsaved before saved",
          "starts a third time",
        ],
        build: () => ({
          throws: false,
          quick: 3,
          slow: 1,
          unsaved: 2,
          later: ["note", "publish", "note", "publish"],
        }),
      },
    ],
  },
  reached: (stopped) => {
    const { quick, slow, unsaved, later } = stopped;
    const saved = quick + slow - lostOf(stopped);
    return [
      ...(later.includes("pair") ? ["repeated notes"] : []),
      ...(stopped.throws ? ["stored failure"] : []),
      ...(saved > 0 ? ["finished calls before"] : ["no saved answer"]),
      ...(lostOf(stopped) > 1 ? ["several lost"] : []),
      ...(saved > 0 && unsaved > 0 ? ["unsaved before saved"] : []),
      ...(later.includes("publish") ? ["starts a third time"] : []),
    ];
  },
  model: (stopped) => ({
    calls: stopped.quick + stopped.slow + continuation(stopped).length,
    lost: lostOf(stopped),
    waits: stopped.later.filter((each) => each === "publish").length,
  }),
  driver: ({ quick, slow, unsaved, later, throws }, observe) =>
    attemptAsync(observe, async () => {
      const {
        run,
        query,
        createAgent,
        organizationId,
        userId,
        notebook,
        Audit,
        Approvals,
        Executions,
        quickJs,
      } = await getPrograms();
      const agent = await createAgent([
        { capability: "tools.notebook.note" },
        { capability: "tools.notebook.publish", approval: "required" },
      ]);
      const arrivals = () => notebook.arrivals.filter((each) => each.run === agent.agentId);
      // Enter the real runtime only after a second client has tried to claim the
      // same continuation. The first client already owns its renewed lease here.
      let onResume: (() => Promise<void>) | undefined;
      const tracked = trackCalls({
        run: async (input) => {
          const checkLease = onResume;
          onResume = undefined;
          if (checkLease) await checkLease();
          return quickJs.run(input);
        },
      });
      const together = Array.from({ length: quick + slow }, (_, index) => (index < quick ? 0 : 1));
      const code = `const seen = [];
        const call = async (tool, text, ms) => {
          const args = { run: ${JSON.stringify(agent.agentId)}, text, ms };
          seen.push(await tools.notebook[tool](args).catch((error) => error.message));
        };
        await Promise.all(${JSON.stringify(together)}.map((ms, index) => call("note", "first " + index, ms)));
        for (const step of ${JSON.stringify(later)}) {
          const text = JSON.stringify(seen);
          if (step === "pair") {
            await call("note", text, 0);
            await call("note", text, 0);
          } else await call(step, text, 0);
        }
        ${throws ? 'console.log(JSON.stringify(seen)); throw new Error("Stopped");' : "return seen;"}`;
      const answered = (after: string) =>
        query(
          `select c.call_ref from al_execution_call c join al_execution e on e.id = c.execution_id
           where e.agent_id = $1 and c.position is not null ${after}`,
          [agent.agentId],
        );
      await run(
        Effect.gen(function* () {
          const executions = yield* Executions;
          const approvals = yield* Approvals;
          const finished = yield* Effect.acquireUseRelease(
            Effect.sync(() => notebook.holdDelayed(agent.agentId)),
            () =>
              Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(executions.run({ agent, code, waitMs: 0 }));
                // Wait for the downstream calls, independently of what the journal saved.
                while (arrivals().length < together.length) {
                  if (fiber.pollUnsafe() !== undefined) return yield* Fiber.join(fiber);
                  yield* Effect.sleep("2 millis");
                }
                yield* Effect.promise(() => Promise.allSettled(tracked.calls.slice(0, quick)));
                const [journal] = yield* Effect.promise(() =>
                  query(
                    `select count(c.call_ref)::int as started,
                    e.running_until >= e.created_at + interval '5 minutes' as leased
                   from al_execution e left join al_execution_call c on c.execution_id = e.id
                   where e.agent_id = $1 group by e.id`,
                    [agent.agentId],
                  ),
                );
                observe("running", [journal?.started, journal?.leased]);
                yield* Fiber.interrupt(fiber);
                return undefined;
              }),
            (release) => Effect.sync(release),
          );
          if (finished !== undefined) return observe("early", finished);
          yield* Effect.promise(() => Promise.allSettled(tracked.calls));
          observe("saved before resume", (yield* Effect.promise(() => answered(""))).length);
          const [stopped] = yield* Effect.promise(() =>
            query(`select id from al_execution where agent_id = $1`, [agent.agentId]),
          );
          const executionId = String(stopped.id);
          // The first program can still be running just before its five-minute deadline.
          yield* Effect.promise(() =>
            query(
              `update al_execution set running_until = running_until - interval '299 seconds'
             where id = $1`,
              [executionId],
            ),
          );
          const early = yield* Effect.result(executions.resume({ agent, executionId, waitMs: 0 }));
          // Another server could still be working on it, until its time is over.
          observe("early", Result.isFailure(early) ? early.failure._tag : "resumed");
          yield* Effect.promise(async () => {
            for (const { call_ref: ref } of (await answered("order by c.position")).slice(
              0,
              unsaved,
            )) {
              await query(
                `update al_execution_call set outcome = null, position = null
                 where execution_id = $1 and call_ref = $2`,
                [executionId, ref],
              );
            }
            await query(
              `update al_execution set running_until = running_until - interval '61 seconds'
               where id = $1`,
              [executionId],
            );
          });
          onResume = async () => {
            const other = await run(
              Effect.gen(function* () {
                const second = yield* Executions;
                return yield* Effect.result(second.resume({ agent, executionId, waitMs: 0 }));
              }),
            );
            observe("concurrent", Result.isFailure(other) ? other.failure._tag : "resumed");
          };
          let result = yield* executions.resume({
            agent,
            executionId,
            waitMs: 0,
          });
          const replay = yield* Effect.promise(() =>
            Promise.all(tracked.calls.slice(together.length, 2 * together.length)),
          );
          observe("replayed results", replay.filter((answer) => answer.type === "result").length);
          let waits = 0;
          for (; result.status === "awaiting_approval" && waits < 10; waits += 1) {
            const open = yield* approvals.list({
              organizationId,
              pending: true,
            });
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
            result = yield* executions.resume({
              agent,
              executionId,
              waitMs: 0,
            });
          }
          observe("waits", waits);
          // A failed program exposes the answers in its log instead of a return value.
          const value: unknown =
            result.status === "failed"
              ? JSON.parse(result.logs[0] ?? "null")
              : result.status === "completed"
                ? result.result
                : null;
          const answers: ReadonlyArray<unknown> = Array.isArray(value) ? value : [];
          observe("status", result.status === "failed" ? result.error : result.status);
          const again = yield* executions.resume({ agent, executionId, waitMs: 0 });
          observe("same result", JSON.stringify(result) === JSON.stringify(again));
          observe("answers", answers.length);
          observe("lost", answers.filter((answer) => answer === LOST).length);
          observe("different answers", new Set(answers.filter((answer) => answer !== LOST)).size);
          observe("arrivals", arrivals().length);
          const audit = yield* Audit;
          const entries = yield* audit.list({
            organizationId,
            actorId: agent.agentId,
            action: "tool.call",
            limit: arrivals().length + 1,
          });
          // Reconstruct each call from the arguments received by the notebook.
          const bases = arrivals().map(({ tool: name, ms, run: agentId, text }) => {
            const args = JSON.stringify({ ms, run: agentId, text });
            const digest = createHash("sha256").update(args).digest("base64url").slice(0, 16);
            return `${executionId}/notebook.${name}:${digest}`;
          });
          const refs = bases.map((base, index) => {
            const previous = bases.slice(0, index).filter((other) => other === base);
            return `${base}:${previous.length}`;
          });
          const logged = entries.map(({ detail }) =>
            Predicate.isReadonlyObject(detail) && typeof detail["call"] === "string"
              ? detail["call"]
              : "",
          );
          observe("audit", JSON.stringify(logged.toSorted()) === JSON.stringify(refs.toSorted()));
          observe("repeated", bases.length - new Set(bases).size);
          observe(
            "first calls",
            arrivals()
              .slice(0, together.length)
              .map(({ tool: name, text }) => `${name} ${text}`)
              .toSorted(),
          );
          observe(
            "continuation",
            arrivals()
              .slice(together.length)
              .map(({ tool: name }) => name),
          );
          // The order of the first calls depends on the speed of the computer.
          const starts = new Set(
            answers.map((_, length) => JSON.stringify(answers.slice(0, length))),
          );
          observe(
            "path",
            arrivals().flatMap(({ text }) =>
              text.startsWith("first") || starts.has(text) ? [] : [text],
            ),
          );
        }),
        tracked.recorded,
      );
      observe(
        "seeds",
        tracked.seeds.length > 1 &&
          tracked.seeds.every(
            (seed) =>
              seed.now === tracked.seeds[0]?.now && seed.random === tracked.seeds[0]?.random,
          ),
      );
    }),
  check: (stopped, observations, { calls, lost, waits }) => {
    const { quick, slow, later, throws } = stopped;
    const seen = byCheckpoint(observations);
    return (
      differs("error", "interrupted", seen.get("error"), undefined) ??
      differs("running", "interrupted", seen.get("running"), [quick + slow, true]) ??
      differs("seeds", "interrupted", seen.get("seeds"), true) ??
      differs("saved before resume", "interrupted", seen.get("saved before resume"), quick) ??
      differs("early", "interrupted", seen.get("early"), "Conflict") ??
      differs("concurrent", "interrupted", seen.get("concurrent"), "Conflict") ??
      differs(
        "replayed results",
        "interrupted",
        seen.get("replayed results"),
        quick + slow - lost,
      ) ??
      differs(
        "status",
        "interrupted",
        seen.get("status"),
        throws ? "Error: Stopped" : "completed",
      ) ??
      differs("same result", "interrupted", seen.get("same result"), true) ??
      differs("path", "interrupted", seen.get("path"), []) ??
      differs("waits", "interrupted", seen.get("waits"), waits) ??
      differs(
        "first calls",
        "interrupted",
        seen.get("first calls"),
        Array.from({ length: quick + slow }, (_, index) => `note first ${index}`),
      ) ??
      differs("continuation", "interrupted", seen.get("continuation"), continuation(stopped)) ??
      differs("audit", "interrupted", seen.get("audit"), true) ??
      differs(
        "repeated",
        "interrupted",
        seen.get("repeated"),
        later.filter((step) => step === "pair").length,
      ) ??
      differs("answers", "interrupted", seen.get("answers"), calls) ??
      differs("lost", "interrupted", seen.get("lost"), lost) ??
      differs("different answers", "interrupted", seen.get("different answers"), calls - lost) ??
      differs("arrivals", "interrupted", seen.get("arrivals"), calls) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the audit log identifies both notes as the same call",
      law: "interrupted",
      history: { constructed: "two identical notes precede a publish that needs approval" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "audit" ? { ...entry, value: false } : entry)),
    },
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
  /** The first reply, which the program has to get back on resume. */
  readonly note: "ok" | "bad delay" | "too many bytes";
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
      note: fc.constantFrom<Resumed["note"]>("ok", "ok", "ok", "bad delay", "too many bytes"),
    }),
    runs: 10,
    fixedSeeds: [1],
    fixed: [
      {
        name: "a stored failure on a second resume",
        history: { by: "its agent", hours: 23, damaged: false, ends: "throws", note: "ok" },
        enters: ["in time", "throws"],
      },
    ],
    states: [
      "another agent",
      "in time",
      "too late",
      "damaged",
      "throws",
      "bad delay",
      "too many bytes",
    ],
    constructed: [
      {
        name: "the program throws after the approval",
        enters: ["throws"],
        build: () => ({
          note: "ok",
          by: "its agent",
          hours: 0,
          damaged: false,
          ends: "throws",
        }),
      },
      {
        name: "the tool refuses a string as its delay",
        enters: ["bad delay"],
        build: () => ({
          note: "bad delay",
          by: "its agent",
          hours: 0,
          damaged: false,
          ends: "returns",
        }),
      },
      {
        name: "a note with a million characters exceeds two million bytes",
        enters: ["too many bytes"],
        build: () => ({
          note: "too many bytes",
          by: "its agent",
          hours: 0,
          damaged: false,
          ends: "returns",
        }),
      },
      {
        name: "another agent resumes it",
        enters: ["another agent"],
        build: () => ({
          note: "ok",
          by: "another agent",
          hours: 0,
          damaged: false,
          ends: "returns",
        }),
      },
      {
        name: "its agent resumes it after 23 hours",
        enters: ["in time"],
        build: () => ({
          note: "ok",
          by: "its agent",
          hours: 23,
          damaged: false,
          ends: "returns",
        }),
      },
      {
        name: "its agent resumes it after 25 hours",
        enters: ["too late"],
        build: () => ({
          note: "ok",
          by: "its agent",
          hours: 25,
          damaged: false,
          ends: "returns",
        }),
      },
      {
        name: "the answer of the first call is damaged",
        enters: ["damaged"],
        build: () => ({
          note: "ok",
          by: "its agent",
          hours: 0,
          damaged: true,
          ends: "returns",
        }),
      },
    ],
  },
  reached: ({ by, hours, damaged, ends, note }) => {
    if (by === "another agent") return ["another agent"];
    if (hours === 25) return ["too late"];
    if (damaged) return ["damaged"];
    return [
      ...(note === "ok" ? [] : [note]),
      ...(hours === 23 ? ["in time"] : []),
      ...(ends === "throws" ? ["throws"] : []),
    ];
  },
  model: ({ by, hours, damaged, ends, note }) => {
    if (by === "another agent" || hours === 25) return "NotFound";
    if (damaged) return "Unavailable";
    if (ends === "returns" && note === "bad delay")
      return 'completed: ["invalid parameters","#1"] ["first"]';
    if (ends === "returns" && note === "too many bytes")
      return 'completed: ["Notebook: The arguments are larger than 2 MB, so the tool was not called.","#1"] ["first"]';
    return ends === "throws"
      ? 'failed: "Error: Not good" ["first"]'
      : 'completed: ["#1","#2"] ["first"]';
  },
  driver: ({ by, hours, damaged, ends, note }, observe) =>
    attemptAsync(observe, async () => {
      const {
        run,
        query,
        createAgent,
        organizationId,
        userId,
        notebook,
        Approvals,
        Executions,
        quickJs,
      } = await getPrograms();
      const grants = [
        { capability: "tools.notebook.note" },
        { capability: "tools.notebook.publish", approval: "required" },
      ];
      const [agent, another] = [await createAgent(grants), await createAgent(grants)];
      const arrivals = () => notebook.arrivals.filter((each) => each.run === agent.agentId).length;
      const input = `{ run: ${JSON.stringify(agent.agentId)}, text: "a", ms: 0 }`;
      const args =
        note === "ok"
          ? input
          : note === "bad delay"
            ? `{...${input}, ms:"one"}`
            : `{...${input},text:"é".repeat(1_000_000)}`;
      const { calls, recorded } = trackCalls(quickJs);
      const code = `const first = await tools.notebook.note(${args}).catch(error =>
        error.message.startsWith("Invalid parameters for tool 'note'") ? "invalid parameters" : error.message);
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
          // A later release has to find calls recorded by the previous one.
          if (note === "ok") {
            const [row] = yield* Effect.promise(() =>
              query(
                "select call_ref from al_execution_call where execution_id = $1 and position = 0",
                [executionId],
              ),
            );
            const canonical = JSON.stringify({ ms: 0, run: agent.agentId, text: "a" });
            const digest = createHash("sha256").update(canonical).digest("base64url").slice(0, 16);
            observe("stored call", row?.call_ref === `notebook.note:${digest}:0`);
          }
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
          const replies = yield* Effect.promise(() => Promise.allSettled(calls));
          observe(
            "replies",
            replies.flatMap((reply) => (reply.status === "fulfilled" ? [reply.value.type] : [])),
          );
        }),
        recorded,
      );
    }),
  check: ({ note }, observations, expected) => {
    const seen = byCheckpoint(observations);
    const ended = expected.includes(":");
    const first = note === "ok" ? "result" : "error";
    return (
      differs("error", "resumed by", seen.get("error"), undefined) ??
      differs(
        "stored call",
        "resumed by",
        seen.get("stored call"),
        note === "ok" ? true : undefined,
      ) ??
      differs("capability", "resumed by", seen.get("capability"), "tools.notebook.publish") ??
      differs("result", "resumed by", seen.get("result"), expected) ??
      differs("replies", "resumed by", seen.get("replies"), [
        first,
        "suspend",
        ...(ended ? [first, "result"] : []),
      ]) ??
      differs(
        "arrivals",
        "resumed by",
        seen.get("arrivals"),
        Number(ended) + Number(note === "ok"),
      ) ??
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

interface Branch {
  readonly tool: Tool;
  /**
   * Some calls are equal, and some depend on the time and on random numbers. A string, a function
   * or `null` is no object with arguments, so that call goes nowhere.
   */
  readonly text: "a" | "b" | "random" | "string" | "function" | "null";
  /** How long the server takes. */
  readonly ms: number;
  /** Tries a call with more arguments than a call can have, after the first one. */
  readonly tooMuch: boolean;
  /** A last call, which sends what the program has seen until then. */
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
  /** A pending approval can keep a call open for a second before it suspends. */
  readonly waitMs: 0 | 1000;
}

const plan: fc.Arbitrary<Plan> = fc.record({
  branches: fc.array(
    fc.record({
      tool,
      text: fc.constantFrom<Branch["text"]>(
        "a",
        "a",
        "b",
        "b",
        "random",
        "string",
        "function",
        "null",
      ),
      ms: fc.constantFrom(0, 10, 20),
      tooMuch: fc.constantFrom(false, false, false, false, true),
      next: fc.option(tool, { nil: null }),
    }),
    { minLength: 1, maxLength: 4 },
  ),
  answers: fc.constantFrom("all" as const, "one" as const),
  refuse: fc.array(fc.constantFrom(false, false, true), {
    minLength: 0,
    maxLength: 3,
  }),
  newTool: fc.boolean(),
  waitMs: fc.constantFrom<0 | 1000>(0, 0, 1000),
});

const codeOf = ({ branches }: Plan, run: string) => `
  const seen = [];
  const tools_ = Object.keys(tools.notebook).length;
  const call = async (tool, text, ms) => {
    const wrong = { string: "text", function: () => "text", null: null };
    try {
      seen.push(await tools.notebook[tool](text in wrong ? wrong[text] : { run: ${JSON.stringify(run)}, text, ms }));
    } catch (error) {
      seen.push(error.message);
    }
  };
  await Promise.all(${JSON.stringify(branches)}.map(async ({ tool, text, ms, tooMuch, next }) => {
    await call(tool, text === "random" ? "random " + Math.random() + " " + Date.now() : text, ms);
    if (tooMuch) await call(tool, "x".repeat(2_000_000), ms);
    if (next) await call(next, "after " + tools_ + JSON.stringify(seen), ms);
  }));
  console.log("done");
  return seen;`;

const isWrong = ({ text }: Branch) => ["string", "function", "null"].includes(text);

/** The calls that need a server. */
const callsOf = (branches: ReadonlyArray<Branch>) =>
  branches.flatMap((branch) => [
    ...(isWrong(branch) ? [] : [branch.tool]),
    ...(branch.next ? [branch.next] : []),
  ]);

const note: Branch = {
  tool: "note",
  text: "a",
  ms: 0,
  tooMuch: false,
  next: null,
};
const calm = { waitMs: 0, answers: "all", refuse: [], newTool: false } as const;

interface Expected {
  readonly calls: number;
  readonly sentOrRefused: ReadonlyArray<string>;
  readonly requests: number;
  readonly refused: number;
  readonly wrong: number;
  readonly tooMuch: number;
}

const DENIED = "This call was denied: Not now";
const WRONG = "A tool takes one object with named arguments";
const isTooMuch = (answer: unknown) => String(answer).startsWith("The arguments have ");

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
    fixed: [
      {
        name: "the run and the continuation both wait for an answer",
        history: {
          ...calm,
          waitMs: 1000,
          answers: "one",
          branches: [{ ...note, tool: "publish", next: "publish" }],
        },
        enters: ["resumed twice", "waits for approval"],
      },
    ],
    states: [
      "waits for approval",
      "no approval",
      "resumed",
      "resumed twice",
      "refused",
      "equal calls",
      "equal calls with opposite decisions",
      "answers in another order than the calls",
      "new tool while it waits",
      "random",
      "wrong arguments",
      "too many arguments",
    ],
    // The gap check judges the schemas of the module with the first history only.
    constructed: [
      {
        name: "a refusal after waiting on both runs",
        enters: ["waits for approval", "refused", "resumed twice"],
        build: () => ({
          ...calm,
          waitMs: 1000,
          answers: "one",
          refuse: [false, true],
          branches: [{ ...note, tool: "publish", next: "publish" }],
        }),
      },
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
            { ...note, tool: "publish", text: "null", next: "note" },
          ],
        }),
      },
      {
        name: "equal publishes with opposite decisions and separate continuations",
        enters: ["resumed twice", "equal calls with opposite decisions"],
        build: () => ({
          ...calm,
          answers: "one",
          refuse: [true, false],
          branches: [
            { ...note, tool: "publish", next: "note" },
            { ...note, tool: "publish", next: "note" },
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
        name: "a call with too many arguments fails while another one runs",
        enters: ["too many arguments"],
        build: () => ({
          ...calm,
          branches: [
            { ...note, ms: 20 },
            { ...note, text: "b", tooMuch: true, next: "publish" },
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
  reached: ({ branches, answers, refuse, newTool, waitMs }) => {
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
      ["waits for approval", publishes > 0 && waitMs === 1000],
      ["no approval", publishes === 0],
      ["resumed", rounds > 0],
      ["resumed twice", rounds > 1],
      ["refused", refuse.slice(0, publishes).includes(true)],
      ["equal calls", equal.length > 0],
      [
        "equal calls with opposite decisions",
        branches.length === 2 &&
          equal.some((branch) => branch.tool === "publish") &&
          Boolean(refuse[0]) !== Boolean(refuse[1]) &&
          branches.every((branch) => branch.next !== "publish"),
      ],
      [
        "answers in another order than the calls",
        branches.some(
          (each, index) =>
            !isWrong(each) &&
            branches.slice(index).some((later) => !isWrong(later) && later.ms < each.ms),
        ),
      ],
      ["new tool while it waits", newTool && rounds > 0],
      ["random", branches.some(({ text }) => text === "random")],
      ["wrong arguments", branches.some(isWrong)],
      ["too many arguments", branches.some(({ tooMuch }) => tooMuch)],
    ];
    return states.flatMap(([state, entered]) => (entered ? [state] : []));
  },
  model: ({ branches, refuse }) => {
    const calls = callsOf(branches);
    const publishes = calls.filter((each) => each === "publish").length;
    return {
      calls: calls.length,
      sentOrRefused: branches
        .flatMap((branch) => [
          ...(isWrong(branch) ? [] : [`${branch.tool} ${branch.ms} ${branch.text}`]),
          ...(branch.next ? [`${branch.next} ${branch.ms} after`] : []),
        ])
        .toSorted(),
      requests: publishes,
      refused: refuse.slice(0, publishes).filter(Boolean).length,
      wrong: branches.filter(isWrong).length,
      tooMuch: branches.filter(({ tooMuch }) => tooMuch).length,
    };
  },
  driver: (history, observe) =>
    attemptAsync(observe, async () => {
      const all = await getPrograms();
      const { run, createAgent, organizationId, userId, notebook, Approvals, Executions, Grants } =
        all;
      const agent = await createAgent([
        { capability: "tools.notebook.note" },
        { capability: "tools.notebook.publish", approval: "required" },
      ]);
      /** What each run of the program got. The index says for which call, and the position when. */
      const runs: Array<
        Array<{
          readonly position: number;
          readonly index: number;
          readonly answer: string;
        }>
      > = [];
      const inputs: Array<Array<string>> = [];
      let expectedRefs: Array<string> = [];
      const recorded: CodeRuntime = {
        run: (one) => {
          const calls: Array<string> = [];
          inputs.push(calls);
          expectedRefs = [];
          const occurrences = new Map<string, number>();
          const got: (typeof runs)[number] = [];
          runs.push(got);
          return all.quickJs.run({
            ...one,
            callTool: async (call) => {
              // The program makes its calls in the same order each time.
              const index = calls.push(JSON.stringify(call));
              // The notebook has three named arguments. Write them in storage order.
              const args = JSON.stringify(call.arguments, ["ms", "run", "text"]);
              const digest = createHash("sha256").update(args).digest("base64url").slice(0, 16);
              const base = `${call.server}.${call.name}:${digest}`;
              const occurrence = occurrences.get(base) ?? 0;
              occurrences.set(base, occurrence + 1);
              expectedRefs.push(`${base}:${occurrence}`);
              const outcome = await one.callTool(call);
              if (outcome.type !== "suspend") {
                const answer = outcome.type === "error" ? outcome.message : outcome.json;
                got.push({ position: outcome.position ?? -1, index, answer });
              }
              return outcome;
            },
          });
        },
      };
      const actor = { type: "user", id: userId, name: "Ada" } as const;
      await run(
        Effect.gen(function* () {
          const executions = yield* Executions;
          const approvals = yield* Approvals;
          const grants = yield* Grants;
          const code = codeOf(history, agent.agentId);
          const refuse = [...history.refuse];
          const waitMs = history.waitMs;
          const waits: Array<number> = [];
          const runUntilAnswer = <E>(action: Effect.Effect<ExecutionResult, E>) =>
            waitMs === 0
              ? action
              : TestClock.testClockWith((clock) =>
                  Effect.gen(function* () {
                    const start = clock.stateUnsafe().timestamp;
                    const fiber = yield* Effect.forkChild(action);
                    while (fiber.pollUnsafe() === undefined) {
                      const { timestamp, sleeps } = clock.stateUnsafe();
                      if (
                        sleeps.some(
                          ([deadline]) => deadline <= timestamp + waitMs && deadline > timestamp,
                        )
                      ) {
                        yield* clock.adjust(waitMs);
                      } else {
                        yield* clock.withLive(Effect.sleep("2 millis"));
                      }
                    }
                    const answer = yield* Fiber.join(fiber);
                    if (answer.status === "awaiting_approval")
                      waits.push(clock.stateUnsafe().timestamp - start);
                    return answer;
                  }),
                );
          let result: ExecutionResult = yield* runUntilAnswer(
            executions.run({ agent, code, waitMs }),
          );
          let executionId = "";
          let named = true;
          const requests = new Set<string>();
          const describe = (name: string, text: string, ms: number) =>
            `${name} ${ms} ${text.split(" ", 1)[0]}`;
          const refused: Array<string> = [];
          for (let round = 0; result.status === "awaiting_approval" && round < 10; round += 1) {
            named &&= executionId === "" || executionId === result.executionId;
            executionId = result.executionId;
            // Requests of the same moment have no order, and the person needs one.
            const open = (yield* approvals.list({
              organizationId,
              pending: true,
            }))
              .filter(({ agentId }) => agentId === agent.agentId)
              .toSorted((one, two) =>
                JSON.stringify(one.arguments) < JSON.stringify(two.arguments) ? -1 : 1,
              );
            const asked = result.approvals.map(({ url, capability }) => {
              const id = String(url.split("/").at(-1));
              named &&=
                capability === "tools.notebook.publish" && url === `${all.baseUrl}/approvals/${id}`;
              return id;
            });
            for (const id of asked) requests.add(id);
            named &&=
              open.length > 0 &&
              JSON.stringify(asked.toSorted()) ===
                JSON.stringify(open.map(({ id }) => id).toSorted());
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
            for (const { id, arguments: args } of history.answers === "one"
              ? open.slice(0, 1)
              : open) {
              const decision = refuse.shift() ? "deny" : "approve";
              if (decision === "deny" && Predicate.isReadonlyObject(args)) {
                refused.push(describe("publish", String(args["text"]), Number(args["ms"])));
              }
              yield* approvals.decide({
                organizationId,
                approvalId: id,
                decision,
                reason: "Not now",
                userId,
                actor,
              });
            }
            result = yield* runUntilAnswer(executions.resume({ agent, executionId, waitMs }));
          }
          // Which call arrives first depends on the speed of the computer, so these are relations.
          const answers: ReadonlyArray<unknown> =
            result.status === "completed" && Array.isArray(result.result) ? result.result : [];
          const arrivals = notebook.arrivals.filter((each) => each.run === agent.agentId);
          const count = (text: string) => answers.filter((answer) => answer === text).length;
          observe("status", { ...result, result: null });
          observe("approvals", named);
          observe(
            "waits",
            waits.every((elapsed) => elapsed >= waitMs),
          );
          const audit = yield* all.Audit;
          const entries = yield* audit.list({
            organizationId,
            actorId: agent.agentId,
            action: "code.execute",
            limit: 2,
          });
          const digest = createHash("sha256").update(code).digest("base64url");
          observe(
            "program",
            entries.map(
              ({ target, detail }) =>
                (executionId === "" || target === executionId) &&
                Predicate.isReadonlyObject(detail) &&
                detail["characters"] === code.length &&
                detail["codeHash"] === digest,
            ),
          );
          observe("requests", requests.size);
          observe("arrivals", arrivals.length);
          observe(
            "sent or refused",
            [
              ...refused,
              ...arrivals.map(({ tool: name, text, ms }) => describe(name, text, ms)),
            ].toSorted(),
          );
          const lastInputs = inputs.at(-1) ?? [];
          observe(
            "replayed arguments",
            inputs.every((calls) => calls.every((value, index) => value === lastInputs[index])),
          );
          observe(
            "answers",
            answers
              .flatMap((answer) =>
                answer === DENIED || answer === WRONG || isTooMuch(answer) ? [] : [String(answer)],
              )
              .toSorted(),
          );
          observe("refusals", [count(DENIED), count(WRONG), answers.filter(isTooMuch).length]);
          // A call that sends what the program has seen: the start of what it returned.
          observe(
            "path",
            arrivals.flatMap(({ text }) => {
              const seen = /^after (.*)$/u.exec(text)?.[1];
              if (seen === undefined) return [];
              const starts = [...answers.keys(), answers.length].map(
                (length) => `2${JSON.stringify(answers.slice(0, length))}`,
              );
              return starts.includes(seen) ? [] : [text];
            }),
          );
          if (executionId !== "") {
            const refs = yield* Effect.promise(() =>
              all.query("select call_ref from al_execution_call where execution_id = $1", [
                executionId,
              ]),
            );
            const actual = refs.map((row) => String(row.call_ref)).toSorted();
            observe("numbered", JSON.stringify(actual) === JSON.stringify(expectedRefs.toSorted()));
            const again = yield* executions.resume({
              agent,
              executionId,
              waitMs: 0,
            });
            observe("again", JSON.stringify(again) === JSON.stringify(result));
          }
          const orders = runs.map((got) =>
            got
              .toSorted((one, two) => one.position - two.position)
              .map(({ index, answer }) => ({ index, answer })),
          );
          const last = orders.at(-1) ?? [];
          observe(
            "runs agree",
            orders.every(
              (order) => JSON.stringify(order) === JSON.stringify(last.slice(0, order.length)),
            ),
          );
          observe(
            "result has the order of the last run",
            JSON.stringify(
              answers.flatMap((answer) =>
                isTooMuch(answer)
                  ? []
                  : [String(answer).startsWith("#") ? JSON.stringify(answer) : answer],
              ),
            ) === JSON.stringify(last.map(({ answer }) => answer)),
          );
        }).pipe(Effect.provide(TestClock.layer())),
        recorded,
      );
    }),
  check: (_, observations, { calls, refused, wrong, tooMuch, requests, sentOrRefused }) => {
    const seen = byCheckpoint(observations);
    const arrived = calls - refused;
    return (
      differs("error", "once", seen.get("error"), undefined) ??
      differs("status", "answers", seen.get("status"), {
        status: "completed",
        result: null,
        logs: ["done"],
      }) ??
      differs("program", "once", seen.get("program"), [true]) ??
      differs("waits", "answers", seen.get("waits"), true) ??
      differs("arrivals", "once", seen.get("arrivals"), arrived) ??
      differs("sent or refused", "once", seen.get("sent or refused"), sentOrRefused) ??
      differs("replayed arguments", "same path", seen.get("replayed arguments"), true) ??
      differs(
        "answers",
        "once",
        seen.get("answers"),
        Array.from({ length: arrived }, (_each, index) => `#${index + 1}`),
      ) ??
      differs("refusals", "answers", seen.get("refusals"), [refused, wrong, tooMuch]) ??
      differs("path", "same path", seen.get("path"), []) ??
      differs("runs agree", "same path", seen.get("runs agree"), true) ??
      differs(
        "result has the order of the last run",
        "same path",
        seen.get("result has the order of the last run"),
        true,
      ) ??
      differs("approvals", "answers", seen.get("approvals"), true) ??
      differs("requests", "same path", seen.get("requests"), requests) ??
      differs("numbered", "once", seen.get("numbered"), requests > 0 ? true : undefined) ??
      differs("again", "answers", seen.get("again"), requests > 0 ? true : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: "approval returns before waiting",
      law: "answers",
      history: { constructed: "a refusal after waiting on both runs" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "waits" ? { ...entry, value: false } : entry)),
    },
    {
      name: "a resumed program changes its random argument",
      law: "same path",
      history: { constructed: "another tool appears while the program waits" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "replayed arguments" ? { ...entry, value: false } : entry,
        ),
    },
    {
      name: "a finished call goes out again",
      law: "once",
      history: { constructed: "the path depends on the order of the answers" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "arrivals" ? { ...entry, value: Number(entry.value) + 1 } : entry,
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

/** A program that returns with a call still in flight keeps its place until that call settles. */
type Schedule = ReadonlyArray<Move> | { readonly pending: number };
const movesOf = (schedule: Schedule): ReadonlyArray<Move> =>
  "pending" in schedule
    ? [
        start(0, 0, schedule.pending),
        start(0, 0, 1),
        { do: "end", programs: schedule.pending + 1 },
        start(0, 0, 1),
      ]
    : schedule;

oracleProperty<Schedule, ReadonlyArray<number>>({
  id: "executions/places",
  owns: ["src/services/executions.ts"],
  law: {
    statement:
      "For every order of programs that start and end, at most 8 programs of an agent, 16 of an organization and 32 in total run at the same time. Another one gets an error, and a program that ends makes room.",
    authority: 'docs/security.md, "Limits": programs at the same time on one server.',
    limits:
      "QuickJS runs the programs that leave calls open. The larger schedules use an adapter that only waits, because 32 threads take 640 MB.",
  },
  histories: {
    arbitrary: fc.oneof(
      { weight: 1, arbitrary: fc.record({ pending: fc.integer({ min: 1, max: 8 }) }) },
      {
        weight: 4,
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
      },
    ),
    runs: 20,
    fixedSeeds: [1],
    fixed: [
      {
        name: "eight programs return before their calls do",
        history: { pending: 8 },
        enters: ["agent is full", "room again", "a call still runs"],
      },
      {
        name: "a released slot followed by the organization and server limits",
        history: [
          start(0, 0, 9),
          { do: "end", programs: 1 },
          start(0, 0, 1),
          start(0, 1, 8),
          start(0, 2, 1),
          start(1, 0, 8),
          start(1, 1, 8),
          start(2, 0, 1),
        ],
        enters: ["agent is full", "organization is full", "server is full", "room again"],
      },
    ],
    states: [
      "a call still runs",
      "agent is full",
      "organization is full",
      "server is full",
      "room again",
    ],
    constructed: [
      {
        name: "one place remains while seven programs have calls open",
        enters: ["a call still runs"],
        build: () => ({ pending: 7 }),
      },
      {
        name: "the same agent reuses a released slot",
        enters: ["agent is full", "room again"],
        build: () => [start(0, 0, 8), start(0, 0, 1), { do: "end", programs: 1 }, start(0, 0, 1)],
      },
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
  reached: (schedule) => {
    const moves = movesOf(schedule);
    const places = placesOf(moves);
    let running: ReadonlyArray<Extract<Move, { do: "start" }>> = [];
    const states: Array<string> = [];
    const pending = "pending" in schedule;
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
    if (pending) states.push("a call still runs");
    return states;
  },
  model: (schedule) => placesOf(movesOf(schedule)),
  driver: (moves, observe) =>
    attemptAsync(observe, async () => {
      const { run, Executions, quickJs, createAgent, notebook } = await getPrograms();
      if ("pending" in moves) {
        const agent = await createAgent([{ capability: "tools.notebook.note" }]);
        const { calls, recorded } = trackCalls(quickJs);
        await run(
          Effect.gen(function* () {
            const executions = yield* Executions;
            const startProgram = (code: string) =>
              Effect.gen(function* () {
                const result = yield* Effect.result(executions.run({ agent, code, waitMs: 0 }));
                if (Result.isSuccess(result) && result.success.status === "completed") return 1;
                if (
                  Result.isSuccess(result) ||
                  !result.failure.message.includes("Too many programs run")
                ) {
                  observe("another answer", result);
                }
                return 0;
              });
            const first = agent.agentId + "_first";
            const last = agent.agentId + "_last";
            const before = yield* Effect.acquireUseRelease(
              Effect.sync(() => [notebook.holdDelayed(first), notebook.holdDelayed(last)] as const),
              ([releaseFirst]) =>
                Effect.gen(function* () {
                  let count = 0;
                  for (let index = 0; index < moves.pending; index += 1) {
                    const call = (id: string) =>
                      `void tools.notebook.note(${JSON.stringify({ run: id, text: String(index), ms: 1 })});`;
                    count += yield* startProgram(`${call(first)} ${call(last)} return 1`);
                  }
                  const accepted = yield* startProgram("return 1");
                  releaseFirst();
                  yield* Effect.promise(() =>
                    Promise.all(calls.filter((_, index) => index % 2 === 0)),
                  );
                  observe("after first replies", yield* startProgram("return 1"));
                  return [count, accepted];
                }),
              ([releaseFirst, releaseLast]) =>
                Effect.sync(() => {
                  releaseFirst();
                  releaseLast();
                }),
            );
            const replies = yield* Effect.promise(() => Promise.all(calls));
            observe("finished calls", replies.filter((reply) => reply.type === "result").length);
            observe("accepted", [...before, 0, yield* startProgram("return 1")]);
          }),
          recorded,
        );
        return;
      }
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
          yield* Effect.forEach(fibers, Fiber.join, { discard: true });
          return counts;
        }),
        waiting,
      );
      observe("accepted", accepted);
    }),
  check: (schedule, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs(
        "finished calls",
        "places",
        seen.get("finished calls"),
        "pending" in schedule ? 2 * schedule.pending : undefined,
      ) ??
      differs(
        "after first replies",
        "places",
        seen.get("after first replies"),
        "pending" in schedule ? expected[1] : undefined,
      ) ??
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

const TOO_SLOW = "failed: The program took longer than 5 minutes";

oracleProperty<Timed, ReadonlyArray<string>>({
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
    fixed: [
      {
        name: "the runtime fails after the deadline",
        history: { seconds: 301, runtime: "fails" },
        enters: ["too long"],
      },
    ],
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
    const ending =
      runtime === "works"
        ? "completed"
        : "Unavailable: Running the program failed. The server log has the cause.";
    // In the last moment, both are fine.
    return [...(seconds <= 300 ? [ending] : []), ...(seconds >= 300 ? [TOO_SLOW] : [])];
  },
  driver: ({ seconds, runtime }, observe) =>
    attemptAsync(observe, async () => {
      const { run, Executions } = await getPrograms();
      const runtimeError = new Error("No memory for a thread");
      let logged = false;
      const logger = Logger.make(({ cause }) => {
        for (const reason of cause.reasons) {
          if (
            Cause.isFailReason(reason) &&
            reason.error instanceof Error &&
            reason.error.cause === runtimeError
          )
            logged = true;
        }
      });
      const clock = { end: () => {}, started: false, stopped: false };
      const slow: CodeRuntime = {
        run: ({ signal, limits }) =>
          new Promise((resolve, reject) => {
            observe("compute limit", limits.timeoutMs);
            clock.started = true;
            clock.end = () =>
              runtime === "works"
                ? resolve({ type: "completed", value: null, logs: [] })
                : reject(runtimeError);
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
          while (!clock.started && fiber.pollUnsafe() === undefined) yield* settle;
          yield* settle;
          yield* TestClock.adjust(`${seconds} seconds`);
          clock.end();
          return yield* Effect.result(Fiber.join(fiber));
        }).pipe(Effect.provide([TestClock.layer(), Logger.layer([logger])])),
        slow,
      );
      const textOf = () => {
        if (Result.isFailure(result)) return `${result.failure._tag}: ${result.failure.message}`;
        const { success } = result;
        return success.status === "failed" ? `failed: ${success.error}` : success.status;
      };
      observe("result", textOf());
      if (Result.isSuccess(result))
        observe(
          "logs",
          result.success.status === "awaiting_approval" ? undefined : result.success.logs,
        );
      observe("stopped", clock.stopped);
      observe("logged", logged);
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    const result = String(seen.get("result"));
    return (
      differs("error", "time", seen.get("error"), undefined) ??
      differs("compute limit", "time", seen.get("compute limit"), 10_000) ??
      differs("result", "time", expected.includes(result) ? expected : [result], expected) ??
      differs(
        "logs",
        "time",
        seen.get("logs"),
        result === TOO_SLOW || result === "completed" ? [] : undefined,
      ) ??
      differs("logged", "time", seen.get("logged"), result.startsWith("Unavailable:")) ??
      differs("stopped", "time", seen.get("stopped"), result === TOO_SLOW) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the timeout loses its log list",
      law: "time",
      history: { constructed: "one second more" },
      corrupt: (trace) => trace.filter((entry) => entry.checkpoint !== "logs"),
    },
    {
      name: "the program goes on",
      law: "time",
      history: { constructed: "one second more" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "result"
            ? { ...entry, value: "completed" }
            : entry.checkpoint === "stopped"
              ? { ...entry, value: false }
              : entry,
        ),
    },
  ],
});
