import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { NotFound, Unauthorized, type Unavailable } from "../api/errors.ts";
import type { Agent, AgentClaim, AgentToken } from "../api/schema.ts";
import { hash, randomToken } from "../core/keyring.ts";
import { isoDate, isoDateOrNull, newId, orUnavailable } from "../db/helpers.ts";
import { type Actor, Audit, systemActor } from "./audit.ts";

export const TOKEN_PREFIX = "alt_";

/** The agent behind a request. */
export interface AgentIdentity {
  readonly agentId: string;
  readonly name: string;
  readonly organizationId: string;
  readonly organization: string;
  /** Nothing starts after this, also when the credential was checked before. */
  readonly endsAt?: Date | undefined;
  /** Capabilities that this one credential is limited to. Absent means all grants. */
  readonly only?: ReadonlyArray<string> | undefined;
}

export const agentActor = (agent: AgentIdentity): Actor => ({
  type: "agent",
  id: agent.agentId,
  name: agent.name,
});

interface AgentRow {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly userId: string | null;
  readonly owner_name: string | null;
  readonly publicKey: string;
  readonly lastUsedAt: Date | null;
  readonly createdAt: Date;
  readonly endsAt: Date | null;
  readonly active_grants: number;
}

interface IdentityRow {
  readonly id: string;
  readonly name: string;
  readonly organizationId: string;
  readonly organization: string;
  readonly lastUsedAt: Date | null;
  readonly endsAt: Date | null;
}

interface TokenRow {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly creator: string | null;
  readonly created_at: Date;
  readonly expires_at: Date | null;
  readonly last_used_at: Date | null;
}

const toAgent = (row: AgentRow): Agent => ({
  id: row.id,
  name: row.name,
  description: row.description ?? "",
  ownerId: row.userId,
  ownerName: row.owner_name,
  keypair: row.publicKey !== "",
  lastUsedAt: isoDateOrNull(row.lastUsedAt),
  createdAt: isoDate(row.createdAt),
  expiresAt: isoDateOrNull(row.endsAt),
  activeGrants: Number(row.active_grants),
});

const toToken = (row: TokenRow): AgentToken => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  createdBy: row.creator ?? "A removed member",
  createdAt: isoDate(row.created_at),
  expiresAt: isoDateOrNull(row.expires_at),
  lastUsedAt: isoDateOrNull(row.last_used_at),
});

/** `lastUsedAt` does not need a write for every request. */
const USED_AT_STEP_MS = 60_000;

interface ScopedAgent {
  readonly organizationId: string;
  readonly agentId: string;
}

interface ClaimKey {
  readonly agentId: string;
  /** The code that the agent showed to the user. */
  readonly code: string;
}

/** Agents and the credentials they sign in with. */
export class Agents extends Context.Service<
  Agents,
  {
    readonly list: (input: {
      readonly organizationId: string;
      /** Only the agents of this user. */
      readonly userId?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<Agent>, Unavailable>;
    readonly get: (input: ScopedAgent) => Effect.Effect<Agent, NotFound | Unavailable>;
    readonly create: (input: {
      readonly organizationId: string;
      readonly name: string;
      readonly description: string;
      readonly expiresInMinutes?: number | undefined;
      readonly userId: string;
      readonly actor: Actor;
    }) => Effect.Effect<Agent, Unavailable>;
    readonly update: (
      input: ScopedAgent & {
        readonly name?: string | undefined;
        readonly description?: string | undefined;
        readonly actor: Actor;
      },
    ) => Effect.Effect<Agent, NotFound | Unavailable>;
    /** Revokes the agent with all of its grants, tokens and open approvals. */
    readonly remove: (
      input: ScopedAgent & { readonly actor: Actor },
    ) => Effect.Effect<void, NotFound | Unavailable>;
    /** Revokes the agents whose time is over. They stopped working at that moment already. */
    readonly removeExpired: Effect.Effect<void, Unavailable>;
    readonly tokens: (input: ScopedAgent) => Effect.Effect<ReadonlyArray<AgentToken>, Unavailable>;
    /** The token is in the answer and nowhere else. */
    readonly createToken: (
      input: ScopedAgent & {
        readonly name: string;
        readonly expiresInDays?: number | undefined;
        readonly userId: string;
        readonly actor: Actor;
      },
    ) => Effect.Effect<AgentToken & { readonly token: string }, NotFound | Unavailable>;
    readonly revokeToken: (
      input: ScopedAgent & { readonly tokenId: string; readonly actor: Actor },
    ) => Effect.Effect<void, NotFound | Unavailable>;
    readonly fromToken: (input: {
      readonly token: string;
    }) => Effect.Effect<AgentIdentity, Unauthorized | Unavailable>;
    /**
     * The identity of an agent whose credential was checked elsewhere. A credential stops working
     * when the person behind it leaves the organization.
     */
    readonly identify: (input: {
      readonly agentId: string;
      readonly userId: string | null;
      readonly only?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<AgentIdentity, Unauthorized | Unavailable>;
    /** An agent that registered itself with its own key and waits for a person. */
    readonly claim: (input: ClaimKey) => Effect.Effect<AgentClaim, NotFound | Unavailable>;
    readonly acceptClaim: (
      input: ClaimKey & {
        readonly organizationId: string;
        readonly userId: string;
        readonly name?: string | undefined;
        readonly expiresInMinutes?: number | undefined;
        readonly actor: Actor;
      },
    ) => Effect.Effect<Agent, NotFound | Unavailable>;
    readonly rejectClaim: (
      input: ClaimKey & { readonly organizationId: string; readonly actor: Actor },
    ) => Effect.Effect<void, NotFound | Unavailable>;
  }
>()("access-layer/Agents") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const audit = yield* Audit;

    const select = sql`select a.*, u.name as owner_name,
      (select count(*) from "agentCapabilityGrant" g where g."agentId" = a.id
        and g.status = 'active' and (g."expiresAt" is null or g."expiresAt" > now())) as active_grants
      from agent a left join "user" u on u.id = a."userId"`;

    /** An agent that a person accepted, that nobody deleted, and whose time is not over. */
    const works = (now: Date) =>
      sql`(a.status = 'active' and (a."endsAt" is null or a."endsAt" > ${now}))`;

    const endOf = (now: Date, minutes: number | undefined) =>
      minutes === undefined ? null : new Date(now.getTime() + minutes * 60_000);

    const get: Agents["Service"]["get"] = Effect.fn("agents.get")(function* (input) {
      const now = new Date(yield* Clock.currentTimeMillis);
      const [row] = yield* sql<AgentRow>`${select} where a.id = ${input.agentId}
        and a."organizationId" = ${input.organizationId} and ${works(now)}`.pipe(
        orUnavailable("Reading the agent"),
      );
      if (!row) return yield* new NotFound({ message: "There is no such agent" });
      return toAgent(row);
    });

    const invalid = new Unauthorized({ message: "The agent credential is not valid" });

    const identityFields = sql`a.id, a.name, a."organizationId", a."lastUsedAt", a."endsAt",
      o.name as organization`;
    const members = sql`agent a join organization o on o.id = a."organizationId"
      join member m on m."organizationId" = a."organizationId"`;

    const identityFor = Effect.fn("agents.identity_for")(function* (
      row: IdentityRow,
      now: number,
      only?: ReadonlyArray<string>,
    ) {
      if (row.endsAt !== null && row.endsAt.getTime() <= now) {
        return yield* new Unauthorized({ message: "This agent expired" });
      }
      if (row.lastUsedAt === null || row.lastUsedAt.getTime() < now - USED_AT_STEP_MS) {
        yield* sql`update agent set "lastUsedAt" = ${new Date(now)} where id = ${row.id}`.pipe(
          orUnavailable("Saving the agent"),
        );
      }
      return {
        agentId: row.id,
        name: row.name,
        organizationId: row.organizationId,
        organization: row.organization,
        endsAt: row.endsAt ?? undefined,
        only,
      };
    });

    const identify: Agents["Service"]["identify"] = Effect.fn("agents.identify")(function* (input) {
      const [row] = yield* sql<IdentityRow>`select ${identityFields} from ${members}
        where a.id = ${input.agentId} and a.status = 'active' and m."userId" = ${input.userId}`.pipe(
        orUnavailable("Checking the agent"),
      );
      if (!row) return yield* invalid;
      return yield* identityFor(row, yield* Clock.currentTimeMillis, input.only);
    });

    /** The access that an agent asks for. */
    const wanted = Effect.fn("agents.wanted")(function* ({
      agentId,
    }: {
      readonly agentId: string;
    }) {
      const grants = yield* sql<{ capability: string }>`select capability
        from "agentCapabilityGrant" where "agentId" = ${agentId} and status = 'pending'
        order by capability`;
      return grants.map(({ capability }) => capability);
    }, orUnavailable("Reading the request"));

    const findClaim = Effect.fn("agents.find_claim")(function* ({ agentId, code }: ClaimKey) {
      const letters = code.replaceAll(/[^A-Za-z0-9]/gu, "").toUpperCase();
      const codeHash = yield* hash(`${letters.slice(0, 4)}-${letters.slice(4)}`);
      const now = new Date(yield* Clock.currentTimeMillis);
      const [row] = yield* sql<{
        approval_id: string;
        host_id: string;
        host_name: string | null;
        name: string;
        expiresAt: Date;
      }>`select p.id as approval_id, a."hostId" as host_id, h.name as host_name, a.name,
          p."expiresAt"
        from "approvalRequest" p join agent a on a.id = p."agentId"
        join "agentHost" h on h.id = a."hostId"
        where p."agentId" = ${agentId} and p."userCodeHash" = ${codeHash}
          and p.status = 'pending' and p."expiresAt" > ${now} and a.status = 'pending'`.pipe(
        orUnavailable("Reading the request"),
      );
      if (!row) {
        return yield* new NotFound({
          message: "This link expired or was used already. Start again from the agent.",
        });
      }
      return row;
    });

    const revoke = Effect.fn("agents.revoke")(function* ({
      agentId,
    }: {
      readonly agentId: string;
    }) {
      const revoked = yield* sql`update agent set status = 'revoked', "publicKey" = '',
        "updatedAt" = now() where id = ${agentId} and status = 'active' returning id`;
      yield* sql`update "agentCapabilityGrant" set status = 'revoked', "updatedAt" = now()
        where "agentId" = ${agentId} and status in ('active', 'pending')`;
      yield* sql`delete from al_agent_token where agent_id = ${agentId}`;
      yield* sql`update al_approval set status = 'expired'
        where agent_id = ${agentId} and status in ('pending', 'approved')`;
      return revoked.length > 0;
    });

    return Agents.of({
      get,
      identify,
      list: Effect.fn("agents.list")(function* ({ organizationId, userId }) {
        const now = new Date(yield* Clock.currentTimeMillis);
        const rows = yield* sql<AgentRow>`${select} where ${sql.and([
          sql`a."organizationId" = ${organizationId}`,
          works(now),
          ...(userId === undefined ? [] : [sql`a."userId" = ${userId}`]),
        ])} order by a.name`;
        return rows.map(toAgent);
      }, orUnavailable("Reading the agents")),
      create: Effect.fn("agents.create")(function* (input) {
        const now = new Date(yield* Clock.currentTimeMillis);
        const id = newId("agt");
        const hostId = newId("hst");
        // Agent Auth wants a host for every agent. One without a key can't sign anything.
        yield* sql`insert into "agentHost"
          (id, name, "userId", "defaultCapabilities", status, "createdAt", "updatedAt")
          values (${hostId}, ${input.name}, null, '[]', 'active', ${now}, ${now})`.pipe(
          Effect.andThen(sql`insert into agent
            (id, name, description, "organizationId", "userId", "hostId", status, mode,
              "publicKey", "endsAt", "activatedAt", "createdAt", "updatedAt")
            values (${id}, ${input.name}, ${input.description}, ${input.organizationId},
              ${input.userId}, ${hostId}, 'active', 'delegated', '',
              ${endOf(now, input.expiresInMinutes)}, ${now}, ${now}, ${now})`),
          orUnavailable("Saving the agent"),
        );
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "agent.create",
          target: input.name,
          detail: { agentId: id, expiresAt: isoDateOrNull(endOf(now, input.expiresInMinutes)) },
        });
        return yield* get({ organizationId: input.organizationId, agentId: id }).pipe(
          Effect.catchTag("NotFound", Effect.die),
        );
      }, audit.together),
      update: Effect.fn("agents.update")(function* ({ actor, name, description, ...target }) {
        const agent = yield* get(target);
        yield* sql`update agent set name = coalesce(${name ?? null}::text, name),
          description = coalesce(${description ?? null}::text, description), "updatedAt" = now()
          where id = ${agent.id}`.pipe(orUnavailable("Saving the agent"));
        yield* audit.record({
          organizationId: target.organizationId,
          actor,
          action: "agent.update",
          target: name ?? agent.name,
          detail: { agentId: agent.id },
        });
        return yield* get(target);
      }, audit.together),
      remove: Effect.fn("agents.remove")(function* ({ actor, ...target }) {
        const agent = yield* get(target);
        yield* revoke({ agentId: agent.id }).pipe(orUnavailable("Removing the agent"));
        yield* audit.record({
          organizationId: target.organizationId,
          actor,
          action: "agent.revoke",
          target: agent.name,
          detail: { agentId: agent.id },
        });
      }, audit.together),
      removeExpired: Effect.gen(function* () {
        const now = new Date(yield* Clock.currentTimeMillis);
        const over = yield* sql<{ id: string; name: string; organizationId: string }>`
          select id, name, "organizationId" from agent
          where status = 'active' and "endsAt" <= ${now}`.pipe(
          orUnavailable("Reading the expired agents"),
        );
        yield* Effect.forEach(
          over,
          ({ id, name, organizationId }) =>
            revoke({ agentId: id }).pipe(
              orUnavailable("Removing the expired agent"),
              Effect.andThen((revoked) =>
                revoked
                  ? audit.record({
                      organizationId,
                      actor: systemActor,
                      action: "agent.expire",
                      target: name,
                      detail: { agentId: id },
                    })
                  : Effect.void,
              ),
              audit.together,
              // The log has the cause. The next run tries it again, and the other agents go on.
              Effect.ignore,
            ),
          // Each one can wait for a slow audit sink.
          { concurrency: 5, discard: true },
        );
      }).pipe(Effect.withSpan("agents.remove_expired")),
      tokens: Effect.fn("agents.tokens")(function* (input) {
        const rows = yield* sql<TokenRow>`select t.*, u.name as creator from al_agent_token t
          left join "user" u on u.id = t.created_by
          where t.agent_id = ${input.agentId} and t.org_id = ${input.organizationId}
          order by t.created_at desc`;
        return rows.map(toToken);
      }, orUnavailable("Reading the tokens")),
      createToken: Effect.fn("agents.create_token")(function* ({ actor, userId, ...input }) {
        const agent = yield* get(input);
        const now = yield* Clock.currentTimeMillis;
        const token = `${TOKEN_PREFIX}${randomToken()}`;
        const row: TokenRow = {
          id: newId("tok"),
          name: input.name,
          prefix: token.slice(0, 10),
          creator: actor.name,
          created_at: new Date(now),
          expires_at:
            input.expiresInDays === undefined
              ? null
              : new Date(now + input.expiresInDays * 24 * 60 * 60_000),
          last_used_at: null,
        };
        yield* sql`insert into al_agent_token
          (id, org_id, agent_id, name, prefix, token_hash, created_by, created_at, expires_at)
          values (${row.id}, ${input.organizationId}, ${agent.id}, ${row.name}, ${row.prefix},
            ${yield* hash(token)}, ${userId}, ${row.created_at}, ${row.expires_at})`.pipe(
          orUnavailable("Saving the token"),
        );
        yield* audit.record({
          organizationId: input.organizationId,
          actor,
          action: "token.create",
          target: agent.name,
          detail: {
            agentId: agent.id,
            token: row.prefix,
            expiresAt: isoDateOrNull(row.expires_at),
          },
        });
        return { ...toToken(row), token };
      }, audit.together),
      revokeToken: Effect.fn("agents.revoke_token")(function* ({ actor, tokenId, ...target }) {
        const agent = yield* get(target);
        const [row] = yield* sql<{ prefix: string }>`delete from al_agent_token
          where id = ${tokenId} and agent_id = ${agent.id} returning prefix`.pipe(
          orUnavailable("Revoking the token"),
        );
        if (!row) return yield* new NotFound({ message: "There is no such token" });
        yield* audit.record({
          organizationId: target.organizationId,
          actor,
          action: "token.revoke",
          target: agent.name,
          detail: { agentId: agent.id, token: row.prefix },
        });
      }, audit.together),
      fromToken: Effect.fn("agents.from_token")(function* ({ token }) {
        const tokenTime = yield* Clock.currentTimeMillis;
        const [row] = yield* sql<
          (IdentityRow | { id: null }) & {
            token_id: string;
            expires_at: Date | null;
            last_used_at: Date | null;
          }
        >`select ${identityFields}, t.id as token_id, t.expires_at, t.last_used_at
          from al_agent_token t left join (${members})
            on t.agent_id = a.id and t.created_by = m."userId" and a.status = 'active'
          where t.token_hash = ${yield* hash(token)}`.pipe(orUnavailable("Checking the token"));
        if (!row) return yield* invalid;
        if (row.expires_at !== null && row.expires_at.getTime() <= tokenTime) {
          return yield* new Unauthorized({ message: "The agent token expired" });
        }
        if (row.id === null) return yield* invalid;
        const now = yield* Clock.currentTimeMillis;
        const identity = yield* identityFor(row, now);
        if (row.last_used_at === null || row.last_used_at.getTime() < now - USED_AT_STEP_MS) {
          yield* sql`update al_agent_token set last_used_at = ${new Date(now)}
            where id = ${row.token_id}`.pipe(orUnavailable("Saving the token"));
        }
        return identity;
      }),
      claim: Effect.fn("agents.claim")(function* (input) {
        const row = yield* findClaim(input);
        return {
          agentId: input.agentId,
          name: row.name,
          hostName: row.host_name,
          capabilities: yield* wanted(input),
          expiresAt: isoDate(row.expiresAt),
        };
      }),
      acceptClaim: Effect.fn("agents.accept_claim")(function* (input) {
        const row = yield* findClaim(input);
        const capabilities = yield* wanted(input);
        const now = new Date(yield* Clock.currentTimeMillis);
        const accepted = yield* Effect.gen(function* () {
          const updated = yield* sql`update "approvalRequest"
            set status = 'approved', "userId" = ${input.userId}, "updatedAt" = ${now}
            where id = ${row.approval_id} and status = 'pending' returning id`;
          if (updated.length === 0) return false;
          yield* sql`update agent set status = 'active', "userId" = ${input.userId},
            "organizationId" = ${input.organizationId},
            name = coalesce(${input.name ?? null}::text, name),
            "endsAt" = ${endOf(now, input.expiresInMinutes)},
            "activatedAt" = ${now}, "updatedAt" = ${now} where id = ${input.agentId}`;
          // The host has no user, so its next agent needs a person again.
          yield* sql`update "agentHost" set status = 'active', "activatedAt" = ${now},
            "updatedAt" = ${now} where id = ${row.host_id}`;
          return true;
        }).pipe(orUnavailable("Saving the agent"));
        if (!accepted) {
          return yield* new NotFound({ message: "This request was answered already" });
        }
        const agent = yield* get(input);
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "agent.connect",
          target: agent.name,
          detail: {
            agentId: agent.id,
            host: row.host_name,
            asksFor: capabilities,
            expiresAt: agent.expiresAt,
          },
        });
        return agent;
      }, audit.together),
      rejectClaim: Effect.fn("agents.reject_claim")(function* (input) {
        const row = yield* findClaim(input);
        yield* sql`update "approvalRequest" set status = 'denied', "updatedAt" = now()
          where id = ${row.approval_id}`.pipe(
          Effect.andThen(sql`update agent set status = 'rejected', "updatedAt" = now()
            where id = ${input.agentId} and status = 'pending'`),
          Effect.andThen(sql`update "agentCapabilityGrant" set status = 'denied', "updatedAt" = now()
            where "agentId" = ${input.agentId} and status = 'pending'`),
          orUnavailable("Saving the answer"),
        );
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "agent.reject",
          target: row.name,
          detail: { agentId: input.agentId, host: row.host_name },
        });
      }, audit.together),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
