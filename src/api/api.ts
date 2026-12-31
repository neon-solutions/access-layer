import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";

import {
  ApprovalPending,
  Conflict,
  Forbidden,
  InvalidRequest,
  NotFound,
  SecretExpired,
  Unavailable,
  UpstreamError,
} from "./errors.ts";
import { AgentCredential, ReadableErrors, UserSession } from "./middleware.ts";
import {
  AccessRequest,
  Agent,
  AgentAccess,
  AgentClaim,
  AgentDetail,
  AgentToken,
  Approval,
  ApprovalStatus,
  AuditEntry,
  Capability,
  CreateProject,
  CreateSecret,
  CreateServer,
  FullAccess,
  Grant,
  McpServer,
  Minutes,
  Name,
  NewGrant,
  NewGrants,
  NewPasskey,
  Note,
  Overview,
  PassedOnAccess,
  Passkey,
  PasskeySetup,
  Project,
  Reason,
  RequestAnswer,
  Role,
  Secret,
  SetupStatus,
  UpdateSecret,
  UpdateServer,
  Decision,
} from "./schema.ts";

const Done = HttpApiSchema.NoContent;
const byId = { id: Schema.String };
const secretParams = { project: Schema.String, name: Schema.String };
const WaitSeconds = Schema.optionalKey(
  Schema.NumberFromString.check(Schema.isBetween({ minimum: 0, maximum: 55 })),
);

export const Invitation = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  organization: Schema.String,
  inviter: Schema.String,
  role: Role,
  expiresAt: Schema.String,
  hasAccount: Schema.Boolean,
});
export type Invitation = typeof Invitation.Type;

export const Viewer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  organization: Schema.NullOr(
    Schema.Struct({ id: Schema.String, name: Schema.String, role: Role }),
  ),
});
export type Viewer = typeof Viewer.Type;

export const Member = Schema.Struct({
  id: Schema.String,
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  role: Role,
  joinedAt: Schema.String,
});
export type Member = typeof Member.Type;

export const PendingInvitation = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  role: Role,
  expiresAt: Schema.String,
  url: Schema.String,
});
export type PendingInvitation = typeof PendingInvitation.Type;

export const AuditVerification = Schema.Struct({
  valid: Schema.Boolean,
  entries: Schema.Number,
  brokenAt: Schema.NullOr(Schema.Number),
});
export type AuditVerification = typeof AuditVerification.Type;

export const SetupInput = Schema.Struct({
  name: Name,
  email: Schema.String.check(
    Schema.isMaxLength(254),
    Schema.isPattern(/^[^\s@]+@[^\s@]+$/u, { message: "Enter an email address" }),
  ),
  password: Schema.String.check(
    Schema.isMinLength(10, { message: "Use at least 10 characters" }),
    Schema.isMaxLength(128),
  ),
  organization: Name,
  setupToken: Schema.optionalKey(Schema.String),
});

class SetupGroup extends HttpApiGroup.make("setup")
  .add(
    HttpApiEndpoint.get("status", "/setup", { success: SetupStatus, error: Unavailable }),
    HttpApiEndpoint.post("start", "/setup", {
      payload: SetupInput,
      success: Done,
      error: [Conflict, Forbidden, Unavailable],
    }),
    HttpApiEndpoint.get("invitation", "/invitations/:id", {
      params: byId,
      success: Invitation,
      error: [NotFound, Unavailable],
    }),
  )
  .annotateMerge(OpenApi.annotations({ description: "First start and invitations" })) {}

class AccountGroup extends HttpApiGroup.make("account")
  .add(
    HttpApiEndpoint.get("me", "/me", { success: Viewer }),
    HttpApiEndpoint.get("overview", "/overview", { success: Overview, error: Unavailable }),
    HttpApiEndpoint.get("passkeys", "/passkeys", {
      success: Schema.Array(Passkey),
      error: Unavailable,
    }),
    HttpApiEndpoint.post("startPasskey", "/passkeys/setup", {
      success: PasskeySetup,
      error: Unavailable,
    }),
    HttpApiEndpoint.post("addPasskey", "/passkeys", {
      payload: NewPasskey,
      success: Passkey,
      error: Unavailable,
    }),
    HttpApiEndpoint.delete("removePasskey", "/passkeys/:id", {
      params: byId,
      success: Done,
      error: [NotFound, Unavailable],
    }),
  )
  .middleware(UserSession) {}

class VaultGroup extends HttpApiGroup.make("vault")
  .add(
    HttpApiEndpoint.get("projects", "/projects", {
      success: Schema.Array(Project),
      error: Unavailable,
    }),
    HttpApiEndpoint.post("createProject", "/projects", {
      payload: CreateProject,
      success: Project,
      error: [Conflict, Unavailable],
    }),
    HttpApiEndpoint.patch("updateProject", "/projects/:slug", {
      params: { slug: Schema.String },
      payload: Schema.Struct({
        name: Schema.optionalKey(Name),
        note: Schema.optionalKey(Note),
      }),
      success: Project,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.delete("removeProject", "/projects/:slug", {
      params: { slug: Schema.String },
      success: Done,
      error: [NotFound, Conflict, Unavailable],
    }),
    HttpApiEndpoint.get("secrets", "/secrets", {
      success: Schema.Array(Secret),
      error: Unavailable,
    }),
    HttpApiEndpoint.post("createSecret", "/secrets", {
      payload: CreateSecret,
      success: Secret,
      error: [Conflict, NotFound, Unavailable],
    }),
    HttpApiEndpoint.patch("updateSecret", "/secrets/:project/:name", {
      params: secretParams,
      payload: UpdateSecret,
      success: Secret,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("revealSecret", "/secrets/:project/:name/reveal", {
      params: secretParams,
      success: Schema.Struct({ value: Schema.String }),
      error: [NotFound, SecretExpired, Unavailable],
    }),
    HttpApiEndpoint.delete("removeSecret", "/secrets/:project/:name", {
      params: secretParams,
      success: Done,
      error: [NotFound, Conflict, Unavailable],
    }),
  )
  .middleware(UserSession) {}

class ServersGroup extends HttpApiGroup.make("servers")
  .add(
    HttpApiEndpoint.get("list", "/", { success: Schema.Array(McpServer), error: Unavailable }),
    HttpApiEndpoint.get("get", "/:id", {
      params: byId,
      success: McpServer,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("create", "/", {
      payload: CreateServer,
      success: McpServer,
      error: [Conflict, Unavailable],
    }),
    HttpApiEndpoint.patch("update", "/:id", {
      params: byId,
      payload: UpdateServer,
      success: McpServer,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: byId,
      success: Done,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("check", "/:id/check", {
      params: byId,
      success: McpServer,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("connect", "/:id/connect", {
      params: byId,
      success: Schema.Struct({ url: Schema.String }),
      error: [NotFound, UpstreamError, Unavailable],
    }),
    HttpApiEndpoint.post("disconnect", "/:id/disconnect", {
      params: byId,
      success: McpServer,
      error: [NotFound, Unavailable],
    }),
  )
  .middleware(UserSession)
  .prefix("/servers") {}

const NewAgent = Schema.Struct({
  name: Name,
  description: Schema.optionalKey(Reason),
  /** Without it, the agent stays until somebody deletes it. */
  expiresInMinutes: Schema.optionalKey(Minutes),
});

class AgentsGroup extends HttpApiGroup.make("agents")
  .add(
    HttpApiEndpoint.get("list", "/agents", { success: Schema.Array(Agent), error: Unavailable }),
    HttpApiEndpoint.post("create", "/agents", {
      payload: NewAgent,
      success: Agent,
      error: Unavailable,
    }),
    HttpApiEndpoint.get("get", "/agents/:id", {
      params: byId,
      success: AgentDetail,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.patch("update", "/agents/:id", {
      params: byId,
      payload: Schema.Struct({
        name: Schema.optionalKey(NewAgent.fields.name),
        description: NewAgent.fields.description,
      }),
      success: Agent,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.delete("remove", "/agents/:id", {
      params: byId,
      success: Done,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("createToken", "/agents/:id/tokens", {
      params: byId,
      payload: Schema.Struct({
        name: Name,
        expiresInDays: Schema.optionalKey(
          Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 3650 })),
        ),
      }),
      success: Schema.Struct({ ...AgentToken.fields, token: Schema.String }),
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.delete("revokeToken", "/agents/:id/tokens/:tokenId", {
      params: { id: Schema.String, tokenId: Schema.String },
      success: Done,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("grant", "/agents/:id/grants", {
      params: byId,
      payload: NewGrant,
      success: Grant,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("grantMany", "/agents/:id/grants/batch", {
      params: byId,
      payload: NewGrants,
      success: Schema.Array(Grant),
      error: [NotFound, Unavailable],
    }),
    /** Replaces all grants for tools and secrets, so that no narrower one asks or limits. */
    HttpApiEndpoint.post("grantEverything", "/agents/:id/grants/everything", {
      params: byId,
      payload: FullAccess,
      success: Schema.Array(Grant),
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.delete("revokeGrant", "/agents/:id/grants/:grantId", {
      params: { id: Schema.String, grantId: Schema.String },
      success: Schema.Struct({ stillAllowedBy: Schema.Array(Schema.String) }),
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.get("claim", "/claims/:agentId", {
      params: { agentId: Schema.String },
      query: { code: Schema.String },
      success: AgentClaim,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("decideClaim", "/claims/:agentId", {
      params: { agentId: Schema.String },
      payload: Schema.Struct({
        code: Schema.String,
        decision: Decision,
        name: Schema.optionalKey(Name),
        expiresInMinutes: NewAgent.fields.expiresInMinutes,
      }),
      success: Done,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("chooseForClient", "/oauth/agent", {
      payload: Schema.Struct({
        agentId: Schema.String,
        /** The query of the page, which names the sign-in that the choice is for. */
        oauthQuery: Schema.String,
      }),
      success: Done,
      error: [InvalidRequest, NotFound, Unavailable],
    }),
  )
  .middleware(UserSession) {}

class AccessGroup extends HttpApiGroup.make("access")
  .add(
    HttpApiEndpoint.get("requests", "/requests", {
      success: Schema.Array(AccessRequest),
      error: Unavailable,
    }),
    HttpApiEndpoint.post("decideRequest", "/requests/:id", {
      params: byId,
      payload: RequestAnswer,
      success: Done,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.get("approvals", "/approvals", {
      query: { status: Schema.optionalKey(Schema.Literals(["pending", "all"])) },
      success: Schema.Array(Approval),
      error: Unavailable,
    }),
    HttpApiEndpoint.get("approval", "/approvals/:id", {
      params: byId,
      success: Approval,
      error: [NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("decideApproval", "/approvals/:id", {
      params: byId,
      payload: Schema.Struct({
        decision: Decision,
        reason: Schema.optionalKey(Reason),
        /** Also lets the agent repeat this capability without asking for this long. */
        allowForMinutes: Schema.optionalKey(Minutes),
      }),
      success: Approval,
      error: [NotFound, Unavailable],
    }),
  )
  .middleware(UserSession) {}

class TeamGroup extends HttpApiGroup.make("team")
  .add(
    HttpApiEndpoint.get("members", "/members", {
      success: Schema.Array(Member),
      error: Unavailable,
    }),
    HttpApiEndpoint.get("invitations", "/invitations", {
      success: Schema.Array(PendingInvitation),
      error: Unavailable,
    }),
  )
  .middleware(UserSession) {}

const auditFilters = {
  action: Schema.optionalKey(Schema.String),
  actorId: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
};

class AuditGroup extends HttpApiGroup.make("audit")
  .add(
    HttpApiEndpoint.get("list", "/", {
      query: {
        ...auditFilters,
        before: Schema.optionalKey(Schema.NumberFromString),
        limit: Schema.optionalKey(
          Schema.NumberFromString.check(
            Schema.isInt(),
            Schema.isBetween({ minimum: 1, maximum: 1000 }),
          ),
        ),
      },
      success: Schema.Array(AuditEntry),
      error: Unavailable,
    }),
    HttpApiEndpoint.get("verify", "/verify", { success: AuditVerification, error: Unavailable }),
  )
  .middleware(UserSession)
  .prefix("/audit") {}

/** What agents call, usually through the CLI. */
class AgentGroup extends HttpApiGroup.make("agent")
  .add(
    HttpApiEndpoint.get("access", "/access", { success: AgentAccess, error: Unavailable }),
    HttpApiEndpoint.get("readSecret", "/secrets/:project/:name", {
      params: secretParams,
      query: { waitSeconds: WaitSeconds },
      success: Schema.Struct({ ...Secret.fields, value: Schema.String }),
      error: [ApprovalPending, Forbidden, NotFound, SecretExpired, Unavailable],
    }),
    HttpApiEndpoint.put("writeSecret", "/secrets/:project/:name", {
      params: secretParams,
      query: { waitSeconds: WaitSeconds },
      payload: UpdateSecret,
      success: Secret,
      error: [ApprovalPending, Conflict, Forbidden, NotFound, Unavailable],
    }),
    HttpApiEndpoint.post("callTool", "/tools/:server/:tool", {
      params: { server: Schema.String, tool: Schema.String },
      query: { waitSeconds: WaitSeconds },
      payload: Schema.Struct({
        arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
      }),
      success: Schema.Struct({ result: Schema.Json }),
      error: [ApprovalPending, Forbidden, UpstreamError, Unavailable],
    }),
    HttpApiEndpoint.post("request", "/requests", {
      payload: Schema.Struct({
        capabilities: Schema.NonEmptyArray(Capability).check(Schema.isMaxLength(20)),
        reason: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
        expiresInMinutes: Schema.optionalKey(Minutes),
      }),
      success: Schema.Array(AccessRequest),
      error: Unavailable,
    }),
    HttpApiEndpoint.post("grant", "/grants", {
      query: { waitSeconds: WaitSeconds },
      payload: PassedOnAccess,
      success: Schema.Array(Grant),
      error: [ApprovalPending, Forbidden, NotFound, Unavailable],
    }),
    HttpApiEndpoint.get("approval", "/approvals/:id", {
      params: byId,
      success: Schema.Struct({ status: ApprovalStatus }),
      error: [NotFound, Unavailable],
    }),
  )
  .middleware(AgentCredential)
  .prefix("/agent") {}

export const API_PREFIX = "/api/v1";

/** The REST API. People sign in with a session cookie, and agents send a bearer token. */
export class AccessLayerApi extends HttpApi.make("access-layer")
  .add(SetupGroup)
  .add(AccountGroup)
  .add(VaultGroup)
  .add(ServersGroup)
  .add(AgentsGroup)
  .add(AccessGroup)
  .add(TeamGroup)
  .add(AuditGroup)
  .add(AgentGroup)
  .middleware(ReadableErrors)
  .prefix(API_PREFIX)
  // A misspelled field, such as the expiry of a grant, must not go unnoticed.
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotateMerge(OpenApi.annotations({ title: "access-layer" })) {}
