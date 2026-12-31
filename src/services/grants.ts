import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { InvalidRequest, NotFound, type Unavailable } from "../api/errors.ts";
import {
  MAX_CAPABILITY,
  type AccessRequest,
  type ApprovalMode,
  type Constraints,
  type Grant,
  type NewGrant,
} from "../api/schema.ts";
import { covers, type GrantRule } from "../core/capability.ts";
import { firstOr, isoDate, isoDateOrNull, lockAgent, newId, orUnavailable } from "../db/helpers.ts";
import { type Actor, Audit } from "./audit.ts";

export interface GrantRow {
  readonly id: string;
  readonly agentId: string;
  readonly capability: string;
  readonly approval: ApprovalMode;
  /** JSON text, the way Agent Auth stores it. */
  readonly constraints: string | null;
  readonly status: Grant["status"] | "consumed";
  readonly reason: string | null;
  readonly grantedBy: string | null;
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
}

const readConstraints = (text: string | null): Constraints | null =>
  text === null ? null : JSON.parse(text);

const writeConstraints = (constraints: Constraints | null | undefined) =>
  constraints && Object.keys(constraints).length > 0 ? JSON.stringify(constraints) : null;

type RuleRow = Pick<GrantRow, "id" | "capability" | "approval" | "constraints" | "createdAt">;

const toRule = (row: RuleRow): GrantRule => ({
  id: row.id,
  capability: row.capability,
  approval: row.approval,
  constraints: readConstraints(row.constraints),
  createdAt: row.createdAt,
});

/** What Better Auth stores for an agent that gave no reason. */
const PLACEHOLDERS = new Set([
  "Approval requested by agent",
  "Capability not pre-authorized by host",
]);
const writtenReason = (reason: string | null) =>
  reason !== null && PLACEHOLDERS.has(reason) ? null : reason;

export const toGrant = (
  row: GrantRow & { granted_by_name: string | null },
  now: number,
): Grant => ({
  id: row.id,
  capability: row.capability,
  approval: row.approval,
  constraints: readConstraints(row.constraints),
  status:
    row.status === "consumed"
      ? "expired"
      : row.status === "active" && row.expiresAt !== null && row.expiresAt.getTime() <= now
        ? "expired"
        : row.status,
  reason: writtenReason(row.reason),
  grantedBy: row.granted_by_name,
  expiresAt: isoDateOrNull(row.expiresAt),
  createdAt: isoDate(row.createdAt),
});

interface OrganizationAgent {
  readonly organizationId: string;
  readonly agentId: string;
}

export interface RequestDecision {
  readonly approval?: ApprovalMode | undefined;
  /** Empty limits allow all arguments. Without a value, the agent gets the ones it asked for. */
  readonly constraints?: Constraints | undefined;
  /** `null` lasts until somebody revokes it. Without a value, the agent gets what it asked for. */
  readonly expiresInMinutes?: number | null | undefined;
}

/** What each agent may do. The rows are Better Auth Agent Auth grants. */
export class Grants extends Context.Service<
  Grants,
  {
    /** Nobody else changes the access of these agents until the open transaction ends. */
    readonly lock: (
      agentIds: readonly [string, ...Array<string>],
    ) => Effect.Effect<void, Unavailable>;
    /** Grants that count right now. */
    readonly active: (input: {
      readonly agentId: string;
      readonly capability?: string;
    }) => Effect.Effect<ReadonlyArray<GrantRule>, Unavailable>;
    readonly list: (input: {
      readonly agentId: string;
    }) => Effect.Effect<ReadonlyArray<Grant>, Unavailable>;
    readonly add: (
      input: OrganizationAgent & {
        readonly agentName: string;
        readonly grant: NewGrant;
        /** An approval can only last until the original grant ends, even mid-minute. */
        readonly expiresBy?: number;
        /** `null` when an agent passes its access on. */
        readonly userId: string | null;
        readonly actor: Actor;
      },
    ) => Effect.Effect<Grant, InvalidRequest | Unavailable>;
    /** Returns the wider grants that still allow the same capability. */
    readonly revoke: (
      input: OrganizationAgent & { readonly grantId: string; readonly actor: Actor },
    ) => Effect.Effect<{ readonly stillAllowedBy: ReadonlyArray<string> }, NotFound | Unavailable>;
    /** Creates pending grants for an administrator to decide about. */
    readonly request: (
      input: OrganizationAgent & {
        readonly capabilities: ReadonlyArray<string>;
        readonly reason: string;
        readonly expiresInMinutes?: number | undefined;
        readonly actor: Actor;
      },
    ) => Effect.Effect<ReadonlyArray<AccessRequest>, Unavailable>;
    readonly requests: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<ReadonlyArray<AccessRequest>, Unavailable>;
    readonly decide: (input: {
      readonly organizationId: string;
      readonly requestId: string;
      readonly decision: "approve" | "deny";
      readonly options: RequestDecision;
      readonly userId: string;
      readonly actor: Actor;
    }) => Effect.Effect<void, NotFound | Unavailable>;
  }
>()("access-layer/Grants") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const audit = yield* Audit;

    const expiry = (now: number, minutes: number | undefined, expiresBy = Infinity) => {
      const deadline = Math.min(now + (minutes ?? Infinity) * 60_000, expiresBy);
      return deadline === Infinity ? null : new Date(deadline);
    };

    const counts = (now: Date) =>
      sql`(status = 'active' and ("expiresAt" is null or "expiresAt" > ${now}))`;

    const active: Grants["Service"]["active"] = Effect.fn("grants.active")(function* ({
      agentId,
      capability,
    }) {
      const now = new Date(yield* Clock.currentTimeMillis);
      // Use the capability index for the exact name and every literal wildcard prefix.
      // Leave long names and NUL (invalid in PostgreSQL text) to the in-memory matcher.
      const matching =
        capability === undefined || capability.includes("\0") || capability.length > MAX_CAPABILITY
          ? sql``
          : sql`and capability in ${sql.in([
              capability,
              ...Array.from(
                capability.matchAll(/\./gu),
                ({ index }) => capability.slice(0, index) + ".*",
              ),
            ])}`;
      const rows =
        yield* sql<RuleRow>`select id, capability, approval, constraints, "createdAt" from "agentCapabilityGrant"
        where "agentId" = ${agentId} and ${counts(now)} ${matching}`;
      return rows.map(toRule);
    }, orUnavailable("Reading the grants"));

    /**
     * A lasting grant replaces the ones for the same capability, so that an older, wider one does
     * not stay behind. A temporary grant sits on top of them until it expires.
     */
    const replaceOthers = (
      grant: Pick<GrantRow, "id" | "agentId" | "capability" | "expiresAt">,
      at: Date,
    ) => {
      const replaced =
        grant.expiresAt === null
          ? sql`(status = 'pending' or ${counts(at)})`
          : sql`status = 'pending'`;
      return sql`update "agentCapabilityGrant" set status = 'revoked', "updatedAt" = ${at}
        where "agentId" = ${grant.agentId} and capability = ${grant.capability}
          and id <> ${grant.id} and ${replaced}`;
    };

    const pending = sql`select g.id, g."agentId" as agent_id, a.name as agent_name, g.capability,
      g.constraints, g.reason, g."createdAt" as created_at, g."expiresAt" as expires_at
      from "agentCapabilityGrant" g join agent a on a.id = g."agentId"`;

    interface PendingRow {
      readonly id: string;
      readonly agent_id: string;
      readonly agent_name: string;
      readonly capability: string;
      readonly constraints: string | null;
      readonly reason: string | null;
      readonly created_at: Date;
      /** The creation time plus the wanted duration. The decision sets the real expiry. */
      readonly expires_at: Date | null;
    }

    interface Decided {
      readonly capability: string;
      readonly agent_id: string;
      readonly constraints: string | null;
      readonly expires_at: Date | null;
    }

    const toRequest = (row: PendingRow): AccessRequest => ({
      id: row.id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      capability: row.capability,
      constraints: readConstraints(row.constraints),
      reason: writtenReason(row.reason),
      expiresInMinutes:
        row.expires_at === null
          ? null
          : Math.round((row.expires_at.getTime() - row.created_at.getTime()) / 60_000),
      createdAt: isoDate(row.created_at),
    });

    return Grants.of({
      lock: Effect.fn("grants.lock")(function* (agentIds) {
        // The order keeps two agents that give each other access from waiting for each other.
        yield* sql`select id from agent where id in ${sql.in(agentIds)}
          order by id for no key update`;
      }, orUnavailable("Locking the agents")),
      active,
      list: Effect.fn("grants.list")(function* ({ agentId }) {
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql<GrantRow & { granted_by_name: string | null }>`
          select g.*, u.name as granted_by_name from "agentCapabilityGrant" g
          left join "user" u on u.id = g."grantedBy"
          where g."agentId" = ${agentId} and (status = 'pending' or ${counts(new Date(now))}
            or g.id in (select id from "agentCapabilityGrant" where "agentId" = ${agentId}
              order by "createdAt" desc limit 500))
          order by g."createdAt" desc`;
        return rows.map((row) => toGrant(row, now));
      }, orUnavailable("Reading the grants")),
      add: Effect.fn("grants.add")(function* (input) {
        const now = yield* Clock.currentTimeMillis;
        const { grant } = input;
        const row: GrantRow & { granted_by_name: string | null } = {
          id: newId("grt"),
          agentId: input.agentId,
          capability: grant.capability,
          approval: grant.approval ?? "auto",
          constraints: writeConstraints(grant.constraints),
          status: "active",
          reason: grant.reason ?? null,
          grantedBy: input.userId,
          granted_by_name: input.userId === null ? null : input.actor.name,
          expiresAt: expiry(now, grant.expiresInMinutes, input.expiresBy),
          createdAt: new Date(now),
        };
        yield* Effect.gen(function* () {
          yield* lockAgent(sql, sql`${row.agentId}`);
          yield* sql`insert into "agentCapabilityGrant"
            (id, "agentId", capability, approval, constraints, status, reason, "grantedBy",
              "expiresAt", "createdAt", "updatedAt")
            values (${row.id}, ${row.agentId}, ${row.capability}, ${row.approval},
              ${row.constraints}, 'active', ${row.reason}, ${row.grantedBy}, ${row.expiresAt},
              ${row.createdAt}, ${row.createdAt})`;
          yield* replaceOthers(row, row.createdAt);
        }).pipe(orUnavailable("Saving the grant"));
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "grant.create",
          target: grant.capability,
          detail: {
            agentId: input.agentId,
            agent: input.agentName,
            approval: row.approval,
            constraints: readConstraints(row.constraints),
            expiresAt: isoDateOrNull(row.expiresAt),
            reason: row.reason,
          },
        });
        return toGrant(row, now);
      }, audit.together),
      revoke: Effect.fn("grants.revoke")(function* (input) {
        yield* lockAgent(
          sql,
          sql`(select id from agent where id = ${input.agentId}
            and "organizationId" = ${input.organizationId})`,
        ).pipe(orUnavailable("Revoking the grant"));
        const now = new Date(yield* Clock.currentTimeMillis);
        const revoked = yield* sql<{ capability: string }>`update "agentCapabilityGrant"
          set status = 'revoked', "updatedAt" = ${now}
          where id = ${input.grantId} and "agentId" = ${input.agentId}
            and "agentId" in (select id from agent where "organizationId" = ${input.organizationId})
            and (status = 'pending' or ${counts(now)}) returning capability`.pipe(
          orUnavailable("Revoking the grant"),
        );
        const row = yield* firstOr(revoked, new NotFound({ message: "This grant is not active" }));
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "grant.revoke",
          target: row.capability,
          detail: { agentId: input.agentId },
        });
        const rest = yield* active({ agentId: input.agentId });
        return {
          stillAllowedBy: rest
            .map(({ capability }) => capability)
            .filter((capability) => covers(capability, row.capability)),
        };
      }, audit.together),
      request: Effect.fn("grants.request")(function* (input) {
        const now = yield* Clock.currentTimeMillis;
        const at = new Date(now);
        const expiresAt = expiry(now, input.expiresInMinutes);
        return yield* Effect.forEach([...new Set<string>(input.capabilities)], (capability) =>
          Effect.gen(function* () {
            yield* lockAgent(sql, sql`${input.agentId}`);
            // A person can be reading the open request, so it never changes. When the agent wants
            // something else, that is a new request, and nobody can approve the old one.
            const [open] = yield* sql<{ id: string }>`select id from "agentCapabilityGrant"
              where "agentId" = ${input.agentId} and capability = ${capability}
                and status = 'pending' and constraints is null and reason = ${input.reason}
                and ("expiresAt" - "createdAt")
                  is not distinct from (${expiresAt}::timestamptz - ${at}::timestamptz)`;
            const id = open?.id ?? newId("grt");
            if (!open) {
              yield* sql`update "agentCapabilityGrant" set status = 'revoked', "updatedAt" = ${at}
                where "agentId" = ${input.agentId} and capability = ${capability}
                  and status = 'pending'`;
              yield* sql`insert into "agentCapabilityGrant"
                (id, "agentId", capability, approval, status, reason, "expiresAt", "createdAt",
                  "updatedAt")
                values (${id}, ${input.agentId}, ${capability}, 'auto', 'pending', ${input.reason},
                  ${expiresAt}, ${at}, ${at})`;
            }
            const [row] = yield* sql<PendingRow>`${pending} where g.id = ${id}`;
            return row;
          }).pipe(
            orUnavailable("Saving the request"),
            Effect.tap(() =>
              audit.record({
                organizationId: input.organizationId,
                actor: input.actor,
                action: "access.request",
                target: capability,
                outcome: "pending",
                detail: {
                  reason: input.reason,
                  expiresInMinutes: input.expiresInMinutes ?? null,
                },
              }),
            ),
            audit.together,
          ),
        ).pipe(Effect.map((rows) => rows.flatMap((row) => (row ? [toRequest(row)] : []))));
      }),
      requests: Effect.fn("grants.requests")(function* ({ organizationId }) {
        const rows = yield* sql<PendingRow>`${pending} where a."organizationId" = ${organizationId}
          and a.status = 'active' and g.status = 'pending'
          order by g."createdAt" desc limit 200`;
        return rows.map(toRequest);
      }, orUnavailable("Reading the requests")),
      decide: Effect.fn("grants.decide")(function* (input) {
        const now = yield* Clock.currentTimeMillis;
        const at = new Date(now);
        const approve = input.decision === "approve";
        const constraints = input.options.constraints
          ? sql`${writeConstraints(input.options.constraints)}::text`
          : sql`g.constraints`;
        const minutes = input.options.expiresInMinutes;
        const expiresAt =
          minutes === undefined
            ? sql`${at}::timestamptz + (g."expiresAt" - g."createdAt")`
            : sql`${expiry(now, minutes ?? undefined)}::timestamptz`;
        yield* lockAgent(
          sql,
          sql`(select "agentId" from "agentCapabilityGrant" where id = ${input.requestId})`,
        ).pipe(orUnavailable("Saving the decision"));
        const decided = yield* (
          approve
            ? sql<Decided>`update "agentCapabilityGrant" g
                set status = 'active', "grantedBy" = ${input.userId},
                  approval = ${input.options.approval ?? "auto"},
                  constraints = ${constraints},
                  "expiresAt" = ${expiresAt},
                  "createdAt" = ${at}, "updatedAt" = ${at}
                from agent a where a.id = g."agentId" and g.id = ${input.requestId}
                  and a."organizationId" = ${input.organizationId} and g.status = 'pending'
                returning g.capability, g."agentId" as agent_id, g.constraints,
                  g."expiresAt" as expires_at`
            : sql<Decided>`update "agentCapabilityGrant" g
                set status = 'denied', "deniedBy" = ${input.userId}, "updatedAt" = ${at}
                from agent a where a.id = g."agentId" and g.id = ${input.requestId}
                  and a."organizationId" = ${input.organizationId} and g.status = 'pending'
                returning g.capability, g."agentId" as agent_id, g.constraints,
                  g."expiresAt" as expires_at`
        ).pipe(orUnavailable("Saving the decision"));
        const row = yield* firstOr(
          decided,
          new NotFound({
            message:
              "Somebody answered this request, or the agent changed it. Load the list again.",
          }),
        );
        if (approve) {
          yield* replaceOthers(
            {
              id: input.requestId,
              agentId: row.agent_id,
              capability: row.capability,
              expiresAt: row.expires_at,
            },
            at,
          ).pipe(orUnavailable("Saving the decision"));
        }
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: approve ? "access.approve" : "access.deny",
          target: row.capability,
          detail: {
            agentId: row.agent_id,
            ...(approve
              ? {
                  approval: input.options.approval ?? "auto",
                  constraints: readConstraints(row.constraints),
                  expiresAt: isoDateOrNull(row.expires_at),
                }
              : {}),
          },
        });
      }, audit.together),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
