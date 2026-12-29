import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import type { Invitation, Member, PendingInvitation } from "../api/api.ts";
import { NotFound, type Unavailable } from "../api/errors.ts";
import type { Overview, Role } from "../api/schema.ts";
import { Settings } from "../config.ts";
import { isoDate, orUnavailable } from "../db/helpers.ts";

const EXPIRING_DAYS = 14;

/** The best role when Better Auth has several in one text. */
export const readRole = (text: string | null): Role => {
  const roles = (text ?? "member").split(",");
  return roles.includes("owner") ? "owner" : roles.includes("admin") ? "admin" : "member";
};

/** Reads people and invitations. Better Auth's own endpoints change them. */
export class Team extends Context.Service<
  Team,
  {
    readonly members: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<ReadonlyArray<Member>, Unavailable>;
    readonly invitations: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<ReadonlyArray<PendingInvitation>, Unavailable>;
    /** Whoever has the ID was invited, so the ID is enough to see the invitation. */
    readonly invitation: (input: {
      readonly id: string;
    }) => Effect.Effect<Invitation, NotFound | Unavailable>;
    readonly overview: (input: {
      readonly organizationId: string;
      /** Only the agents of this user. */
      readonly userId: string | undefined;
    }) => Effect.Effect<Overview, Unavailable>;
  }
>()("access-layer/Team") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* Settings;

    return Team.of({
      members: Effect.fn("team.members")(function* ({ organizationId }) {
        const rows = yield* sql<{
          id: string;
          userId: string;
          name: string;
          email: string;
          role: string;
          createdAt: Date;
        }>`select m.id, m."userId", u.name, u.email, m.role, m."createdAt"
          from member m join "user" u on u.id = m."userId"
          where m."organizationId" = ${organizationId} order by m."createdAt"`;
        return rows.map(({ createdAt, role, ...row }) => ({
          ...row,
          role: readRole(role),
          joinedAt: isoDate(createdAt),
        }));
      }, orUnavailable("Reading the members")),
      invitations: Effect.fn("team.invitations")(function* ({ organizationId }) {
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql<{
          id: string;
          email: string;
          role: string | null;
          expiresAt: Date;
        }>`select id, email, role, "expiresAt" from invitation
          where "organizationId" = ${organizationId} and status = 'pending'
            and "expiresAt" > ${new Date(now)}
          order by "expiresAt" desc`;
        return rows.map((row) => ({
          id: row.id,
          email: row.email,
          role: readRole(row.role),
          expiresAt: isoDate(row.expiresAt),
          url: `${settings.baseUrl}/invite/${row.id}`,
        }));
      }, orUnavailable("Reading the invitations")),
      invitation: Effect.fn("team.invitation")(function* ({ id }) {
        const now = yield* Clock.currentTimeMillis;
        const [row] = yield* sql<{
          id: string;
          email: string;
          role: string | null;
          expiresAt: Date;
          organization: string;
          inviter: string;
          has_account: boolean;
        }>`select i.id, i.email, i.role, i."expiresAt", o.name as organization, u.name as inviter,
            exists (select 1 from "user" e where lower(e.email) = lower(i.email)) as has_account
          from invitation i
          join organization o on o.id = i."organizationId"
          join "user" u on u.id = i."inviterId"
          where i.id = ${id} and i.status = 'pending' and i."expiresAt" > ${new Date(now)}`.pipe(
          orUnavailable("Reading the invitation"),
        );
        if (!row) {
          return yield* new NotFound({
            message: "This invitation was used, cancelled or expired. Ask for a new one.",
          });
        }
        return {
          id: row.id,
          email: row.email,
          organization: row.organization,
          inviter: row.inviter,
          role: readRole(row.role),
          expiresAt: isoDate(row.expiresAt),
          hasAccount: row.has_account,
        };
      }),
      overview: Effect.fn("team.overview")(function* ({ organizationId, userId }) {
        const now = yield* Clock.currentTimeMillis;
        const soon = new Date(now + EXPIRING_DAYS * 24 * 60 * 60_000);
        const own = userId === undefined ? sql`` : sql` and a."userId" = ${userId}`;
        const usable = sql`a.status = 'active'
          and (a."endsAt" is null or a."endsAt" > ${new Date(now)})`;
        const [row] = yield* sql<Record<string, unknown>>`select
          (select count(*) from al_secret where org_id = ${organizationId}) as secrets,
          (select count(*) from al_secret where org_id = ${organizationId}
            and expires_at < ${soon}) as secrets_expiring,
          (select count(*) from al_server where org_id = ${organizationId}) as servers,
          (select count(*) from al_server where org_id = ${organizationId} and enabled
            and status in ('needs_auth', 'error')) as servers_attention,
          (select count(*) from agent a where a."organizationId" = ${organizationId}
            and ${usable}${own}) as agents,
          (select count(*) from agent a where a."organizationId" = ${organizationId}
            and ${usable} and a."lastUsedAt" is not null${own}) as agents_used,
          (select count(*) from member where "organizationId" = ${organizationId}) as members,
          (select count(*) from al_approval where org_id = ${organizationId}
            and status = 'pending' and expires_at > ${new Date(now)}) as approvals,
          (select count(*) from "agentCapabilityGrant" g join agent a on a.id = g."agentId"
            where a."organizationId" = ${organizationId} and a.status = 'active'
            and g.status = 'pending') as requests,
          (select count(*) from al_audit where org_id = ${organizationId}
            and action in ('tool.call', 'secret.read')
            and at > ${new Date(now - 24 * 60 * 60_000)}) as calls`;
        const count = (name: string) => Number(row?.[name] ?? 0);
        return {
          secrets: count("secrets"),
          secretsExpiring: count("secrets_expiring"),
          servers: count("servers"),
          serversNeedingAttention: count("servers_attention"),
          agents: count("agents"),
          members: count("members"),
          pendingApprovals: count("approvals"),
          pendingRequests: count("requests"),
          callsLastDay: count("calls"),
          agentHasConnected: count("agents_used") > 0,
        };
      }, orUnavailable("Reading the overview")),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
