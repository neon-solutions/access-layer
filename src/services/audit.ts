import { Clock, Context, Effect, Layer, Schema, Semaphore } from "effect";
import { SqlClient } from "effect/sql";

import type { AuditEntry } from "../api/schema.ts";
import type { AuditEvent, AuditSink } from "../adapters/contracts.ts";
import { canonicalJson, mapStrings, storable, truncate } from "../core/json.ts";
import { hash } from "../core/keyring.ts";
import { jsonb, onlyRow, orUnavailable } from "../db/helpers.ts";
import { Unavailable } from "../api/errors.ts";

class SinkFailed extends Schema.TaggedError<SinkFailed>()("SinkFailed", {
  cause: Schema.Defect(),
}) {}

export interface Actor {
  readonly type: "user" | "agent" | "system";
  readonly id: string | null;
  readonly name: string;
}

export const systemActor: Actor = { type: "system", id: null, name: "access-layer" };

/** Somebody with access to the server and its database. */
export const operatorActor: Actor = { type: "system", id: null, name: "Operator" };

export interface AuditInput {
  readonly organizationId: string;
  readonly actor: Actor;
  /** Such as `secret.read` or `tool.call`. */
  readonly action: string;
  readonly target: string;
  readonly outcome?: AuditEvent["outcome"];
  /** Never put a secret value here. */
  readonly detail?: Readonly<Record<string, unknown>>;
}

interface AuditRow {
  readonly org_id: string;
  readonly seq: number;
  readonly at: Date;
  readonly actor_type: AuditEvent["actorType"];
  readonly actor_id: string | null;
  readonly actor_name: string;
  readonly action: string;
  readonly target: string;
  readonly outcome: AuditEvent["outcome"];
  readonly detail: Record<string, unknown>;
  readonly hash: string;
}

const toEntry = (row: AuditRow) => ({
  seq: Number(row.seq),
  at: row.at.toISOString(),
  actorType: row.actor_type,
  actorId: row.actor_id,
  actorName: row.actor_name,
  action: row.action,
  target: row.target,
  outcome: row.outcome,
  detail: row.detail,
  hash: row.hash,
});

/** Each hash covers the entry and the hash before it, so a changed or removed row shows. */
const chainHash = (previous: string, event: Omit<AuditEvent, "hash">) =>
  hash(`${previous}\n${canonicalJson(event)}`);

export interface AuditFilter {
  readonly organizationId: string;
  readonly before?: number | undefined;
  readonly limit: number;
  readonly action?: string | undefined;
  readonly actorId?: string | undefined;
  readonly outcome?: string | undefined;
}

export interface AuditVerification {
  readonly valid: boolean;
  /** How many entries fit together, from the first one on. */
  readonly entries: number;
  /** The first entry that is missing, changed or additional. */
  readonly brokenAt: number | null;
}

const brokenAt = (seq: number): AuditVerification => ({
  valid: false,
  entries: Math.max(0, seq - 1),
  brokenAt: seq,
});

const VERIFY_PAGE = 1000;
/** Entries of one organization wait for each other. Waiting ones must not take every connection. */
const CONCURRENT_WRITES = 3;

/** People read many entries at once, and other servers and agents choose some of these texts. */
const MAX_TEXT = 5000;

const entryText = (text: string) => storable(truncate(text, MAX_TEXT));

/** The entries of an open transaction. The sinks get them after the commit. */
const Uncommitted = Context.Reference<Array<AuditEvent> | undefined>(
  "access-layer/Audit/Uncommitted",
  { defaultValue: () => undefined },
);

/** Keeps the failure of a change apart from a failure of its transaction. */
class ChangeFailed<E> {
  readonly error: E;
  constructor(error: E) {
    this.error = error;
  }
}

/** The append-only log. A failed write fails the operation it describes. */
export class Audit extends Context.Service<
  Audit,
  {
    readonly record: (input: AuditInput) => Effect.Effect<void, Unavailable>;
    /** Commits a change and its entries together, or neither. Keep network calls out of it. */
    readonly together: <A, E, R>(
      change: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | Unavailable, R>;
    readonly list: (filter: AuditFilter) => Effect.Effect<ReadonlyArray<AuditEntry>, Unavailable>;
    readonly verify: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<AuditVerification, Unavailable>;
  }
>()("access-layer/Audit") {
  static readonly make = (options: { readonly sinks: ReadonlyArray<AuditSink> }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const turn = yield* Semaphore.make(CONCURRENT_WRITES);

      const append = Effect.fn("audit.append")(function* (input: AuditInput) {
        const org = input.organizationId;
        // The update without a change locks the row until the transaction ends.
        const head = yield* sql<{ seq: number; hash: string }>`insert into al_audit_head
          (org_id, seq, hash) values (${org}, 0, '')
          on conflict (org_id) do update set org_id = excluded.org_id returning seq, hash`.pipe(
          Effect.flatMap(onlyRow),
        );
        const at = new Date(yield* Clock.currentTimeMillis);
        // A round trip through JSON gives the exact value that the database returns later.
        const detail: Record<string, unknown> = JSON.parse(
          JSON.stringify(mapStrings(input.detail ?? {}, entryText)),
        );
        const event = {
          organizationId: org,
          seq: Number(head.seq) + 1,
          at: at.toISOString(),
          actorType: input.actor.type,
          actorId: input.actor.id,
          actorName: entryText(input.actor.name),
          action: input.action,
          target: entryText(input.target),
          outcome: input.outcome ?? "ok",
          detail,
        };
        const entryHash = yield* chainHash(head.hash, event);
        yield* sql`with entry as (insert into al_audit
          (org_id, seq, at, actor_type, actor_id, actor_name, action, target, outcome, detail, hash)
          values (${org}, ${event.seq}, ${at}, ${event.actorType}, ${event.actorId},
            ${event.actorName}, ${event.action}, ${event.target}, ${event.outcome},
            ${jsonb(sql, event.detail)}, ${entryHash}))
          update al_audit_head set seq = ${event.seq}, hash = ${entryHash} where org_id = ${org}`;
        return { ...event, hash: entryHash } satisfies AuditEvent;
      }, sql.withTransaction);

      /** The database has the entries already, so a sink that is down only logs an error. */
      const send = Effect.fn("audit.send")(function* (events: ReadonlyArray<AuditEvent>) {
        yield* Effect.forEach(
          options.sinks,
          (sink) =>
            Effect.forEach(
              events,
              (event) =>
                Effect.tryPromise({
                  try: () => sink.write(event),
                  catch: (cause) => new SinkFailed({ cause }),
                }).pipe(
                  Effect.timeout("5 seconds"),
                  Effect.tapCause((cause) =>
                    Effect.logError(`An audit sink did not take entry ${event.seq}`, cause),
                  ),
                  Effect.ignore,
                ),
              { discard: true },
            ),
          { concurrency: "unbounded", discard: true },
        );
      });

      return Audit.of({
        record: Effect.fn("audit.record")(function* (input) {
          const entry = append(input).pipe(orUnavailable("Writing the audit log"));
          const uncommitted = yield* Uncommitted;
          if (uncommitted) uncommitted.push(yield* entry);
          else
            yield* turn
              .withPermits(1)(entry)
              .pipe(Effect.flatMap((event) => send([event])));
          // A caller that goes away must not keep a committed entry from the sinks.
        }, Effect.uninterruptible),
        together: Effect.fn("audit.together")(<A, E, R>(change: Effect.Effect<A, E, R>) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const outer = yield* Uncommitted;
              const events: Array<AuditEvent> = [];
              const result = yield* restore(change).pipe(
                Effect.provideService(Uncommitted, events),
                Effect.mapError((error) => new ChangeFailed(error)),
                sql.withTransaction,
                Effect.catch((error): Effect.Effect<never, E | Unavailable> =>
                  error instanceof ChangeFailed
                    ? Effect.fail(error.error)
                    : Effect.fail(error).pipe(orUnavailable("Saving the change")),
                ),
              );
              // Inside of another change, that one decides if the entries stay.
              if (outer) outer.push(...events);
              else yield* send(events);
              return result;
            }),
          ),
        ),
        list: Effect.fn("audit.list")(function* (filter) {
          const rows = yield* sql<AuditRow>`select * from al_audit where ${sql.and([
            sql`org_id = ${filter.organizationId}`,
            ...(filter.before === undefined ? [] : [sql`seq < ${filter.before}`]),
            ...(filter.action === undefined ? [] : [sql`action = ${filter.action}`]),
            ...(filter.actorId === undefined ? [] : [sql`actor_id = ${filter.actorId}`]),
            ...(filter.outcome === undefined ? [] : [sql`outcome = ${filter.outcome}`]),
          ])} order by seq desc limit ${filter.limit}`;
          return rows.map((row) => {
            const entry = toEntry(row);
            return { ...entry, detail: JSON.parse(JSON.stringify(entry.detail)) };
          });
        }, orUnavailable("Reading the audit log")),
        verify: Effect.fn("audit.verify")(function* ({ organizationId }) {
          // One statement, because the server writes entries while this runs.
          const log = yield* sql<{ seq: number; hash: string; newest: number }>`
            select coalesce(max(h.seq), 0) as seq, coalesce(max(h.hash), '') as hash,
              (select coalesce(max(seq), 0) from al_audit where org_id = ${organizationId}) as newest
            from al_audit_head h where h.org_id = ${organizationId}`.pipe(Effect.flatMap(onlyRow));
          const last = Number(log.seq);
          const lastHash = log.hash;
          let read: number | undefined;
          let previous = "";
          let entries = 0;
          for (;;) {
            // Without a lower bound at first, because somebody can add an entry before the first one.
            const rows = yield* sql<AuditRow>`select * from al_audit where ${sql.and([
              sql`org_id = ${organizationId}`,
              sql`seq <= ${log.newest}`,
              ...(read === undefined ? [] : [sql`seq > ${read}`]),
            ])} order by seq limit ${VERIFY_PAGE}`;
            if (rows.length === 0) break;
            for (const row of rows) {
              const { hash: stored, ...entry } = toEntry(row);
              if (entry.seq < 1) return brokenAt(entry.seq);
              if (entries === last) return brokenAt(previous === lastHash ? last + 1 : last);
              const expected = yield* chainHash(previous, { organizationId, ...entry });
              if (entry.seq !== entries + 1 || stored !== expected) return brokenAt(entries + 1);
              previous = stored;
              read = entry.seq;
              entries += 1;
            }
          }
          if (entries < last) return brokenAt(entries + 1);
          return previous === lastHash ? { valid: true, entries, brokenAt: null } : brokenAt(last);
        }, orUnavailable("Checking the audit log")),
      });
    });

  static readonly layer = (options: { readonly sinks: ReadonlyArray<AuditSink> }) =>
    Layer.effect(this, this.make(options));
}
