import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  Latch,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { SqlClient } from "effect/sql";

import type { AuditSink } from "../adapters/contracts.ts";
import { newId } from "../db/helpers.ts";
import { type AuditRow, toEntry } from "./audit-rows.ts";

class SinkFailed extends Schema.TaggedError<SinkFailed>()("SinkFailed", {
  organizationId: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Another server sends to the sink, or took over from this one. */
class SinkBusy extends Schema.TaggedError<SinkBusy>()("SinkBusy", {}) {}

const BATCH = 100;
/** With this many timeouts, a batch has one entry. */
const MOST_TIMEOUTS = 8;
/** A sink that takes this many batches in a row gets larger ones, as it does after an outage. */
const WRITES_UNTIL_LARGER = 10;
/** Longer than a write can take, so that only a server that stopped loses its lease. */
const LEASE_MS = 3 * 60_000;
const ORGANIZATIONS_AT_ONCE = 4;

const retries = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]);

/** A sink with a shorter limit of its own fails with the same error, as `AbortSignal.timeout` does. */
const isTooSlow = (failure: { readonly cause?: unknown }) =>
  Predicate.hasProperty(failure.cause, "name") && failure.cause.name === "TimeoutError";

interface Lease {
  readonly id: string;
  /** The last entry that the sink has. */
  readonly position: number;
  /** It halves the batch each time, and the write that comes now counts as one until its end. */
  timeouts: number;
}

/** What the database keeps as `timeouts`, or null for what it has. */
const timeoutsAfter = (exit: Exit.Exit<void, { readonly cause?: unknown }>, { timeouts }: Lease) =>
  Exit.match(exit, {
    onSuccess: () => 0,
    onFailure: (cause) =>
      Option.match(Cause.findErrorOption(cause), {
        // The host ended the request, so nobody knows how long the write would have taken.
        onNone: () => null,
        onSome: (failure) => (isTooSlow(failure) ? timeouts : timeouts - 1),
      }),
  });

/**
 * Copies the audit log to the sinks. It reads the entries from the database and stores how far each
 * sink is, so a sink that was down and a server that stopped lose nothing. The entries of one
 * organization commit in the order of their numbers, and a position is only for one organization, so
 * no entry can appear behind it.
 */
export class AuditDelivery extends Context.Service<
  AuditDelivery,
  {
    /** Call it after entries were committed. It does not wait for the sinks. */
    readonly wake: Effect.Effect<void>;
    /** Sends what the sinks do not have yet and waits for it. */
    readonly deliver: Effect.Effect<void>;
  }
>()("access-layer/AuditDelivery") {
  static readonly make = (options: { readonly sinks: ReadonlyArray<AuditSink> }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const leaseEnd = Effect.map(Clock.currentTimeMillis, (now) => new Date(now + LEASE_MS));

      /**
       * Makes this the only server that sends these entries. The write counts as too slow until its
       * end, because a host can stop the server before that.
       */
      const lease = Effect.fn("audit_delivery.lease")(function* (sink: string, org: string) {
        const id = newId("lease");
        const { seq, timeouts } = yield* sql<{ seq: number; timeouts: number }>`
          insert into al_audit_sink as s (sink, org_id, seq, lease, leased_until, timeouts)
          values (${sink}, ${org}, 0, ${id}, ${yield* leaseEnd}, 1)
          on conflict (sink, org_id) do update
            set lease = excluded.lease, leased_until = excluded.leased_until,
              timeouts = least(s.timeouts + 1, ${MOST_TIMEOUTS}::integer)
            where s.lease is null or s.leased_until < ${new Date(yield* Clock.currentTimeMillis)}
          returning seq, timeouts`.pipe(
          Effect.flatMap(([taken]) => (taken ? Effect.succeed(taken) : new SinkBusy())),
        );
        return { id, position: Number(seq), timeouts } satisfies Lease;
      });

      const release = Effect.fnUntraced(function* (
        sink: string,
        org: string,
        id: string,
        timeouts: number | null,
      ) {
        const now = new Date(yield* Clock.currentTimeMillis);
        yield* sql`update al_audit_sink
          set lease = null, leased_until = ${now}, timeouts = coalesce(${timeouts}::integer, timeouts)
          where sink = ${sink} and org_id = ${org} and lease = ${id}`;
      });

      /**
       * Sends the entries up to `newest`. Without this end, an organization that never stops writing
       * would keep the others from the sink.
       */
      const catchUp = (sink: AuditSink, org: string, newest: number) =>
        Effect.acquireUseRelease(
          lease(sink.name, org),
          Effect.fnUntraced(function* (held) {
            let { position } = held;
            for (let writes = 1; ; writes += 1) {
              const batch = Math.ceil(BATCH / 2 ** (held.timeouts - 1));
              const rows = yield* sql<AuditRow>`select * from al_audit
                where org_id = ${org} and seq > ${position} and seq <= ${newest}
                order by seq limit ${batch}`;
              const events = rows.map((row) => ({ organizationId: org, ...toEntry(row) }));
              const last = events.at(-1);
              if (!last) return;
              const rejection = yield* Effect.tryPromise({
                try: async (signal) => sink.write(events, { signal }),
                catch: (cause) => new SinkFailed({ organizationId: org, cause }),
              }).pipe(
                Effect.timeoutOrElse({
                  duration: "2 minutes",
                  orElse: () =>
                    new SinkFailed({
                      organizationId: org,
                      cause: new DOMException("It took over two minutes", "TimeoutError"),
                    }),
                }),
              );
              if (rejection) {
                yield* Effect.logError(
                  `The audit sink ${sink.name} refused ${rejection.rejected} of the entries ${position + 1} to ${last.seq} of ${org}: ${rejection.reason}`,
                );
              }
              position = last.seq;
              if (writes % WRITES_UNTIL_LARGER === 0)
                held.timeouts = Math.max(1, held.timeouts - 1);
              // When the host ends the next write, that one had only the rest of the time. It comes
              // first the next time, and counts then.
              yield* sql`update al_audit_sink
                set seq = ${position}, leased_until = ${yield* leaseEnd},
                  timeouts = ${held.timeouts - 1}
                where sink = ${sink.name} and org_id = ${org} and lease = ${held.id} returning seq`.pipe(
                // A host can stop a server for longer than its lease and then let it go on.
                Effect.filterOrFail(
                  (saved) => saved.length > 0,
                  () => new SinkBusy(),
                ),
              );
            }
          }),
          (held, exit) => release(sink.name, org, held.id, timeoutsAfter(exit, held)),
        );

      /** Whether the sink has everything that was in the log at the start. */
      const drain = Effect.fn("audit_delivery.drain")(
        function* (sink: AuditSink) {
          const behind = yield* sql<{ org_id: string; newest: number }>`
            select h.org_id, h.seq as newest from al_audit_head h
            left join al_audit_sink s on s.sink = ${sink.name} and s.org_id = h.org_id
            where h.seq > coalesce(s.seq, 0)
            -- A host that ends each request gets no further than the first ones that hang, so the one
            -- that waits longest comes first.
            order by coalesce(s.leased_until, (
              select at from al_audit a where a.org_id = h.org_id order by a.seq limit 1))`;
          const [, unfinished] = yield* Effect.partition(
            behind,
            ({ org_id, newest }) => catchUp(sink, org_id, newest),
            { concurrency: ORGANIZATIONS_AT_ONCE },
          );
          const failures = unfinished.filter((cause) => !Predicate.isTagged(cause, "SinkBusy"));
          if (failures.length > 0) {
            yield* Effect.logError(
              `The audit sink ${sink.name} did not take the entries of ${failures.length} organizations. The server tries it again.`,
              failures[0],
            );
          }
          return unfinished.length === 0;
        },
        Effect.catch((cause) =>
          Effect.as(Effect.logError("Reading the audit log for a sink failed", cause), false),
        ),
        // It would end the worker, and nothing would show that.
        Effect.catchDefect((defect) =>
          Effect.as(Effect.logError("Sending the audit log to a sink broke", defect), false),
        ),
      );

      const workers = yield* Effect.forEach(options.sinks, (sink) =>
        Effect.gen(function* () {
          const entries = yield* Latch.make();
          const turn = yield* Semaphore.make(1);
          const inTurn = turn.withPermits(1)(drain(sink));
          yield* entries.await.pipe(
            // More entries come with the first one, and one request can take them all.
            Effect.andThen(Effect.sleep("1 second")),
            Effect.andThen(entries.close),
            Effect.andThen(Effect.repeat(inTurn, { until: (isDone) => isDone, schedule: retries })),
            Effect.forever,
            Effect.forkScoped,
          );
          return { wake: entries.open, deliver: inTurn };
        }),
      );

      return AuditDelivery.of({
        wake: Effect.forEach(workers, ({ wake }) => wake, { discard: true }).pipe(
          Effect.withSpan("audit_delivery.wake"),
        ),
        deliver: Effect.forEach(workers, ({ deliver }) => deliver, {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.withSpan("audit_delivery.deliver")),
      });
    });

  static readonly layer = (options: { readonly sinks: ReadonlyArray<AuditSink> }) =>
    Layer.effect(this, this.make(options));
}
