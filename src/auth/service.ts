import { isAPIError } from "better-auth/api";
import { Clock, Context, Effect, Layer, Option, Predicate, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createLocalJWKSet, decodeJwt, jwtVerify } from "jose";
import type { BetterAuthOptions } from "better-auth";

import type { EmailSender } from "../adapters/contracts.ts";
import {
  Conflict,
  Forbidden,
  InvalidRequest,
  NotFound,
  Unauthorized,
  type Unavailable,
} from "../api/errors.ts";
import { Capability, CONFIRMATION_HEADER, type Role } from "../api/schema.ts";
import { Settings } from "../config.ts";
import { randomToken } from "../core/keyring.ts";
import { orUnavailable } from "../db/helpers.ts";
import { type AgentIdentity, Agents, TOKEN_PREFIX } from "../services/agents.ts";
import { Audit, operatorActor, systemActor } from "../services/audit.ts";
import { Confirmations } from "../services/confirmations.ts";
import { readRole } from "../services/team.ts";
import { createAuth, TEAM_CHANGES } from "./auth.ts";
import { sqlClientDialect } from "./dialect.ts";
import { screenAuthRequest } from "./screen.ts";

export interface Viewer {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly sessionId: string;
  readonly signedInAt: Date;
  readonly membership:
    | {
        readonly organizationId: string;
        readonly organization: string;
        readonly role: Role;
      }
    | undefined;
}

export interface SetupInput {
  readonly name: string;
  readonly email: string;
  readonly password: string;
  readonly organization: string;
  readonly setupToken: string | undefined;
}

const SETUP_CLAIM_MS = 60_000;

const slugify = (name: string) =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")
    .slice(0, 48) || "team";

class AuthFailed extends Schema.TaggedError<AuthFailed>()("AuthFailed", {
  cause: Schema.Defect(),
}) {}

/** Users, sessions, organizations and the credentials of agents. */
export class Auth extends Context.Service<
  Auth,
  {
    readonly handle: (request: Request) => Effect.Effect<Response, InvalidRequest | Unavailable>;
    readonly authorizationServerMetadata: (
      request: Request,
    ) => Effect.Effect<Response, Unavailable>;
    readonly viewer: (input: {
      readonly headers: Headers;
    }) => Effect.Effect<Viewer, Unauthorized | Unavailable>;
    /** The agent behind a token, an OAuth access token or a signed Agent Auth request. */
    readonly agent: (input: {
      readonly headers: Headers;
    }) => Effect.Effect<AgentIdentity, Unauthorized | Unavailable>;
    readonly needsSetup: Effect.Effect<boolean, Unavailable>;
    /** Creates the first user and their organization, and returns the session cookies. */
    readonly setup: (
      input: SetupInput,
    ) => Effect.Effect<Headers, Conflict | Forbidden | InvalidRequest | Unavailable>;
    readonly migrate: Effect.Effect<void, Unavailable>;
    /** A link that sets a new password, for an operator without email delivery. */
    readonly resetLink: (input: {
      readonly email: string;
    }) => Effect.Effect<string, NotFound | Unavailable>;
  }
>()("access-layer/Auth") {
  static readonly make = (options: {
    readonly secret: string;
    readonly email: EmailSender | undefined;
    readonly socialProviders: BetterAuthOptions["socialProviders"];
  }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const settings = yield* Settings;
      const audit = yield* Audit;
      const agents = yield* Agents;
      const confirmations = yield* Confirmations;
      const services = yield* Effect.context();
      const run = Effect.runPromiseWith(services);

      const dialect = sqlClientDialect(sql, services);
      const auth = createAuth({
        baseUrl: settings.baseUrl,
        secret: options.secret,
        dialect,
        signups: settings.signups,
        socialProviders: options.socialProviders,
        email: options.email,
        isInvited: ({ email, invitationId }) =>
          run(
            sql`select id from invitation where ${sql.and([
              sql`lower(email) = ${email.toLowerCase()}`,
              sql`status = 'pending'`,
              sql`"expiresAt" > now()`,
              ...(invitationId === undefined ? [] : [sql`id = ${invitationId}`]),
            ])} limit 1`.pipe(Effect.map((rows) => rows.length > 0)),
          ),
        firstOrganization: (userId) =>
          run(
            sql<{ organizationId: string }>`select "organizationId" from member
              where "userId" = ${userId} order by "createdAt" limit 1`.pipe(
              Effect.map(([row]) => row?.organizationId ?? null),
            ),
          ),
        permittedAgent: ({ userId, agentId }) =>
          run(
            sql<{ id: string }>`select a.id from agent a join member m
              on m."organizationId" = a."organizationId" and m."userId" = ${userId}
              where a.id = ${agentId} and a.status = 'active'
                and (a."endsAt" is null or a."endsAt" > now())
                and (a."userId" = ${userId} or m.role like '%owner%' or m.role like '%admin%')`.pipe(
              Effect.map(([row]) => row?.id ?? null),
            ),
          ),
        confirmTeamChange: ({ headers, path, body }) =>
          run(
            Effect.gen(function* () {
              const { userId, name, email, signedInAt, membership } = yield* viewer({ headers });
              if (!membership) return undefined;
              const {
                email: invited,
                memberId,
                role,
                organizationId: named,
              } = Predicate.isReadonlyObject(body) ? body : {};
              const wanted =
                typeof named === "string" && named !== "" ? named : membership.organizationId;
              const [changed] = yield* sql<{ role: string; person: string | null }>`select m.role,
                (select u.email from member o join "user" u on u.id = o."userId"
                  where o.id = ${typeof memberId === "string" ? memberId : ""}
                    and o."organizationId" = m."organizationId") as person
                from member m where m."userId" = ${userId} and m."organizationId" = ${wanted}`.pipe(
                orUnavailable("Reading the membership"),
              );
              const person = typeof invited === "string" ? invited : changed?.person;
              // Better Auth refuses these: only administrators change the team they are in.
              if (!changed || !person || readRole(changed.role) === "member") return undefined;
              yield* confirmations.confirm({
                by: {
                  organizationId: wanted,
                  userId,
                  email,
                  signedInAt,
                  actor: { type: "user", id: userId, name },
                  proof: headers.get(CONFIRMATION_HEADER) ?? undefined,
                },
                action: TEAM_CHANGES[path],
                target: person,
                detail: { role },
                request: body,
              });
              return undefined;
            }).pipe(
              Effect.catchTag("Unauthorized", () => Effect.undefined),
              Effect.catch((refusal) => Effect.succeed(refusal)),
            ),
          ),
        validCapability: Schema.is(Capability),
        onMemberEvent: (event) =>
          run(
            audit.record({
              organizationId: event.organizationId,
              actor: event.actor
                ? { type: "user", id: event.actor.id, name: event.actor.name }
                : systemActor,
              action: event.action,
              target: event.target,
              detail: event.detail,
            }),
          ),
      });
      // The database closes after this, and Better Auth may still be saving its settings.
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await Promise.allSettled([auth.started()]);
          await dialect.idle();
        }),
      );

      const call = <A>(work: () => Promise<A>) =>
        Effect.tryPromise({ try: work, catch: (cause) => new AuthFailed({ cause }) });

      const invalid = new Unauthorized({ message: "The agent credential is not valid" });

      /** OAuth access tokens are JWTs for the resource `/mcp`, signed by this server. */
      const fromAccessToken = Effect.fn("auth.from_access_token")(function* (token: string) {
        const keys = yield* call(() => auth.signingKeys()).pipe(
          orUnavailable("Reading the signing keys"),
        );
        const verified = yield* Effect.tryPromise({
          try: () =>
            jwtVerify(token, createLocalJWKSet(keys), {
              issuer: `${settings.baseUrl}/api/auth`,
              audience: `${settings.baseUrl}/mcp`,
            }),
          catch: () => invalid,
        });
        const { agent_id: agentId, sub: userId } = verified.payload;
        if (typeof agentId !== "string" || !userId) return yield* invalid;
        return yield* agents.identify({ agentId, userId });
      });

      /** Agent Auth: the agent signs a short token with its own key for every request. */
      const fromSignedToken = Effect.fn("auth.from_signed_token")(function* (token: string) {
        const session = yield* call(() =>
          auth.agentSession(new Headers({ authorization: `Bearer ${token}` })),
        ).pipe(
          Effect.catchTag("AuthFailed", (error) =>
            Effect.gen(function* () {
              if (isAPIError(error.cause)) return yield* invalid;
              return yield* Effect.fail(error).pipe(orUnavailable("Checking the agent"));
            }),
          ),
        );
        if (!session) return yield* invalid;
        // Better Auth remembers used tokens per process. This makes them single-use everywhere.
        const claims = decodeJwt(token);
        const now = yield* Clock.currentTimeMillis;
        const first = yield* sql`insert into al_replay (id, expires_at)
          values (${`${session.agentId}:${claims.jti}`}, ${new Date(now + 5 * 60_000)})
          on conflict do nothing returning id`.pipe(orUnavailable("Checking the agent"));
        if (first.length === 0) {
          return yield* new Unauthorized({ message: "This signed token was used already" });
        }
        // A limit that nobody understands must not disappear.
        const only = yield* Schema.decodeUnknownEffect(
          Schema.UndefinedOr(Schema.Array(Schema.String)),
        )(claims["capabilities"]).pipe(Effect.mapError(() => invalid));
        return yield* agents.identify({
          agentId: session.agentId,
          userId: session.userId,
          only,
        });
      });

      const countUsers = sql<{ total: number }>`select count(*) as total from "user"`.pipe(
        Effect.map(([row]) => Number(row?.total ?? 0)),
        orUnavailable("Reading the users"),
      );

      const viewer: Auth["Service"]["viewer"] = Effect.fn("auth.viewer")(function* ({ headers }) {
        const found = yield* call(() => auth.session(headers)).pipe(
          orUnavailable("Reading the session"),
        );
        if (!found) return yield* new Unauthorized({ message: "Sign in first" });
        const { user, session } = found;
        const rows = yield* sql<{ organizationId: string; name: string; role: string }>`
            select m."organizationId", o.name, m.role from member m
            join organization o on o.id = m."organizationId"
            where m."userId" = ${user.id}
            order by m."organizationId" = ${session.activeOrganizationId ?? ""} desc, m."createdAt"
            limit 1`.pipe(orUnavailable("Reading the membership"));
        const [row] = rows;
        return {
          userId: user.id,
          name: user.name,
          email: user.email,
          sessionId: session.id,
          signedInAt: session.createdAt,
          membership: row && {
            organizationId: row.organizationId,
            organization: row.name,
            role: readRole(row.role),
          },
        };
      });

      return Auth.of({
        handle: Effect.fn("auth.handle")((request: Request) =>
          screenAuthRequest(request).pipe(
            Effect.andThen(call(() => auth.handler(request)).pipe(orUnavailable("Signing in"))),
          ),
        ),
        authorizationServerMetadata: Effect.fn("auth.metadata")(
          (request: Request) => call(() => auth.metadata(request)),
          orUnavailable("Reading the OAuth settings"),
        ),
        viewer,
        agent: Effect.fn("auth.agent")(function* ({ headers }) {
          const token = /^Bearer\s+(\S+)$/iu.exec(headers.get("authorization") ?? "")?.[1];
          if (!token) {
            return yield* new Unauthorized({ message: "Send an agent token as a bearer token" });
          }
          if (token.startsWith(TOKEN_PREFIX)) return yield* agents.fromToken({ token });
          const header = Option.liftThrowable(() =>
            JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8")),
          )();
          if (Option.isNone(header)) return yield* invalid;
          return yield* header.value?.typ === "agent+jwt"
            ? fromSignedToken(token)
            : fromAccessToken(token);
        }),
        needsSetup: countUsers.pipe(
          Effect.map((total) => total === 0),
          Effect.withSpan("auth.needs_setup"),
        ),
        setup: Effect.fn("auth.setup")(function* (input) {
          if (settings.setupToken !== undefined && input.setupToken !== settings.setupToken) {
            return yield* new Forbidden({ message: "The setup token is wrong" });
          }
          const now = yield* Clock.currentTimeMillis;
          const claimed = yield* sql`insert into al_claim (id, claimed_at)
            values ('setup', ${new Date(now)})
            on conflict (id) do update set claimed_at = excluded.claimed_at
              where al_claim.claimed_at < ${new Date(now - SETUP_CLAIM_MS)}
            returning id`.pipe(orUnavailable("Starting the setup"));
          if (claimed.length === 0 || (yield* countUsers) > 0) {
            return yield* new Conflict({ message: "Somebody set this server up already" });
          }
          return yield* Effect.gen(function* () {
            const signedUp = yield* call(() =>
              auth.signUpOwner({
                name: input.name,
                email: input.email,
                password: input.password,
              }),
            );
            const userId = signedUp.userId;
            const organization = yield* call(() =>
              auth.createOrganization({
                name: input.organization,
                slug: slugify(input.organization),
                userId,
              }),
            );
            yield* sql`update session set "activeOrganizationId" = ${organization.id}
              where "userId" = ${userId}`.pipe(orUnavailable("Saving the session"));
            return signedUp.headers;
          }).pipe(
            Effect.onError(() => sql`delete from al_claim where id = 'setup'`.pipe(Effect.ignore)),
            Effect.catchTag("AuthFailed", (error) =>
              Effect.gen(function* () {
                if (isAPIError(error.cause)) {
                  return yield* new InvalidRequest({ message: error.cause.message });
                }
                return yield* Effect.fail(error).pipe(orUnavailable("Creating the account"));
              }),
            ),
          );
        }),
        resetLink: Effect.fn("auth.reset_link")(function* ({ email }) {
          const [user] = yield* sql<{ id: string }>`select id from "user"
            where lower(email) = ${email.toLowerCase()}`.pipe(orUnavailable("Reading the user"));
          if (!user) return yield* new NotFound({ message: `Nobody has the address ${email}` });
          const token = randomToken();
          const now = yield* Clock.currentTimeMillis;
          yield* call(() =>
            auth.saveResetToken({
              token,
              userId: user.id,
              expiresAt: new Date(now + 60 * 60_000),
            }),
          ).pipe(orUnavailable("Creating the link"));
          const memberships = yield* sql<{ organizationId: string }>`select "organizationId"
            from member where "userId" = ${user.id}`.pipe(orUnavailable("Reading the user"));
          for (const { organizationId } of memberships) {
            yield* audit.record({
              organizationId,
              actor: operatorActor,
              action: "member.reset_link",
              target: email,
            });
          }
          return `${settings.baseUrl}/reset-password?token=${token}`;
        }),
        migrate: call(() => auth.migrate()).pipe(
          Effect.withSpan("auth.migrate"),
          orUnavailable("Creating the tables"),
        ),
      });
    });

  static readonly layer = (options: {
    readonly secret: string;
    readonly email: EmailSender | undefined;
    readonly socialProviders: BetterAuthOptions["socialProviders"];
  }) => Layer.effect(this, this.make(options));
}
