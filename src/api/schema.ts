import { Schema } from "effect";

import { parseInstant } from "../core/time.ts";

/** Lists load these texts for every entry, so none of them can be long. */
export const Name = Schema.NonEmptyString.check(Schema.isMaxLength(80));
export const Reason = Schema.String.check(Schema.isMaxLength(1000));
export const Note = Schema.String.check(Schema.isMaxLength(4000));
const Setting = Schema.String.check(Schema.isMaxLength(4000));
/** For records, because a check on the keys drops the entries that fail it. */
const isShort = Schema.makeFilter((value: object) =>
  JSON.stringify(value).length <= 10_000 ? undefined : "Use at most 10000 characters",
);

/** Names used in capabilities, so no dots, slashes or wildcards. */
export const SecretName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, {
    message: "Use up to 128 letters, digits and underscores, starting with a letter or underscore",
  }),
);

export const ServerSlug = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,47}$/u, {
    message: "Use lowercase letters, digits, dashes and underscores, starting with a letter",
  }),
);

export const ProjectSlug = ServerSlug;

/** A secret in a project, such as `billing/STRIPE_KEY`. */
export const SecretPath = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,47}\/[A-Za-z_][A-Za-z0-9_]{0,127}$/u, {
    message: "Expected project/NAME",
  }),
);

export const MAX_CAPABILITY = 300;

/**
 * `secrets.read.<project>.<NAME>`, `secrets.write.<project>.<NAME>` or `tools.<server>.<tool>`.
 * The last segment may be `*`. `secrets.read.*` covers every project, and `tools.*` every server.
 * An agent with `agents.grant` can pass its own access on to other agents.
 */
export const Capability = Schema.String.check(
  Schema.isPattern(
    /^(?:secrets\.(?:read|write)\.(?:\*|[a-z][a-z0-9_-]*\.(?:\*|[A-Za-z_][A-Za-z0-9_]*))|tools\.(?:\*|[a-z][a-z0-9_-]*\.(?:\*|[^\s*]+))|agents\.grant)$/u,
    {
      message:
        "Expected secrets.read.<project>.<NAME>, secrets.write.<project>.<NAME>, tools.<server>.<tool> or agents.grant",
    },
  ),
  Schema.isMaxLength(MAX_CAPABILITY),
);

const Primitive = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);

/** A misspelled limit must not become a grant without one. */
const strict = { parseOptions: { onExcessProperty: "error" } } as const;

/** Agent Auth constraint operators, applied to top-level arguments. */
export const Constraints = Schema.Record(
  Schema.String,
  Schema.Union([
    Primitive,
    Schema.Struct({
      eq: Schema.optionalKey(Primitive),
      min: Schema.optionalKey(Schema.Number),
      max: Schema.optionalKey(Schema.Number),
      in: Schema.optionalKey(Schema.Array(Primitive)),
      not_in: Schema.optionalKey(Schema.Array(Primitive)),
    })
      .check(Schema.isMinProperties(1))
      .annotate(strict),
  ]),
).check(isShort);
export type Constraints = typeof Constraints.Type;

export const Role = Schema.Literals(["owner", "admin", "member"]);
export type Role = typeof Role.Type;

export const Decision = Schema.Literals(["approve", "deny"]);

export const ApprovalMode = Schema.Literals(["auto", "required"]);
export type ApprovalMode = typeof ApprovalMode.Type;

const Timestamp = Schema.String;
const NullableTimestamp = Schema.NullOr(Timestamp);

export const SetupStatus = Schema.Struct({
  needsSetup: Schema.Boolean,
  setupTokenRequired: Schema.Boolean,
  signups: Schema.Literals(["open", "invited"]),
  emailDelivery: Schema.Boolean,
  socialProviders: Schema.Array(Schema.String),
  /** Whether people can confirm their decisions with a passkey. */
  passkeys: Schema.Boolean,
  baseUrl: Schema.String,
});
export type SetupStatus = typeof SetupStatus.Type;

/** The header with a `PasskeyProof` as JSON. */
export const CONFIRMATION_HEADER = "x-access-layer-confirmation";

/** Ed25519, ES256 and RS256, as numbers of the COSE registry. */
export const PASSKEY_ALGORITHMS = [-8, -7, -257];

const PasskeyReference = Schema.Struct({
  type: Schema.Literal("public-key"),
  id: Schema.String,
  transports: Schema.Array(Schema.String),
});

/** For `PublicKeyCredential.parseRequestOptionsFromJSON` in the browser. */
export const PasskeyRequest = Schema.Struct({
  challenge: Schema.String,
  rpId: Schema.String,
  userVerification: Schema.Literal("required"),
  allowCredentials: Schema.Array(PasskeyReference),
});
export type PasskeyRequest = typeof PasskeyRequest.Type;

/** For `PublicKeyCredential.parseCreationOptionsFromJSON` in the browser. */
export const PasskeySetup = Schema.Struct({
  challenge: Schema.String,
  rp: Schema.Struct({ id: Schema.String, name: Schema.String }),
  user: Schema.Struct({ id: Schema.String, name: Schema.String, displayName: Schema.String }),
  pubKeyCredParams: Schema.Array(
    Schema.Struct({ type: Schema.Literal("public-key"), alg: Schema.Number }),
  ),
  excludeCredentials: Schema.Array(PasskeyReference),
  authenticatorSelection: Schema.Struct({
    residentKey: Schema.Literal("preferred"),
    userVerification: Schema.Literal("required"),
  }),
});
export type PasskeySetup = typeof PasskeySetup.Type;

const Base64Url = Schema.String.check(
  Schema.isPattern(/^[\w-]+$/u, { message: "Expected base64url" }),
  Schema.isMaxLength(20_000),
);

/** WebAuthn allows 1,023 bytes for the ID of a passkey. */
export const MAX_PASSKEY_ID = 1364;
const PasskeyId = Base64Url.check(Schema.isMaxLength(MAX_PASSKEY_ID));

/** What a passkey signed, in base64url. */
export const PasskeyProof = Schema.Struct({
  id: PasskeyId,
  clientDataJSON: Base64Url,
  authenticatorData: Base64Url,
  signature: Base64Url,
});
export type PasskeyProof = typeof PasskeyProof.Type;

export const NewPasskey = Schema.Struct({
  name: Name,
  id: PasskeyId,
  clientDataJSON: Base64Url,
  attestationObject: Base64Url,
  transports: Schema.Array(Schema.String.check(Schema.isMaxLength(40))).check(
    Schema.isMaxLength(10),
  ),
});
export type NewPasskey = typeof NewPasskey.Type;

export const Passkey = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Timestamp,
  lastUsedAt: NullableTimestamp,
});
export type Passkey = typeof Passkey.Type;

export const Project = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  note: Schema.String,
  secrets: Schema.Number,
  createdAt: Timestamp,
});
export type Project = typeof Project.Type;

export const CreateProject = Schema.Struct({
  slug: ProjectSlug,
  name: Name,
  note: Schema.optionalKey(Note),
});
export type CreateProject = typeof CreateProject.Type;

export const Tag = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,39}$/u, {
    message: "Use up to 40 letters, digits, spaces, dots, colons, dashes and underscores",
  }),
);

/** An ISO 8601 time with a time zone. */
export const Instant = Schema.String.check(
  Schema.makeFilter((value: string) =>
    Number.isNaN(parseInstant(value)) ? "Expected a time such as 2027-01-31T00:00:00Z" : undefined,
  ),
);

/** What people write down about a secret. Agents that may use the secret see all of it. */
const secretContext = {
  /** What it is for, where it comes from, how to renew it. */
  note: Schema.String,
  tags: Schema.Array(Schema.String),
  /** When the credential stops working. access-layer stops handing it out at that time. */
  expiresAt: NullableTimestamp,
};

export const Secret = Schema.Struct({
  id: Schema.String,
  project: Schema.String,
  name: Schema.String,
  ...secretContext,
  version: Schema.Number,
  usedBy: Schema.Array(Schema.String),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Secret = typeof Secret.Type;

const secretChanges = {
  note: Schema.optionalKey(Note),
  tags: Schema.optionalKey(Schema.Array(Tag).check(Schema.isMaxLength(20))),
  /** `null` removes the expiry. */
  expiresAt: Schema.optionalKey(Schema.NullOr(Instant)),
};

const SecretValue = Schema.NonEmptyString.check(Schema.isMaxLength(64 * 1024));

export const CreateSecret = Schema.Struct({
  project: Schema.optionalKey(ProjectSlug),
  name: SecretName,
  value: SecretValue,
  ...secretChanges,
});
export type CreateSecret = typeof CreateSecret.Type;

/** Without a value, only the details change. */
export const UpdateSecret = Schema.Struct({
  value: Schema.optionalKey(SecretValue),
  ...secretChanges,
});
export type UpdateSecret = typeof UpdateSecret.Type;

export const ServerAuth = Schema.Literals(["none", "headers", "oauth"]);
export type ServerAuth = typeof ServerAuth.Type;

export const ServerStatus = Schema.Literals(["unknown", "connected", "needs_auth", "error"]);
export type ServerStatus = typeof ServerStatus.Type;

export const ServerTool = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  readOnly: Schema.optionalKey(Schema.Boolean),
  /** Only in the answer for one server, because the schemas of all servers are large. */
  inputSchema: Schema.optionalKey(Schema.Json),
});
export type ServerTool = typeof ServerTool.Type;

export const OAuthClientConfig = Schema.Struct({
  /** A pre-registered client. Without one, access-layer registers itself dynamically. */
  clientId: Schema.optionalKey(Setting),
  /** The vault secret that holds the client secret. */
  clientSecret: Schema.optionalKey(SecretPath),
  scope: Schema.optionalKey(Setting),
});
export type OAuthClientConfig = typeof OAuthClientConfig.Type;

export const McpServer = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  url: Schema.String,
  auth: ServerAuth,
  headers: Schema.Record(Schema.String, Schema.String),
  oauth: OAuthClientConfig,
  enabled: Schema.Boolean,
  status: ServerStatus,
  statusMessage: Schema.NullOr(Schema.String),
  checkedAt: NullableTimestamp,
  credentialExpiresAt: NullableTimestamp,
  tools: Schema.Array(ServerTool),
  createdAt: Timestamp,
});
export type McpServer = typeof McpServer.Type;

const HttpUrl = Schema.String.check(
  Schema.isPattern(/^https?:\/\/\S+$/u, { message: "Enter an http(s) URL" }),
  Schema.isMaxLength(4000),
);

const Headers = Schema.Record(Schema.String, Schema.String).check(isShort);

export const CreateServer = Schema.Struct({
  slug: ServerSlug,
  name: Name,
  url: HttpUrl,
  auth: ServerAuth,
  headers: Schema.optionalKey(Headers),
  oauth: Schema.optionalKey(OAuthClientConfig),
});
export type CreateServer = typeof CreateServer.Type;

export const UpdateServer = Schema.Struct({
  name: Schema.optionalKey(Name),
  url: Schema.optionalKey(HttpUrl),
  auth: Schema.optionalKey(ServerAuth),
  headers: Schema.optionalKey(Headers),
  oauth: Schema.optionalKey(OAuthClientConfig),
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type UpdateServer = typeof UpdateServer.Type;

export const Grant = Schema.Struct({
  id: Schema.String,
  capability: Schema.String,
  approval: ApprovalMode,
  constraints: Schema.NullOr(Constraints),
  status: Schema.Literals(["active", "expired", "pending", "denied", "revoked"]),
  reason: Schema.NullOr(Schema.String),
  grantedBy: Schema.NullOr(Schema.String),
  expiresAt: NullableTimestamp,
  createdAt: Timestamp,
});
export type Grant = typeof Grant.Type;

export const AgentToken = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  prefix: Schema.String,
  createdBy: Schema.String,
  createdAt: Timestamp,
  expiresAt: NullableTimestamp,
  lastUsedAt: NullableTimestamp,
});
export type AgentToken = typeof AgentToken.Type;

export const Agent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  ownerId: Schema.NullOr(Schema.String),
  ownerName: Schema.NullOr(Schema.String),
  /** Whether the agent signs requests with its own key pair (Agent Auth). */
  keypair: Schema.Boolean,
  lastUsedAt: NullableTimestamp,
  createdAt: Timestamp,
  /** The agent loses its credentials and its access then. */
  expiresAt: NullableTimestamp,
  activeGrants: Schema.Number,
});
export type Agent = typeof Agent.Type;

export const AgentDetail = Schema.Struct({
  ...Agent.fields,
  grants: Schema.Array(Grant),
  tokens: Schema.Array(AgentToken),
});
export type AgentDetail = typeof AgentDetail.Type;

/** At most a year. */
export const Minutes = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(525_600),
);

export const NewGrant = Schema.Struct({
  capability: Capability,
  approval: Schema.optionalKey(ApprovalMode),
  constraints: Schema.optionalKey(Constraints),
  expiresInMinutes: Schema.optionalKey(Minutes),
  reason: Schema.optionalKey(Reason),
});
export type NewGrant = typeof NewGrant.Type;

/** One transaction holds the audit log of the organization while it saves all of them. */
export const MAX_GRANTS = 100;

/** The same access to several things. A person confirms it once. */
export const NewGrants = Schema.Struct({
  capabilities: Schema.NonEmptyArray(Capability).check(Schema.isMaxLength(MAX_GRANTS)),
  approval: Schema.optionalKey(ApprovalMode),
  expiresInMinutes: Schema.optionalKey(Minutes),
  reason: Schema.optionalKey(Reason),
});

/** Every tool and secret, also the ones that somebody adds later. */
export const EVERYTHING = ["tools.*", "secrets.read.*", "secrets.write.*"] as const;

export const FullAccess = Schema.Struct({
  approval: Schema.optionalKey(ApprovalMode),
  reason: Schema.optionalKey(Reason),
});

/** What an agent passes on to another agent. */
export const PassedOnAccess = Schema.Struct({
  /** The name of the other agent. An agent that registered itself can have a longer one. */
  agent: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  capabilities: Schema.NonEmptyArray(Capability).check(Schema.isMaxLength(20)),
  approval: Schema.optionalKey(ApprovalMode),
  expiresInMinutes: Schema.optionalKey(Minutes),
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
});
export type PassedOnAccess = typeof PassedOnAccess.Type;

export const AccessRequest = Schema.Struct({
  id: Schema.String,
  agentId: Schema.String,
  agentName: Schema.String,
  capability: Schema.String,
  constraints: Schema.NullOr(Constraints),
  reason: Schema.NullOr(Schema.String),
  /** How long the agent wants the access for. */
  expiresInMinutes: Schema.NullOr(Schema.Number),
  createdAt: Timestamp,
});
export type AccessRequest = typeof AccessRequest.Type;

export const RequestAnswer = Schema.Struct({
  decision: Decision,
  approval: Schema.optionalKey(ApprovalMode),
  constraints: Schema.optionalKey(Constraints),
  /** `null` lasts until somebody revokes it. Leave it out to grant what the agent asked for. */
  expiresInMinutes: Schema.optionalKey(Schema.NullOr(Minutes)),
}).annotate(strict);

export const ApprovalStatus = Schema.Literals(["pending", "approved", "denied", "used", "expired"]);
export type ApprovalStatus = typeof ApprovalStatus.Type;

export const Approval = Schema.Struct({
  id: Schema.String,
  agentId: Schema.String,
  agentName: Schema.String,
  capability: Schema.String,
  arguments: Schema.Json,
  status: ApprovalStatus,
  decidedBy: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  decidedAt: NullableTimestamp,
  expiresAt: Timestamp,
});
export type Approval = typeof Approval.Type;

export const AuditEntry = Schema.Struct({
  seq: Schema.Number,
  at: Timestamp,
  actorType: Schema.Literals(["user", "agent", "system"]),
  actorId: Schema.NullOr(Schema.String),
  actorName: Schema.String,
  action: Schema.String,
  target: Schema.String,
  outcome: Schema.Literals(["ok", "denied", "error", "pending"]),
  detail: Schema.Json,
  hash: Schema.String,
});
export type AuditEntry = typeof AuditEntry.Type;

export const Overview = Schema.Struct({
  secrets: Schema.Number,
  /** Secrets that expired or expire within 14 days. */
  secretsExpiring: Schema.Number,
  servers: Schema.Number,
  serversNeedingAttention: Schema.Number,
  agents: Schema.Number,
  members: Schema.Number,
  pendingApprovals: Schema.Number,
  pendingRequests: Schema.Number,
  callsLastDay: Schema.Number,
  agentHasConnected: Schema.Boolean,
});
export type Overview = typeof Overview.Type;

export const AgentClaim = Schema.Struct({
  agentId: Schema.String,
  name: Schema.String,
  hostName: Schema.NullOr(Schema.String),
  capabilities: Schema.Array(Schema.String),
  expiresAt: Timestamp,
});
export type AgentClaim = typeof AgentClaim.Type;

/** What an agent sees of its own access. */
export const AgentAccess = Schema.Struct({
  agent: Schema.Struct({ id: Schema.String, name: Schema.String, organization: Schema.String }),
  secrets: Schema.Array(
    Schema.Struct({
      project: Schema.String,
      name: Schema.String,
      ...secretContext,
      expired: Schema.Boolean,
      read: Schema.NullOr(ApprovalMode),
      write: Schema.NullOr(ApprovalMode),
    }),
  ),
  tools: Schema.Array(
    Schema.Struct({
      server: Schema.String,
      name: Schema.String,
      description: Schema.String,
      approval: ApprovalMode,
      inputSchema: Schema.Json,
    }),
  ),
});
export type AgentAccess = typeof AgentAccess.Type;
