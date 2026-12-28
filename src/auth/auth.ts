import { agentAuth } from "@better-auth/agent-auth";
import { oauthProvider } from "@better-auth/oauth-provider";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import type { Dialect } from "kysely";

import type { EmailSender } from "../adapters/contracts.ts";
import { accessLayerSchema } from "./plugin.ts";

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
  readonly onMemberEvent: (event: MemberEvent) => Promise<void>;
}

/**
 * Endpoints that would go around the rules of access-layer. Its own API decides about agents and
 * grants with role checks and an audit entry, and shows invitation IDs to administrators only,
 * because an ID is enough to join.
 */
const disabledPaths = [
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
  "/organization/delete",
  "/organization/get-full-organization",
  "/organization/get-organization",
  "/organization/list-invitations",
  "/organization/list-user-invitations",
];

/** Signs the first user up without an invitation. The value never leaves this process. */
const setupNonce = crypto.randomUUID();
export const setupHeaders = () => new Headers({ [SETUP_HEADER]: setupNonce });

export const createAuth = (dependencies: AuthDependencies) => {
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

  return betterAuth({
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
              throw new APIError("BAD_REQUEST", {
                message: "Choose an agent for this client first",
              });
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
};

export type AccessLayerAuth = ReturnType<typeof createAuth>;
