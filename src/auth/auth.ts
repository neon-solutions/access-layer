import { agentAuth } from "@better-auth/agent-auth";
import { oauthProvider, oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { Schema } from "effect";
import type { JSONWebKeySet } from "jose";
import type { Dialect } from "kysely";

import type { EmailSender } from "../adapters/contracts.ts";
import { ConfirmationRequired, Forbidden, Unavailable } from "../api/errors.ts";
import { accessLayerSchema, oauthRequestOf } from "./plugin.ts";

/** Carries the ID of an invitation when somebody without an account signs up. */
export const INVITATION_HEADER = "x-access-layer-invitation";
const SETUP_HEADER = "x-access-layer-setup";

export interface MemberEvent {
  readonly organizationId: string;
  readonly actor: { readonly id: string; readonly name: string } | null;
  readonly action: string;
  readonly target: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

const Refusal = Schema.Union([ConfirmationRequired, Forbidden, Unavailable]);

export interface AuthDependencies {
  readonly baseUrl: string;
  readonly secret: string;
  readonly dialect: Dialect;
  readonly signups: "invited" | "open";
  readonly socialProviders: BetterAuthOptions["socialProviders"];
  readonly email: EmailSender | undefined;
  /** Whether an open invitation exists for this address. The ID is absent for social sign-ins. */
  readonly isInvited: (input: {
    readonly email: string;
    readonly invitationId: string | undefined;
  }) => Promise<boolean>;
  readonly firstOrganization: (userId: string) => Promise<string | null>;
  /** The agent that the user may sign a client in as, or null. */
  readonly permittedAgent: (input: {
    readonly userId: string;
    readonly agentId: string;
  }) => Promise<string | null>;
  readonly validCapability: (capability: string) => boolean;
  /** Whether the person confirmed a change of the team, or the answer that asks them to. */
  readonly confirmTeamChange: (input: {
    readonly headers: Headers;
    readonly path: keyof typeof TEAM_CHANGES;
    readonly body: unknown;
  }) => Promise<typeof Refusal.Type | undefined>;
  readonly onMemberEvent: (event: MemberEvent) => Promise<void>;
}

/**
 * Endpoints that would go around the rules of access-layer. Its own API decides about agents and
 * grants with role checks and an audit entry, and shows invitation IDs to administrators only,
 * because an ID is enough to join.
 */
const disabledPaths = [
  "/agent-configuration",
  "/agent/approve-capability",
  "/agent/ciba/authorize",
  "/agent/ciba/pending",
  "/agent/claim",
  "/agent/cleanup",
  "/agent/device/code",
  "/agent/get",
  "/agent/grant-capability",
  "/agent/introspect",
  "/agent/list",
  "/agent/request-capability",
  "/agent/revoke",
  "/agent/reactivate",
  "/agent/revoke-capability",
  "/agent/update",
  "/capability/batch-execute",
  "/capability/execute",
  "/capability/list",
  "/capability/describe",
  "/host/create",
  "/host/enroll",
  "/host/get",
  "/host/list",
  "/host/revoke",
  "/host/switch-account",
  "/host/update",
  "/admin/oauth2/create-client",
  "/admin/oauth2/resources",
  "/admin/oauth2/resources/:identifier",
  "/admin/oauth2/update-client",
  "/oauth2/client/rotate-keys",
  "/oauth2/client/rotate-secret",
  "/oauth2/create-client",
  "/oauth2/delete-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/update-client",
  "/oauth2/update-consent",
  "/organization/delete",
  "/organization/get-full-organization",
  "/organization/get-organization",
  "/organization/leave",
  "/organization/list-invitations",
  "/organization/list-user-invitations",
];

/** Endpoints that let somebody else make decisions, and their names in the audit log. */
export const TEAM_CHANGES = {
  "/organization/invite-member": "member.invite",
  "/organization/update-member-role": "member.role",
} as const;

const isTeamChange = (path: string): path is keyof typeof TEAM_CHANGES => path in TEAM_CHANGES;

/** Signs the first user up without an invitation. The value never leaves this process. */
const setupNonce = crypto.randomUUID();

/** The parts of Better Auth that access-layer uses. */
export interface AccessLayerAuth {
  readonly handler: (request: Request) => Promise<Response>;
  readonly metadata: (request: Request) => Promise<Response>;
  readonly signingKeys: () => Promise<JSONWebKeySet>;
  readonly session: (headers: Headers) => Promise<{
    readonly user: { readonly id: string; readonly name: string; readonly email: string };
    readonly session: {
      readonly id: string;
      readonly createdAt: Date;
      readonly activeOrganizationId?: string | null | undefined;
    };
  } | null>;
  readonly agentSession: (
    headers: Headers,
  ) => Promise<{ readonly agentId: string; readonly userId: string | null } | null>;
  /** The first user, who needs no invitation. The headers hold the session cookie. */
  readonly signUpOwner: (input: {
    readonly name: string;
    readonly email: string;
    readonly password: string;
  }) => Promise<{ readonly userId: string; readonly headers: Headers }>;
  readonly createOrganization: (input: {
    readonly name: string;
    readonly slug: string;
    readonly userId: string;
  }) => Promise<{ readonly id: string }>;
  readonly saveResetToken: (input: {
    readonly token: string;
    readonly userId: string;
    readonly expiresAt: Date;
  }) => Promise<void>;
  readonly migrate: () => Promise<void>;
  /** Resolves when Better Auth has started. It starts on its own. */
  readonly started: () => Promise<void>;
}

const hasField = <Name extends string>(
  value: unknown,
  name: Name,
): value is Record<Name, unknown> => typeof value === "object" && value !== null && name in value;

const chooseFirst = () =>
  new APIError("BAD_REQUEST", { message: "Choose an agent for this client first" });

export const createAuth = (dependencies: AuthDependencies): AccessLayerAuth => {
  const { baseUrl, email } = dependencies;
  const mcpResource = `${baseUrl}/mcp`;
  const memberEvent = (
    organizationId: string,
    actor: { id: string; name: string } | null | undefined,
    action: string,
    target: string,
    detail: Record<string, unknown> = {},
  ) =>
    dependencies.onMemberEvent({
      organizationId,
      actor: actor ? { id: actor.id, name: actor.name } : null,
      action,
      target,
      detail,
    });

  const auth = betterAuth({
    appName: "access-layer",
    baseURL: baseUrl,
    basePath: "/api/auth",
    secret: dependencies.secret,
    database: { dialect: dependencies.dialect, type: "postgres" },
    telemetry: { enabled: false },
    trustedOrigins: [baseUrl],
    disabledPaths,
    rateLimit: { enabled: true, storage: "database" },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      revokeSessionsOnPasswordReset: true,
      ...(email
        ? {
            sendResetPassword: async ({ user, url }) =>
              email.send({
                to: user.email,
                subject: "Reset your access-layer password",
                text: `Open this link to choose a new password:\n\n${url}\n\nIt works for one hour. If you did not ask for it, ignore this email.`,
              }),
          }
        : {}),
    },
    ...(dependencies.socialProviders ? { socialProviders: dependencies.socialProviders } : {}),
    hooks: {
      before: createAuthMiddleware(async (context) => {
        const { path, headers } = context;
        const body: unknown = context.body;
        if (headers && isTeamChange(path)) {
          const refusal = await dependencies.confirmTeamChange({ headers, path, body });
          if (refusal) {
            throw new APIError(
              refusal._tag === "Unavailable" ? "SERVICE_UNAVAILABLE" : "FORBIDDEN",
              Schema.encodeSync(Refusal)(refusal),
            );
          }
        }
        // `consent` with `accept: false` needs no agent.
        const finishes = path === "/oauth2/continue" || path === "/oauth2/consent";
        if (finishes && !(hasField(body, "accept") && body.accept === false)) {
          const session = await getSessionFromCtx(context);
          const chosenFor =
            session && "oauthRequest" in session.session ? session.session["oauthRequest"] : null;
          const request =
            hasField(body, "oauth_query") && typeof body.oauth_query === "string"
              ? oauthRequestOf(body.oauth_query)?.id
              : undefined;
          if (request === undefined || request !== chosenFor) throw chooseFirst();
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            if (dependencies.signups === "open") return;
            const headers = context?.headers;
            if (headers?.get(SETUP_HEADER) === setupNonce) return;
            const byPassword = context?.path === "/sign-up/email";
            const invitationId = headers?.get(INVITATION_HEADER) ?? undefined;
            // An identity provider proves the address. With a password, the link has to.
            const proven = byPassword ? invitationId !== undefined : user.emailVerified;
            const invited =
              proven &&
              (await dependencies.isInvited({
                email: user.email,
                invitationId: byPassword ? invitationId : undefined,
              }));
            if (!invited) {
              throw new APIError("FORBIDDEN", {
                message: "You need an invitation to join. Ask an administrator for a link.",
              });
            }
          },
        },
      },
      session: {
        create: {
          before: async (session) => ({
            data: {
              ...session,
              activeOrganizationId: await dependencies.firstOrganization(session.userId),
            },
          }),
        },
      },
    },
    plugins: [
      organization({
        disableOrganizationDeletion: true,
        // Its owner could invite anybody. The setup creates the first one without a session.
        allowUserToCreateOrganization: dependencies.signups === "open",
        // The link is the proof. Without email delivery, nobody could verify an address.
        requireEmailVerificationOnInvitation: false,
        cancelPendingInvitationsOnReInvite: true,
        invitationExpiresIn: 7 * 24 * 60 * 60,
        ...(email
          ? {
              sendInvitationEmail: async ({ id, email: to, organization: org, inviter }) =>
                email.send({
                  to,
                  subject: `Join ${org.name} on access-layer`,
                  text: `${inviter.user.name} invited you to ${org.name}.\n\n${baseUrl}/invite/${id}\n\nThe link works for 7 days.`,
                }),
            }
          : {}),
        organizationHooks: {
          afterCreateOrganization: async ({ organization: org, user }) =>
            memberEvent(org.id, user, "organization.create", org.name),
          afterUpdateOrganization: async ({ organization: org, user }) => {
            if (org) await memberEvent(org.id, user, "organization.update", org.name);
          },
          afterCreateInvitation: async ({ invitation, inviter, organization: org }) =>
            memberEvent(org.id, inviter, "member.invite", invitation.email, {
              role: invitation.role,
            }),
          afterCancelInvitation: async ({ invitation, cancelledBy, organization: org }) =>
            memberEvent(org.id, cancelledBy, "member.cancel_invite", invitation.email),
          afterAcceptInvitation: async ({ member, user, organization: org }) =>
            memberEvent(org.id, user, "member.join", user.email, { role: member.role }),
          afterRemoveMember: async ({ member, user, organization: org }) =>
            memberEvent(org.id, null, "member.remove", user.email, { role: member.role }),
          afterUpdateMemberRole: async ({ member, previousRole, user, organization: org }) =>
            memberEvent(org.id, null, "member.role", user.email, {
              from: previousRole,
              to: member.role,
            }),
        },
      }),
      jwt({ jwks: { keyPairConfig: { alg: "EdDSA", crv: "Ed25519" } } }),
      oauthProvider({
        loginPage: `${baseUrl}/sign-in`,
        consentPage: `${baseUrl}/connect`,
        postLogin: {
          page: `${baseUrl}/connect`,
          // The page always asks which agent the client becomes.
          shouldRedirect: ({ isContinuation }) => !isContinuation,
          consentReferenceId: async ({ user, session }) => {
            const agentId =
              session && "oauthAgentId" in session ? session["oauthAgentId"] : undefined;
            const agent =
              user && typeof agentId === "string"
                ? await dependencies.permittedAgent({ userId: user.id, agentId })
                : null;
            if (!agent) {
              throw chooseFirst();
            }
            return agent;
          },
        },
        customAccessTokenClaims: ({ referenceId }) => ({ agent_id: referenceId }),
        scopes: ["mcp", "offline_access"],
        resources: [mcpResource],
        clientRegistrationDefaultResources: [mcpResource],
        // MCP clients register themselves. A client gets nothing before a user picks an agent.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Desktop clients come back to http://localhost and rarely say that they are native.
        clientRegistrationDefaultApplicationType: "infer",
        accessTokenExpiresIn: 60 * 60,
        silenceWarnings: { oauthAuthServerConfig: true, openidConfig: true },
      }),
      agentAuth({
        providerName: "access-layer",
        providerDescription: "Secrets and MCP tools with scoped, temporary, audited access",
        modes: ["delegated"],
        approvalMethods: ["device_authorization"],
        deviceAuthorizationPage: `${baseUrl}/approve`,
        // Anybody may ask. Nothing works until a member approves the agent.
        allowDynamicHostRegistration: true,
        defaultHostCapabilities: [],
        validateCapabilities: (capabilities) => capabilities.every(dependencies.validCapability),
        // Grants expire, and administrators revoke agents. An idle agent stays connected.
        agentSessionTTL: 0,
        agentMaxLifetime: 0,
      }),
      // Last, because its columns refer to the tables of the plugins above.
      accessLayerSchema(),
    ],
  });

  return {
    handler: (request) => auth.handler(request),
    metadata: oauthProviderAuthServerMetadata(auth),
    signingKeys: () => auth.api.getJwks(),
    session: (headers) => auth.api.getSession({ headers }),
    agentSession: (headers) => auth.api.getAgentSession({ headers }),
    signUpOwner: async (body) => {
      const { response, headers } = await auth.api.signUpEmail({
        body,
        headers: new Headers({ [SETUP_HEADER]: setupNonce }),
        returnHeaders: true,
      });
      return { userId: response.user.id, headers };
    },
    createOrganization: (body) => auth.api.createOrganization({ body }),
    saveResetToken: async ({ token, userId, expiresAt }) => {
      const { internalAdapter } = await auth.$context;
      await internalAdapter.createVerificationValue({
        identifier: `reset-password:${token}`,
        value: userId,
        expiresAt,
      });
    },
    started: async () => {
      await auth.$context;
    },
    migrate: async () => {
      const { runMigrations } = await getMigrations(auth.options, { throwOnUnsafe: true });
      await runMigrations();
    },
  };
};
