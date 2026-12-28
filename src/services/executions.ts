import {
  Clock,
  Context,
  Deferred,
  Effect,
  Layer,
  Predicate,
  Random,
  Schema,
  Semaphore,
} from "effect";
import { SqlClient } from "effect/sql";

import type { CodeRuntime, ToolOutcome } from "../adapters/contracts.ts";
import { NotFound, Conflict, Unavailable } from "../api/errors.ts";
import { canonicalJson } from "../core/json.ts";
import { hash, Keyring } from "../core/keyring.ts";
import { firstOr, newId, orUnavailable } from "../db/helpers.ts";
import { agentActor, type AgentIdentity } from "./agents.ts";
import { Audit } from "./audit.ts";
import { Gateway } from "./gateway.ts";

/** Measured on the clock, so programs that share a slow core need more than they compute. */
const COMPUTE_MS = 10_000;
/** Each program has a thread of about 20 MB, also while it waits for a tool or an approval. */
const PROGRAMS = 32;
const PROGRAMS_PER_ORGANIZATION = 16;
const PROGRAMS_PER_AGENT = 8;
const WALL_CLOCK_MS = 5 * 60_000;
const LEASE_MS = WALL_CLOCK_MS + 30_000;
const MEMORY_BYTES = 64 * 1024 * 1024;
const OUTPUT_BYTES = 200_000;
const KEEP_HOURS = 24;

const failed = ({ message }: { readonly message: string }) =>
  Effect.succeed<ToolOutcome>({ type: "error", message });

export interface PendingApproval {
  readonly capability: string;
  readonly url: string;
}

export type ExecutionResult =
  | { readonly status: "completed"; readonly result: unknown; readonly logs: ReadonlyArray<string> }
  | { readonly status: "failed"; readonly error: string; readonly logs: ReadonlyArray<string> }
  | {
      readonly status: "awaiting_approval";
      readonly executionId: string;
      readonly approvals: ReadonlyArray<PendingApproval>;
    };

const StoredOutcome = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("result"), json: Schema.String }),
    Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  ]),
);

const StoredResult = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      status: Schema.Literal("completed"),
      result: Schema.Unknown,
      logs: Schema.Array(Schema.String),
    }),
    Schema.Struct({
      status: Schema.Literal("failed"),
      error: Schema.String,
      logs: Schema.Array(Schema.String),
    }),
  ]),
);

/** What a program can see besides its answers. It stays the same when the program starts again. */
const Seed = Schema.fromJsonString(
  Schema.Struct({
    now: Schema.Number,
    random: Schema.Number,
    tools: Schema.Array(Schema.Struct({ server: Schema.String, name: Schema.String })),
  }),
);

interface ExecutionRow {
  readonly id: string;
  readonly code: string;
  readonly seed: string;
  readonly status: "running" | "waiting" | "done";
  readonly outcome: string | null;
}

class RuntimeFailed extends Schema.TaggedError<RuntimeFailed>()("RuntimeFailed", {
  cause: Schema.Defect(),
}) {}

/**
 * Runs the programs of agents. The answer of every tool call is stored, so a program that waited
 * for an approval starts again from the top, gets the stored answers in the same order, and goes on
 * from there. No call goes out twice.
 */
export class Executions extends Context.Service<
  Executions,
  {
    readonly run: (input: {
      readonly agent: AgentIdentity;
      readonly code: string;
      /** How long a call waits for its approval before the program is put aside. */
      readonly waitMs: number;
    }) => Effect.Effect<ExecutionResult, Unavailable>;
    readonly resume: (input: {
      readonly agent: AgentIdentity;
      readonly executionId: string;
      readonly waitMs: number;
    }) => Effect.Effect<ExecutionResult, NotFound | Conflict | Unavailable>;
  }
>()("access-layer/Executions") {
  static readonly make = (runtime: CodeRuntime) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const keyring = yield* Keyring;
      const audit = yield* Audit;
      const gateway = yield* Gateway;

      interface Slot {
        readonly agent: AgentIdentity;
        /** The calls that run. A program that does not wait for them ends before they do. */
        readonly calls: Set<Promise<unknown>>;
      }
      const running = new Set<Slot>();
      /** Keeps one agent or organization from taking every thread and all of the memory. */
      const withSlot = <A, E, R>(
        agent: AgentIdentity,
        program: (slot: Slot) => Effect.Effect<A, E, R>,
      ) =>
        Effect.acquireUseRelease(
          Effect.suspend(() => {
            const others = [...running].filter(
              (slot) => slot.agent.organizationId === agent.organizationId,
            );
            const own = others.filter((slot) => slot.agent.agentId === agent.agentId);
            if (
              own.length >= PROGRAMS_PER_AGENT ||
              others.length >= PROGRAMS_PER_ORGANIZATION ||
              running.size >= PROGRAMS
            ) {
              const message = "Too many programs run at the moment. Try again in a few seconds.";
              return Effect.fail(new Unavailable({ message }));
            }
            const slot: Slot = { agent, calls: new Set() };
            running.add(slot);
            return Effect.succeed(slot);
          }),
          program,
          // The agent gets its answer now, and the slot is free when the calls gave up their memory.
          (slot) =>
            Effect.sync(() => {
              void Promise.allSettled(slot.calls).then(() => running.delete(slot));
            }),
        );

      const perform = Effect.fn("executions.perform")(function* (input: {
        readonly slot: Slot;
        readonly executionId: string;
        readonly code: string;
        readonly seed: typeof Seed.Type;
        readonly waitMs: number;
      }) {
        const { slot, executionId } = input;
        const { agent } = slot;
        const context = `execution/${executionId}`;
        // Without the answers, because all of them together can be larger than the memory.
        const rows = yield* sql<{ call_ref: string; position: number | null }>`
          select call_ref, position from al_execution_call where execution_id = ${executionId}
          order by position nulls last`.pipe(orUnavailable("Reading the execution"));
        // The server can stop before it saved an earlier answer, so the saved positions can have holes.
        const journal = new Map(
          rows.map((row, index) => [row.call_ref, row.position === null ? null : index]),
        );
        let positions = [...journal.values()].filter((position) => position !== null).length;
        /** Puts new answers after all saved ones, also when those have holes. */
        const offset = Math.max(-1, ...rows.map((row) => row.position ?? -1)) + 1 - positions;
        const occurrences = new Map<string, number>();
        /** Equal calls get their numbers in the order in which the program makes them. */
        const numbering = yield* Semaphore.make(1);
        /** Without its answers, the program would take another path. */
        const broken = yield* Deferred.make<never, Unavailable>();
        const pending: Array<PendingApproval> = [];

        const stored = Effect.fn("executions.stored")(function* (callRef: string) {
          const answers = yield* sql<{ outcome: string }>`select outcome from al_execution_call
            where execution_id = ${executionId} and call_ref = ${callRef}`;
          const { outcome } = yield* Effect.fromNullishOr(answers[0]);
          const value = yield* keyring.decrypt({ value: outcome, context });
          return yield* Schema.decodeEffect(StoredOutcome)(value);
        }, orUnavailable("Reading the execution"));

        const save = Effect.fn("executions.save")(function* (
          callRef: string,
          outcome: Exclude<ToolOutcome, { type: "suspend" }>,
        ) {
          const position = positions;
          positions += 1;
          const encrypted = yield* keyring.encrypt({ value: JSON.stringify(outcome), context });
          yield* sql`insert into al_execution_call (execution_id, call_ref, outcome, position)
            values (${executionId}, ${callRef}, ${encrypted}, ${position + offset})
            on conflict (execution_id, call_ref)
              do update set outcome = excluded.outcome, position = excluded.position`;
          return { ...outcome, position };
        }, orUnavailable("Saving the execution"));

        const callTool = Effect.fn("executions.call_tool")(function* (call: {
          readonly server: string;
          readonly name: string;
          readonly arguments: unknown;
        }) {
          const callRef = yield* Effect.gen(function* () {
            const digest = (yield* hash(canonicalJson(call.arguments))).slice(0, 16);
            const base = `${call.server}.${call.name}:${digest}`;
            const occurrence = occurrences.get(base) ?? 0;
            occurrences.set(base, occurrence + 1);
            return `${base}:${occurrence}`;
          }).pipe((number) => numbering.withPermit(number));

          const position = journal.get(callRef);
          if (typeof position === "number") return { ...(yield* stored(callRef)), position };
          if (position === null) {
            return yield* save(callRef, {
              type: "error",
              message: `An earlier run stopped during this call to ${call.server}.${call.name}, so nobody knows if it took effect. It was not repeated.`,
            });
          }
          if (!Predicate.isReadonlyObject(call.arguments)) {
            return yield* save(callRef, {
              type: "error",
              message: "A tool takes one object with named arguments",
            });
          }
          const outcome = yield* gateway
            .callTool({
              agent,
              server: call.server,
              tool: call.name,
              arguments: call.arguments,
              callRef: `${executionId}/${callRef}`,
              waitMs: input.waitMs,
              onStart: sql`insert into al_execution_call (execution_id, call_ref)
                values (${executionId}, ${callRef})`.pipe(
                Effect.asVoid,
                orUnavailable("Saving the execution"),
              ),
            })
            .pipe(
              Effect.map((value): ToolOutcome => ({
                type: "result",
                json: JSON.stringify(value ?? null),
              })),
              Effect.catchTags({
                ApprovalPending: (error) =>
                  Effect.sync((): ToolOutcome => {
                    pending.push({
                      capability: `tools.${call.server}.${call.name}`,
                      url: error.approvalUrl,
                    });
                    return { type: "suspend" };
                  }),
                Forbidden: failed,
                ToolFailed: failed,
                UpstreamError: failed,
                Unavailable: failed,
              }),
            );
          return outcome.type === "suspend" ? outcome : yield* save(callRef, outcome);
        });

        const services = yield* Effect.context();
        const runCall = Effect.runPromiseWith(services);
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            runtime.run({
              code: input.code,
              tools: input.seed.tools,
              callTool: (call) => {
                const outcome = runCall(
                  callTool(call).pipe(Effect.tapError((error) => Deferred.fail(broken, error))),
                  { signal },
                );
                slot.calls.add(outcome);
                return outcome.finally(() => slot.calls.delete(outcome));
              },
              seed: input.seed,
              limits: {
                timeoutMs: COMPUTE_MS,
                memoryBytes: MEMORY_BYTES,
                outputBytes: OUTPUT_BYTES,
              },
              signal,
            }),
          catch: (cause) => new RuntimeFailed({ cause }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: WALL_CLOCK_MS,
            orElse: () =>
              Effect.succeed({
                type: "failed" as const,
                error: "The program took longer than 5 minutes",
                logs: [],
              }),
          }),
          orUnavailable("Running the program"),
          Effect.raceFirst(Deferred.await(broken)),
        );

        if (result.type === "suspended") {
          yield* sql`update al_execution set status = 'waiting', running_until = null
            where id = ${executionId}`.pipe(orUnavailable("Saving the execution"));
          return { status: "awaiting_approval", executionId, approvals: pending } as const;
        }
        const final =
          result.type === "completed"
            ? { status: "completed" as const, result: result.value, logs: result.logs }
            : { status: "failed" as const, error: result.error, logs: result.logs };
        const encrypted = yield* keyring.encrypt({ value: JSON.stringify(final), context });
        yield* sql`update al_execution set status = 'done', running_until = null,
          outcome = ${encrypted} where id = ${executionId}`.pipe(
          orUnavailable("Saving the execution"),
        );
        return final;
      });

      return Executions.of({
        run: Effect.fn("executions.run")(({ agent, code, waitMs }) =>
          withSlot(
            agent,
            Effect.fnUntraced(function* (slot) {
              const now = yield* Clock.currentTimeMillis;
              const executionId = newId("exe");
              const seed = {
                now,
                random: yield* Random.nextIntBetween(0, 0x7fffffff),
                // Without the descriptions, which are large.
                tools: (yield* gateway.tools({ agent })).map(({ server, tool }) => ({
                  server: server.slug,
                  name: tool.name,
                })),
              };
              const encrypted = yield* keyring.encrypt({
                value: code,
                context: `execution/${executionId}`,
              });
              yield* sql`insert into al_execution
            (id, org_id, agent_id, code, seed, status, running_until, created_at, expires_at)
            values (${executionId}, ${agent.organizationId}, ${agent.agentId}, ${encrypted},
              ${JSON.stringify(seed)}, 'running', ${new Date(now + LEASE_MS)}, ${new Date(now)},
              ${new Date(now + KEEP_HOURS * 60 * 60_000)})`.pipe(
                orUnavailable("Saving the execution"),
              );
              yield* audit.record({
                organizationId: agent.organizationId,
                actor: agentActor(agent),
                action: "code.execute",
                target: executionId,
                detail: { codeHash: yield* hash(code), characters: code.length },
              });
              return yield* perform({ slot, executionId, code, seed, waitMs });
            }),
          ),
        ),
        resume: Effect.fn("executions.resume")(({ agent, executionId, waitMs }) =>
          withSlot(
            agent,
            Effect.fnUntraced(function* (slot) {
              const now = yield* Clock.currentTimeMillis;
              const context = `execution/${executionId}`;
              const rows = yield* sql<ExecutionRow>`select * from al_execution
            where id = ${executionId} and agent_id = ${agent.agentId}
              and expires_at > ${new Date(now)}`.pipe(orUnavailable("Reading the execution"));
              const row = yield* firstOr(
                rows,
                new NotFound({ message: "There is no such execution" }),
              );
              if (row.outcome !== null) {
                return yield* keyring
                  .decrypt({ value: row.outcome, context })
                  .pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(StoredResult)),
                    orUnavailable("Reading the execution"),
                  );
              }
              const claimed = yield* sql`update al_execution
            set status = 'running', running_until = ${new Date(now + LEASE_MS)}
            where id = ${executionId} and (status = 'waiting'
              or (status = 'running' and running_until < ${new Date(now)})) returning id`.pipe(
                orUnavailable("Resuming the execution"),
              );
              yield* firstOr(claimed, new Conflict({ message: "This execution is still running" }));
              const code = yield* keyring
                .decrypt({ value: row.code, context })
                .pipe(orUnavailable("Reading the execution"));
              const seed = yield* Schema.decodeEffect(Seed)(row.seed).pipe(
                orUnavailable("Reading the execution"),
              );
              return yield* perform({ slot, executionId, code, seed, waitMs });
            }),
          ),
        ),
      });
    });

  static readonly layer = (runtime: CodeRuntime) => Layer.effect(this, this.make(runtime));
}
