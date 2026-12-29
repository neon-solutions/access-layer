/*
This oracle owns the decisions of a person about single calls. It owns `src/services/approvals.ts`.

```ts
approvals.check(call)                                // → { approved: false, approvalId: "apr_1" }
approvals.decide({ approvalId: "apr_1", decision: "approve" })
approvals.check(call)                                // → { approved: true }
approvals.check(call)                                // → { approved: false, approvalId: "apr_2" }
```

A person reads the arguments of a call and approves it. An approval that also lets another call
through, or the same call a second time, is worth nothing.

The laws:

- "one approval, one call": For every sequence of calls and answers, a call goes ahead exactly when
  a person approved this agent, tool, arguments and place in the program in the last hour, and each
  approval serves once. docs/security.md, "Approvals".
- "answers": A refusal holds for an hour, a request is open for an hour, and an answer counts once.
  Equal calls share one open request, whatever the order of their arguments is. The same section.
- "readable": The person sees the arguments as the agent sent them, and other organizations and
  agents see nothing. The same section.
- "log": Each request and answer writes one entry, and so does a call that is too long to read.
  docs/security.md, "Audit log".
- "at once": For every number of equal calls at the same time, one approval lets one of them
  through, and all others share at most one new request. The same section.
- "waiting": A call that waits gets the answer when it comes, and goes on without one when its time
  is over. The same section.

The model keeps the requests as a list, and asks for each call which of them are about it.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Clock, Effect, Exit, Fiber, Predicate } from "effect";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import { afterAll } from "vitest";

import type { Approval } from "../../src/api/schema.ts";
import type { CallToApprove } from "../../src/services/approvals.ts";
import { sharedServices } from "./shared.ts";
import { attemptAsync, byCheckpoint } from "./support.ts";

const services = sharedServices();
afterAll(services.close);

/** The first two are equal. The last two are at the limit for what a person can read. */
const ARGUMENTS = [
  { repo: "api", labels: { a: 1, b: 2 } },
  { labels: { b: 2, a: 1 }, repo: "api" },
  { repo: "web", labels: { a: 1, b: 2 } },
  { repo: "api", labels: { a: 2, b: 1 } },
  { labels: ["web", "api"] },
  { labels: ["api", "web"] },
  { text: "x".repeat(50_000 - '{"text":""}'.length) },
  { text: "x".repeat(50_001 - '{"text":""}'.length) },
] as const;
const TOO_LONG = ARGUMENTS.length - 1;

interface Call {
  readonly agent: 0 | 1;
  readonly tool: "x" | "y";
  readonly args: number;
  /** The place in the program. */
  readonly ref: "1" | "2";
}
type Command =
  | ({ readonly do: "call" } & Call)
  | {
      readonly do: "approve" | "deny";
      /** The request, counted from the newest one. */
      readonly back: number;
      readonly reason: string | null;
    }
  | { readonly do: "wait"; readonly minutes: number };

const anyCommand: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      do: fc.constant("call" as const),
      agent: fc.constantFrom<0 | 1>(0, 0, 0, 1),
      tool: fc.constantFrom<"x" | "y">("x", "x", "x", "y"),
      args: fc.constantFrom(0, 0, 1, 1, 2, 3, 4, 5, 6, 7),
      ref: fc.constantFrom<"1" | "2">("1", "1", "1", "2"),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constantFrom("approve" as const, "approve" as const, "deny" as const),
      back: fc.constantFrom(0, 0, 0, 1),
      reason: fc.constantFrom(null, "Not on a Friday"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      do: fc.constant("wait" as const),
      minutes: fc.constantFrom(1, 59, 60),
    }),
  },
);

const HOUR = 60;
interface Asked {
  readonly call: Call;
  readonly at: number;
  readonly answer: {
    readonly is: "approved" | "denied";
    readonly at: number;
    readonly reason: string | null;
  } | null;
  readonly used: boolean;
}
interface World {
  readonly now: number;
  readonly asked: ReadonlyArray<Asked>;
}
interface Shown {
  /** `go`, the number of the request that waits, or the words of a refusal. */
  readonly answer: string;
  readonly statuses: ReadonlyArray<string>;
  /** The numbers of the requests that a person can answer. */
  readonly open: ReadonlyArray<number>;
  /** Each request the way a person sees it. */
  readonly requests: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly logged: ReadonlyArray<string>;
}

const isRecent = (at: number, now: number) => now < at + HOUR;
const statusOf = ({ at, answer, used }: Asked, now: number) => {
  if (used) return "used";
  if (answer?.is === "denied") return "denied";
  if (!isRecent(answer?.at ?? at, now)) return "expired";
  return answer ? "approved" : "pending";
};
const isSame = (a: Call, b: Call) =>
  a.agent === b.agent &&
  a.tool === b.tool &&
  a.ref === b.ref &&
  // The first two have the same arguments in another order.
  Math.max(a.args, 1) === Math.max(b.args, 1);

const step = (world: World, command: Command): readonly [World, string] => {
  const { now, asked } = world;
  switch (command.do) {
    case "wait":
      return [{ now: now + command.minutes, asked }, "ok"];
    case "call": {
      if (command.args === TOO_LONG) return [world, "too long"];
      const about = (each: Asked) => isSame(each.call, command);
      const approved = asked.findIndex((each) => about(each) && statusOf(each, now) === "approved");
      const [spent] = asked.slice(approved, approved === -1 ? 0 : undefined);
      if (spent) return [{ now, asked: asked.with(approved, { ...spent, used: true }) }, "go"];
      const denied = asked.find(
        (each) => about(each) && each.answer?.is === "denied" && isRecent(each.answer.at, now),
      );
      if (denied) return [world, `denied: ${denied.answer?.reason ?? "without a reason"}`];
      const open = asked.findIndex((each) => about(each) && statusOf(each, now) === "pending");
      if (open !== -1) return [world, `waits for ${open}`];
      const { do: _, ...call } = command;
      return [
        { now, asked: [...asked, { call, at: now, answer: null, used: false }] },
        `waits for ${asked.length}`,
      ];
    }
    case "approve":
    case "deny": {
      const at = asked.length - 1 - command.back;
      const request = asked[at];
      if (!request || statusOf(request, now) !== "pending") return [world, "nothing to answer"];
      const answer = {
        is: command.do === "approve" ? ("approved" as const) : ("denied" as const),
        at: now,
        reason: command.reason,
      };
      return [{ now, asked: asked.with(at, { ...request, answer }) }, "ok"];
    }
  }
};

/** The entries of one step. A step that changes nothing has none. */
const logOf = (command: Command, { asked }: World, answer: string): ReadonlyArray<string> => {
  if (command.do === "wait") return [];
  if (command.do === "call") {
    const start = `agent ${command.agent}, agent`;
    const capability = `tools.a.${command.tool}`;
    if (answer === "too long") {
      return [`${start}, tool.call, ${capability}, denied, characters 50001`];
    }
    return answer === `waits for ${asked.length}`
      ? [`${start}, approval.request, ${capability}, pending, approvalId ${asked.length}`]
      : [];
  }
  const at = asked.length - 1 - command.back;
  const request = asked[at];
  if (!request || answer !== "ok") return [];
  return [
    [
      "the administrator, user",
      `approval.${command.do}`,
      `tools.a.${request.call.tool}`,
      "ok",
      "agent Claude",
      `agentId agent ${request.call.agent}`,
      `approvalId ${at}`,
      ...(command.reason === null ? [] : [`reason ${command.reason}`]),
    ].join(", "),
  ];
};

const START: World = { now: 0, asked: [] };
const worldsOf = (commands: ReadonlyArray<Command>) => {
  const worlds: Array<readonly [World, string]> = [];
  for (const each of commands) worlds.push(step(worlds.at(-1)?.[0] ?? START, each));
  return worlds;
};

const call: Command = { do: "call", agent: 0, tool: "x", args: 0, ref: "1" };
const approve: Command = { do: "approve", back: 0, reason: null };
const deny: Command = { do: "deny", back: 0, reason: "Not on a Friday" };
const wait = (minutes: number): Command => ({ do: "wait", minutes });

const inAgent = (
  identity: { readonly organizationId: string; readonly agents: ReadonlyArray<string> },
  { agent, tool, args, ref }: Call,
): CallToApprove => ({
  agent: {
    organizationId: identity.organizationId,
    organization: "Acme",
    agentId: identity.agents[agent] ?? "",
    name: "Claude",
  },
  grantId: "grt_1",
  capability: `tools.a.${tool}`,
  arguments: ARGUMENTS[args] ?? {},
  callRef: ref,
});

oracleProperty<ReadonlyArray<Command>, ReadonlyArray<Shown>>({
  id: "approvals/one-approval-one-call",
  owns: ["src/services/approvals.ts"],
  law: {
    statement:
      "For every sequence, a call goes ahead exactly when a person approved this agent, tool, arguments and place in the program in the last hour, and each approval serves once. A request is open for an hour, a refusal holds for an hour, and equal calls share one open request.",
    authority: 'docs/security.md, "Approvals".',
    limits: "At most 100 requests of an organization are listed.",
  },
  histories: {
    arbitrary: fc.array(anyCommand, { minLength: 1, maxLength: 10 }),
    runs: 40,
    fixedSeeds: [1],
    states: [
      "used",
      "asks again after its approval",
      "denied",
      "asks again after a refusal",
      "request expired",
      "approval expired",
      "shared request",
      "too long",
      "answered twice",
      "decision outlives request",
      "other place",
      "other tool",
      "other agent",
      "other arguments",
      "reordered arguments after approval",
    ],
    constructed: [
      {
        name: "the same call a second time",
        enters: ["used", "asks again after its approval"],
        build: () => [call, approve, call, call],
      },
      {
        name: "a refused call tries again until the hour is over",
        enters: ["denied", "asks again after a refusal"],
        build: () => [call, deny, wait(59), call, wait(1), call],
      },
      {
        name: "nobody answers for an hour",
        enters: ["request expired"],
        build: () => [call, wait(60), approve, call],
      },
      {
        name: "the call comes an hour after the approval",
        enters: ["approval expired"],
        build: () => [call, approve, wait(60), call],
      },
      {
        name: "the arguments are in another order",
        enters: ["shared request"],
        build: () => [call, { ...call, args: 1 }],
      },
      {
        name: "approval outlives the request and survives reordering",
        enters: ["decision outlives request", "reordered arguments after approval"],
        build: () => [call, wait(59), approve, wait(59), { ...call, args: 1 }, call],
      },
      {
        name: "a late refusal holds until an hour after the decision",
        enters: ["decision outlives request", "denied", "asks again after a refusal"],
        build: () => [call, wait(59), deny, wait(59), call, wait(1), call],
      },
      {
        name: "one approval beside four similar calls",
        enters: ["other place", "other tool", "other agent", "other arguments", "used"],
        build: () => [
          call,
          approve,
          { ...call, ref: "2" },
          { ...call, tool: "y" },
          { ...call, agent: 1 },
          { ...call, args: 3 },
          call,
        ],
      },
      {
        name: "array order changes the arguments",
        enters: ["other arguments", "used"],
        build: () => [{ ...call, args: 4 }, approve, { ...call, args: 5 }, { ...call, args: 4 }],
      },
      {
        name: "one character more than a person can read",
        enters: ["too long"],
        build: () => [
          { ...call, args: TOO_LONG - 1 },
          { ...call, args: TOO_LONG },
        ],
      },
      {
        name: "a second answer",
        enters: ["answered twice"],
        build: () => [call, approve, deny, call],
      },
    ],
  },
  reached: (commands) => {
    const worlds = worldsOf(commands);
    return commands.flatMap((each, index) => {
      const { asked, now } = worlds[index - 1]?.[0] ?? START;
      const answer = worlds[index]?.[1] ?? "";
      if (each.do === "wait") return [];
      if (each.do !== "call") return answer === "nothing to answer" ? ["answered twice"] : [];
      const before = asked.filter((other) => isSame(other.call, each));
      const isNew = answer === `waits for ${asked.length}`;
      const besideApproval = (field: keyof Call) =>
        isNew &&
        asked.some(
          (other) =>
            statusOf(other, now) === "approved" &&
            isSame(other.call, { ...each, [field]: other.call[field] }),
        );
      return [
        ...(answer === "go" ? ["used"] : []),
        ...(before.some(
          (other) => other.answer && !isRecent(other.at, now) && isRecent(other.answer.at, now),
        ) &&
        (answer === "go" || answer.startsWith("denied"))
          ? ["decision outlives request"]
          : []),
        ...(besideApproval("ref") ? ["other place"] : []),
        ...(besideApproval("tool") ? ["other tool"] : []),
        ...(besideApproval("agent") ? ["other agent"] : []),
        ...(besideApproval("args") ? ["other arguments"] : []),
        ...(answer === "go" &&
        before.some((other) => statusOf(other, now) === "approved" && other.call.args !== each.args)
          ? ["reordered arguments after approval"]
          : []),
        ...(isNew && before.some((other) => other.used) ? ["asks again after its approval"] : []),
        ...(answer.startsWith("denied") ? ["denied"] : []),
        ...(isNew && before.some((other) => other.answer?.is === "denied")
          ? ["asks again after a refusal"]
          : []),
        ...(isNew && before.some((other) => !other.answer && !isRecent(other.at, now))
          ? ["request expired"]
          : []),
        ...(isNew && before.some((other) => statusOf(other, now) === "expired" && other.answer)
          ? ["approval expired"]
          : []),
        ...(answer.startsWith("waits") && !isNew ? ["shared request"] : []),
        ...(answer === "too long" ? ["too long"] : []),
      ];
    });
  },
  model: (commands) => {
    const worlds = worldsOf(commands);
    return worlds.map(([{ now, asked }, answer], index) => {
      const statuses = asked.map((each) => statusOf(each, now));
      const each = commands[index];
      return {
        answer,
        statuses,
        open: statuses.flatMap((status, at) => (status === "pending" ? [at] : [])),
        requests: asked.map((request, at) => ({
          id: at,
          agent: request.call.agent,
          name: "Claude",
          capability: `tools.a.${request.call.tool}`,
          arguments: JSON.stringify(ARGUMENTS[request.call.args]),
          grantId: "grt_1",
          status: statuses[at],
          by: request.answer ? "the administrator" : null,
          reason: request.answer?.reason ?? null,
          asked: request.at,
          answered: request.answer?.at ?? null,
          until: (request.answer?.at ?? request.at) + HOUR,
        })),
        logged: each ? logOf(each, worlds[index - 1]?.[0] ?? START, answer) : [],
      };
    });
  },
  driver: (commands, observe) =>
    attemptAsync(observe, async () => {
      const { organizationId, userId, userName, run, query, createAgent, Approvals, Audit } =
        await services.get();
      const agents = [await createAgent(), await createAgent()];
      const actor = { type: "user", id: userId, name: userName } as const;
      const ids: Array<string> = [];
      const numberOf = (id: string) => {
        const at = ids.indexOf(id);
        return at === -1 ? ids.push(id) - 1 : at;
      };
      const refusal = ({ message }: { readonly message: string }) => {
        if (message.includes("characters")) return "too long";
        if (message === "This call was denied") return "denied: without a reason";
        return message.replace("This call was denied: ", "denied: ");
      };

      await run(
        Effect.gen(function* () {
          const approvals = yield* Approvals;
          const audit = yield* Audit;
          const start = yield* Clock.currentTimeMillis;
          const minute = (date: string | null) =>
            date === null ? null : (Date.parse(date) - start) / 60_000;
          const lastEntry = audit
            .list({ organizationId, limit: 1 })
            .pipe(Effect.map(([entry]) => entry?.seq ?? 0));

          const perform = Effect.fnUntraced(function* (each: Command) {
            switch (each.do) {
              case "wait":
                yield* TestClock.adjust(`${each.minutes} minutes`);
                return "ok";
              case "call": {
                const answer = yield* approvals.check(inAgent({ organizationId, agents }, each));
                return answer.approved ? "go" : `waits for ${numberOf(answer.approvalId)}`;
              }
              case "approve":
              case "deny": {
                const answered = yield* approvals.decide({
                  organizationId,
                  approvalId: ids[ids.length - 1 - each.back] ?? "none",
                  decision: each.do,
                  reason: each.reason ?? undefined,
                  userId,
                  actor,
                });
                return answered.id === ids[ids.length - 1 - each.back] ? "ok" : "another request";
              }
            }
          });
          const belongs = ({ agentId, id }: Approval) =>
            agents.includes(agentId) || ids.includes(id);
          const readable = (request: Approval & { readonly grantId?: string }) => ({
            id: ids.indexOf(request.id),
            agent: agents.indexOf(request.agentId),
            name: request.agentName,
            capability: request.capability,
            arguments: JSON.stringify(request.arguments),
            grantId: request.grantId,
            status: request.status,
            by: request.decidedBy === userName ? "the administrator" : request.decidedBy,
            reason: request.reason,
            asked: minute(request.createdAt),
            answered: minute(request.decidedAt),
            until: minute(request.expiresAt),
          });

          for (const [index, each] of commands.entries()) {
            const before = yield* lastEntry;
            const answer = yield* perform(each).pipe(
              Effect.catchTags({
                Forbidden: (error) => Effect.succeed(refusal(error)),
                NotFound: () => Effect.succeed("nothing to answer"),
              }),
            );
            const listed = yield* approvals.list({ organizationId, pending: false });
            const open = yield* approvals.list({ organizationId, pending: true });
            const requests = yield* Effect.forEach(ids, (approvalId) =>
              approvals.get({ organizationId, approvalId }),
            );
            const entries = yield* audit.list({ organizationId, limit: 5 });
            const names = new Map([
              [userId, "the administrator"],
              ...agents.map((id, at) => [id, `agent ${at}`] as const),
            ]);
            observe(`after ${index + 1}`, {
              answer,
              statuses: yield* Effect.forEach(requests, ({ id, agentId }) =>
                approvals.status({ approvalId: id, agentId }),
              ),
              open: open
                .filter(belongs)
                .map(({ id }) => ids.indexOf(id))
                .toSorted((a, b) => a - b),
              requests: requests.map(readable),
              logged: entries.flatMap((entry) =>
                entry.seq > before
                  ? [
                      [
                        names.get(entry.actorId ?? "") ?? entry.actorId,
                        entry.actorName === userName || entry.actorName === "Claude"
                          ? entry.actorType
                          : entry.actorName,
                        entry.action,
                        entry.target,
                        entry.outcome,
                        ...(Predicate.isReadonlyObject(entry.detail)
                          ? Object.entries(entry.detail)
                              .map(([name, value]) => {
                                const id = String(value);
                                return `${name} ${ids.includes(id) ? ids.indexOf(id) : (names.get(id) ?? id)}`;
                              })
                              .toSorted()
                          : []),
                      ].join(", "),
                    ]
                  : [],
              ),
            });
            // The list and the single request say the same, and the newest one comes first.
            const mine = listed.filter(belongs);
            const created = mine.map(({ createdAt }) => Date.parse(createdAt));
            observe(`list after ${index + 1}`, {
              same: mine.every((request) => {
                const single = requests.find(({ id }) => id === request.id);
                return JSON.stringify(single) === JSON.stringify(request);
              }),
              length: mine.length,
              newestFirst: created.every((at, place) => at <= (created[place - 1] ?? at)),
            });
          }
          const strangers = yield* Effect.forEach(ids, (approvalId) =>
            Effect.all([
              Effect.exit(approvals.get({ organizationId: "other", approvalId })),
              Effect.exit(approvals.status({ agentId: "other", approvalId })),
              Effect.exit(
                approvals.decide({
                  organizationId: "other",
                  approvalId,
                  decision: "approve",
                  reason: undefined,
                  userId,
                  actor,
                }),
              ),
            ]),
          );
          observe(
            "strangers",
            strangers.flat().filter((each) => Exit.isSuccess<unknown, unknown>(each)).length,
          );
        }),
      ).finally(() => {
        // A later history lists the newest 100 requests. Earlier histories must not fill that page.
        return query("delete from al_approval where agent_id = any($1::text[])", [agents]);
      });
    }),
  check: (commands, observations, expected) => {
    const law = "one approval, one call";
    const seen = byCheckpoint(observations);
    for (const [index, owed] of expected.entries()) {
      const name = `after ${index + 1}`;
      const difference =
        differs("error", law, seen.has(name) ? undefined : seen.get("error"), undefined) ??
        differs(`${name} of ${commands.length}`, law, seen.get(name), owed) ??
        differs(`list ${name}`, law, seen.get(`list ${name}`), {
          same: true,
          length: owed.requests.length,
          newestFirst: true,
        });
      if (difference) return difference;
    }
    return (
      differs("error", law, seen.get("error"), undefined) ??
      differs("strangers", law, seen.get("strangers"), 0) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a decision expires with its request",
      law: "one approval, one call",
      history: { constructed: "approval outlives the request and survives reordering" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "after 5" && typeof entry.value === "object"
            ? { ...entry, value: { ...entry.value, answer: "waits for 1" } }
            : entry,
        ),
    },
    {
      name: "one approval serves two calls",
      law: "one approval, one call",
      history: { constructed: "the same call a second time" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "after 4" && typeof entry.value === "object"
            ? { ...entry, value: { ...entry.value, answer: "go" } }
            : entry,
        ),
    },
  ],
});

interface AtOnce {
  readonly approved: boolean;
  readonly calls: number;
}

oracleProperty<AtOnce, { readonly go: number; readonly open: number }>({
  id: "approvals/at-once",
  owns: ["src/services/approvals.ts"],
  law: {
    statement:
      "For every number of equal calls at the same time, one approval lets exactly one of them through, and the others share at most one new request.",
    authority: 'docs/security.md, "Approvals": "An approval serves one call".',
    limits: "At most five calls. PGlite runs their statements one after the other.",
  },
  histories: {
    arbitrary: fc.record({ approved: fc.boolean(), calls: fc.integer({ min: 2, max: 5 }) }),
    runs: 8,
    fixedSeeds: [1],
    states: ["with an approval", "without an approval"],
    constructed: [
      {
        name: "three calls and one approval",
        enters: ["with an approval"],
        build: () => ({ approved: true, calls: 3 }),
      },
      {
        name: "three calls that nobody approved",
        enters: ["without an approval"],
        build: () => ({ approved: false, calls: 3 }),
      },
    ],
  },
  reached: ({ approved }) => [approved ? "with an approval" : "without an approval"],
  model: ({ approved }) => ({ go: approved ? 1 : 0, open: 1 }),
  driver: ({ approved, calls }, observe) =>
    attemptAsync(observe, async () => {
      const { organizationId, userId, run, createAgent, Approvals } = await services.get();
      const agents = [await createAgent()];
      const asked = inAgent({ organizationId, agents }, { agent: 0, tool: "x", args: 0, ref: "1" });
      const answers = await run(
        Effect.gen(function* () {
          const approvals = yield* Approvals;
          if (approved) {
            const first = yield* approvals.check(asked);
            if (!first.approved) {
              yield* approvals.decide({
                organizationId,
                approvalId: first.approvalId,
                decision: "approve",
                reason: undefined,
                userId,
                actor: { type: "user", id: userId, name: "Ada" },
              });
            }
          }
          return yield* Effect.forEach(
            Array.from({ length: calls }),
            () => Effect.exit(approvals.check(asked)),
            { concurrency: "unbounded" },
          );
        }),
      );
      const checks = answers.flatMap((answer) => (Exit.isSuccess(answer) ? [answer.value] : []));
      observe("go", checks.filter((each) => each.approved).length);
      observe(
        "open",
        new Set(checks.flatMap((each) => (each.approved ? [] : [each.approvalId]))).size,
      );
      observe("refusals", answers.filter((answer) => Exit.isFailure(answer)).length);
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "at once", seen.get("error"), undefined) ??
      differs("go", "at once", seen.get("go"), expected.go) ??
      differs("open", "at once", seen.get("open"), expected.open) ??
      differs("refusals", "at once", seen.get("refusals"), 0) ??
      pass
    );
  },
  calibrations: [
    {
      name: "two calls with one approval",
      law: "at once",
      history: { constructed: "three calls and one approval" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "go" ? { ...entry, value: 2 } : entry)),
    },
  ],
});

const MOVES = ["approve", "deny", "call"] as const;
type Move = (typeof MOVES)[number];

oracleProperty<{ readonly moves: readonly [Move, Move] }, ReadonlyArray<string>>({
  id: "approvals/answer-and-call",
  owns: ["src/services/approvals.ts"],
  law: {
    statement:
      "An answer and the same call at the same time end like one after the other. While a refusal holds, no request for the same call is open.",
    authority: 'docs/security.md, "Approvals": a refusal holds for one hour.',
    limits: "Two at the same time. PGlite has one connection, so they overlap only on Postgres.",
  },
  histories: {
    arbitrary: fc.record({
      moves: fc.tuple(fc.constantFrom(...MOVES), fc.constantFrom(...MOVES)),
    }),
    runs: 9,
    fixedSeeds: [1],
    states: ["call during an answer", "answer during a call", "two answers"],
    constructed: [
      {
        name: "the call comes again while a person refuses it",
        enters: ["call during an answer"],
        build: () => ({ moves: ["deny", "call"] }),
      },
      {
        name: "the call comes again while a person approves it",
        enters: ["call during an answer"],
        build: () => ({ moves: ["approve", "call"] }),
      },
      {
        name: "a person refuses while the call comes again",
        enters: ["answer during a call"],
        build: () => ({ moves: ["call", "deny"] }),
      },
      {
        name: "one person approves and another one refuses",
        enters: ["two answers"],
        build: () => ({ moves: ["approve", "deny"] }),
      },
    ],
  },
  reached: ({ moves: [first, second] }) => {
    if (first !== "call" && second !== "call") return ["two answers"];
    if (first === second) return [];
    return [first === "call" ? "answer during a call" : "call during an answer"];
  },
  // A request is open at the start. The last item is the same call once more, when all is saved.
  model: ({ moves }) => {
    let status = "waits";
    return [...moves, "call" as const].map((move) => {
      if (move !== "call") {
        if (status !== "waits") return "NotFound";
        status = move === "approve" ? "approved" : "Forbidden";
        return "saved";
      }
      if (status !== "approved") return status;
      // The approval is used, so the next call asks again.
      status = "waits";
      return "goes";
    });
  },
  driver: ({ moves }, observe) =>
    attemptAsync(observe, async () => {
      const { organizationId, userId, run, overlap, query, createAgent, Approvals } =
        await services.get();
      const agent = await createAgent();
      const asked = inAgent(
        { organizationId, agents: [agent] },
        { agent: 0, tool: "x", args: 0, ref: "1" },
      );
      const check = Effect.gen(function* () {
        const approvals = yield* Approvals;
        return yield* approvals.check(asked);
      });
      const first = await run(check);
      const approvalId = first.approved ? "" : first.approvalId;
      const make = (move: Move) =>
        Effect.gen(function* () {
          if (move === "call") return (yield* check).approved ? "goes" : "waits";
          const approvals = yield* Approvals;
          yield* approvals.decide({
            organizationId,
            approvalId,
            decision: move,
            reason: undefined,
            userId,
            actor: { type: "user", id: userId, name: "Ada" },
          });
          return "saved";
        }).pipe(
          Effect.catchTags({
            NotFound: () => Effect.succeed("NotFound"),
            Forbidden: () => Effect.succeed("Forbidden"),
          }),
        );
      const answers = await overlap(
        organizationId,
        moves.map((move) => () => run(make(move))),
      );
      const [held] = await query(
        `select count(*) filter (where status = 'denied')::int as denied,
           count(*) filter (where status = 'pending')::int as open
         from al_approval where agent_id = $1`,
        [agent],
      );
      observe("open next to a refusal", held.denied > 0 && held.open > 0);
      observe("answers", [...answers, await run(make("call"))]);
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "answer and call", seen.get("error"), undefined) ??
      differs(
        "open next to a refusal",
        "answer and call",
        seen.get("open next to a refusal"),
        false,
      ) ??
      differs("answers", "answer and call", seen.get("answers"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the refused call has a new request",
      law: "answer and call",
      history: { constructed: "the call comes again while a person refuses it" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "answers" ? { ...entry, value: ["saved", "waits", "waits"] } : entry,
        ),
    },
  ],
});

interface Waiting {
  /** The answer comes in the middle of this second. Null means never. */
  readonly answered: number | null;
  /** With the agent, its requests end too. */
  readonly decision: "approve" | "deny" | "remove the agent";
  readonly seconds: number;
}

oracleProperty<Waiting, { readonly status: string; readonly after: number }>({
  id: "approvals/waiting",
  owns: ["src/services/approvals.ts"],
  law: {
    statement:
      "For every answer, a call that waits gets it within a second. It goes on without one when its time is over.",
    authority: 'docs/security.md, "Approvals": how long a call waits.',
    limits: "At most six seconds.",
  },
  histories: {
    arbitrary: fc.record({
      answered: fc.constantFrom(null, 0, 1, 2, 3, 4),
      decision: fc.constantFrom("approve" as const, "deny" as const, "remove the agent" as const),
      seconds: fc.integer({ min: 0, max: 5 }),
    }),
    runs: 10,
    fixedSeeds: [1],
    states: ["answer in time", "no answer", "too late", "agent removed"],
    constructed: [
      {
        name: "the answer comes in the second second",
        enters: ["answer in time"],
        build: () => ({ answered: 1, decision: "approve", seconds: 4 }),
      },
      {
        name: "nobody answers",
        enters: ["no answer"],
        build: () => ({ answered: null, decision: "approve", seconds: 2 }),
      },
      {
        name: "somebody removes the agent",
        enters: ["agent removed"],
        build: () => ({ answered: 1, decision: "remove the agent", seconds: 4 }),
      },
      {
        name: "the answer comes after the call gave up",
        enters: ["too late"],
        build: () => ({ answered: 3, decision: "deny", seconds: 2 }),
      },
    ],
  },
  reached: ({ answered, decision, seconds }) => {
    if (answered === null) return ["no answer"];
    if (answered < seconds && decision === "remove the agent") return ["agent removed"];
    return [answered < seconds ? "answer in time" : "too late"];
  },
  model: ({ answered, decision, seconds }) =>
    answered !== null && answered < seconds
      ? {
          status: { approve: "approved", deny: "denied", "remove the agent": "expired" }[decision],
          after: answered + 1,
        }
      : { status: "pending", after: seconds },
  driver: ({ answered, decision, seconds }, observe) =>
    attemptAsync(observe, async () => {
      const { organizationId, userId, run, removeAgent, createAgent, Approvals } =
        await services.get();
      const agents = [await createAgent()];
      const asked = inAgent({ organizationId, agents }, { agent: 0, tool: "x", args: 0, ref: "1" });
      const result = await run(
        Effect.gen(function* () {
          const approvals = yield* Approvals;
          const first = yield* approvals.check(asked);
          const approvalId = first.approved ? "" : first.approvalId;
          let after = 0;
          let ended: number | undefined;
          const fiber = yield* Effect.forkChild(
            approvals.wait({ approvalId, milliseconds: seconds * 1000 }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  ended = after;
                }),
              ),
            ),
          );
          // The call reads the database in real time. The clock may go on when it sleeps again.
          const untilItSleeps = Effect.gen(function* () {
            const sleeps = TestClock.testClockWith((clock) =>
              Effect.sync(() => clock.stateUnsafe().sleeps.length > 0),
            );
            while (fiber.pollUnsafe() === undefined && !(yield* sleeps)) {
              yield* TestClock.withLive(Effect.sleep("1 millis"));
            }
          });
          yield* untilItSleeps;
          while (after < 7 && fiber.pollUnsafe() === undefined) {
            yield* TestClock.adjust("500 millis");
            if (after === answered && decision === "remove the agent") {
              yield* Effect.promise(() => removeAgent(asked.agent.agentId));
            } else if (after === answered && decision !== "remove the agent") {
              yield* approvals.decide({
                organizationId,
                approvalId,
                decision,
                reason: undefined,
                userId,
                actor: { type: "user", id: userId, name: "Ada" },
              });
            }
            after += 1;
            yield* TestClock.adjust("500 millis");
            yield* untilItSleeps;
          }
          return { status: yield* Fiber.join(fiber), after: ended };
        }),
      );
      observe("result", result);
    }),
  check: (_, observations, expected) =>
    differs("error", "waiting", byCheckpoint(observations).get("error"), undefined) ??
    differs("result", "waiting", byCheckpoint(observations).get("result"), expected) ??
    pass,
  calibrations: [
    {
      name: "it goes on without the answer",
      law: "waiting",
      history: { constructed: "the answer comes in the second second" },
      corrupt: () => [{ checkpoint: "result", value: { status: "pending", after: 2 } }],
    },
  ],
});
