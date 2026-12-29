import { Clock, Context, Effect, Layer } from "effect";

import {
  ApprovalPending,
  Conflict,
  Forbidden,
  type InvalidRequest,
  type NotFound,
  type SecretExpired,
  Unavailable,
  UpstreamError,
} from "../api/errors.ts";
import type { AgentAccess, ApprovalMode, Secret, UpdateSecret } from "../api/schema.ts";
import { Settings } from "../config.ts";
import {
  covers,
  decide,
  describeConstraint,
  type GrantRule,
  listedApprovals,
  secretCapability,
  toolCapability,
} from "../core/capability.ts";
import { canonicalJson, mapStrings, truncate } from "../core/json.ts";
import { redactor, secretPath } from "../core/references.ts";
import { Connections, type ToolFailed } from "../downstream/connections.ts";
import type { ServerRow, StoredTool } from "../downstream/server-row.ts";
import { agentActor, type AgentIdentity } from "./agents.ts";
import { Approvals } from "./approvals.ts";
import { Audit } from "./audit.ts";
import { Grants } from "./grants.ts";
import { Secrets } from "./secrets.ts";
import { Servers } from "./servers.ts";

const LOGGED_ARGUMENTS = 4000;
/**
 * Characters of the arguments of all calls that run or wait for an approval. As objects they can
 * take almost 30 times as much memory.
 */
const OPEN_CHARACTERS = 32_000_000;
const OPEN_CHARACTERS_PER_ORGANIZATION = 16_000_000;

export interface ToolAccess {
  readonly server: Pick<ServerRow, "slug" | "name">;
  readonly tool: StoredTool;
  readonly approval: ApprovalMode;
}

type Args = Readonly<Record<string, unknown>>;

interface CallOptions {
  /** See `CallToApprove.callRef`. */
  readonly callRef?: string | undefined;
  /** How long to wait for an approval before failing with `ApprovalPending`. */
  readonly waitMs?: number | undefined;
}

interface SecretTarget {
  readonly agent: AgentIdentity;
  readonly project: string;
  readonly name: string;
}

type Refusal = Forbidden | ApprovalPending | Unavailable;

/**
 * The only way from an agent to a secret or a downstream tool. Every call is checked against the
 * grants, approved when the grant asks for it, and logged before it happens.
 */
export class Gateway extends Context.Service<
  Gateway,
  {
    readonly tools: (input: {
      readonly agent: AgentIdentity;
    }) => Effect.Effect<ReadonlyArray<ToolAccess>, Unavailable>;
    /** The secrets that an agent may read or write, without values. */
    readonly secrets: (input: {
      readonly agent: AgentIdentity;
    }) => Effect.Effect<AgentAccess["secrets"], Unavailable>;
    readonly access: (input: {
      readonly agent: AgentIdentity;
    }) => Effect.Effect<AgentAccess, Unavailable>;
    readonly callTool: (
      input: CallOptions & {
        readonly agent: AgentIdentity;
        readonly server: string;
        readonly tool: string;
        readonly arguments: Args;
        /** Runs when the call is allowed, right before it goes out. */
        readonly onStart?: Effect.Effect<void, Unavailable> | undefined;
      },
    ) => Effect.Effect<unknown, Refusal | ToolFailed | UpstreamError>;
    readonly readSecret: (
      input: SecretTarget & CallOptions,
    ) => Effect.Effect<
      { readonly secret: Secret; readonly value: string },
      Refusal | NotFound | SecretExpired
    >;
    readonly writeSecret: (
      input: SecretTarget & CallOptions & { readonly changes: UpdateSecret },
    ) => Effect.Effect<Secret, Refusal | NotFound | InvalidRequest | Conflict>;
  }
>()("access-layer/Gateway") {
  static readonly make = Effect.gen(function* () {
    const settings = yield* Settings;
    const audit = yield* Audit;
    const grants = yield* Grants;
    const approvals = yield* Approvals;
    const secrets = yield* Secrets;
    const servers = yield* Servers;
    const connections = yield* Connections;

    const open = new Set<{ readonly organizationId: string; readonly characters: number }>();
    const openCharacters = (calls: Iterable<{ readonly characters: number }>) =>
      [...calls].reduce((sum, { characters }) => sum + characters, 0);
    const withinLimits = <A, E, R>(
      call: Effect.Effect<A, E, R>,
      input: { readonly agent: AgentIdentity; readonly arguments: Args },
    ) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          const { organizationId } = input.agent;
          const entry = { organizationId, characters: JSON.stringify(input.arguments).length };
          const own = [...open].filter((other) => other.organizationId === organizationId);
          if (
            openCharacters(own) + entry.characters > OPEN_CHARACTERS_PER_ORGANIZATION ||
            openCharacters(open) + entry.characters > OPEN_CHARACTERS
          ) {
            const message =
              "Too many calls with large arguments run at the moment. Try again in a few seconds.";
            return Effect.fail(new Unavailable({ message }));
          }
          open.add(entry);
          return Effect.succeed(entry);
        }),
        () => call,
        (entry) => Effect.sync(() => open.delete(entry)),
      );

    const approvalsFor = ({ only }: AgentIdentity, rules: ReadonlyArray<GrantRule>) => {
      const listed = listedApprovals(rules);
      return (capability: string) =>
        only === undefined || only.some((limit) => covers(limit, capability))
          ? listed(capability)
          : null;
    };

    const refused = (
      agent: AgentIdentity,
      capability: string,
      detail: Readonly<Record<string, unknown>>,
    ) =>
      audit.record({
        organizationId: agent.organizationId,
        actor: agentActor(agent),
        action: capability.startsWith("tools.") ? "tool.call" : "secret.access",
        target: capability,
        outcome: "denied",
        detail,
      });

    const authorize: (
      input: CallOptions & {
        readonly agent: AgentIdentity;
        readonly capability: string;
        readonly arguments: Args;
      },
    ) => Effect.Effect<GrantRule, Refusal> = Effect.fn("gateway.authorize")(function* (input) {
      const { agent, capability } = input;
      // A program or a wait for an approval can outlast the agent that started it.
      if (agent.endsAt && agent.endsAt.getTime() <= (yield* Clock.currentTimeMillis)) {
        yield* refused(agent, capability, { expired: true });
        return yield* new Forbidden({ message: "This agent expired" });
      }
      const permitted =
        agent.only === undefined || agent.only.some((limit) => covers(limit, capability));
      const rules = permitted ? yield* grants.active({ agentId: agent.agentId, capability }) : [];
      const decision = decide(rules, capability, input.arguments);
      if (!decision.allowed) {
        yield* refused(
          agent,
          capability,
          decision.violated.length > 0
            ? { violated: decision.violated.map(([argument]) => argument) }
            : {},
        );
        // The same words for a tool that does not exist, so nobody can probe for names.
        return yield* new Forbidden({
          message:
            decision.violated.length > 0
              ? `The grant for ${capability} allows only ${decision.violated.map(([argument, constraint]) => describeConstraint(argument, constraint)).join("; ")}`
              : `No grant allows ${capability}. Ask for it with request_access or \`access-layer request\`.`,
        });
      }
      const { grant } = decision;
      if (grant.approval === "auto") return grant;
      const call = {
        agent,
        grantId: grant.id,
        capability,
        arguments: input.arguments,
        callRef: input.callRef ?? "",
      };
      const first = yield* approvals.check(call);
      if (first.approved) return grant;
      if (input.waitMs) {
        yield* approvals.wait({ approvalId: first.approvalId, milliseconds: input.waitMs });
        // The agent and the grant can be gone after the wait, and a used approval needs a new one.
        return yield* authorize({ ...input, waitMs: undefined });
      }
      return yield* new ApprovalPending({
        message: `${capability} needs approval. Somebody can answer at ${settings.baseUrl}/approvals/${first.approvalId}`,
        approvalId: first.approvalId,
        approvalUrl: `${settings.baseUrl}/approvals/${first.approvalId}`,
      });
    });

    const toolsFor = Effect.fn("gateway.list_tools")(function* (
      agent: AgentIdentity,
      approvalFor: ReturnType<typeof approvalsFor>,
    ) {
      const rows = yield* servers.enabled({ organizationId: agent.organizationId });
      return rows.flatMap((server) =>
        server.tools.flatMap((tool) => {
          const approval = approvalFor(toolCapability(server.slug, tool.name));
          return approval === null ? [] : [{ server, tool, approval }];
        }),
      );
    });

    const isExpired = (expiresAt: string | null, now: number) =>
      expiresAt !== null && Date.parse(expiresAt) <= now;

    const secretsFor = Effect.fn("gateway.list_secrets")(function* (
      agent: AgentIdentity,
      approvalFor: ReturnType<typeof approvalsFor>,
    ) {
      const all = yield* secrets.list({ organizationId: agent.organizationId });
      const now = yield* Clock.currentTimeMillis;
      return all.flatMap((secret) => {
        const mode = (access: "read" | "write") =>
          approvalFor(secretCapability(access, secret.project, secret.name));
        const read = mode("read");
        const write = mode("write");
        if (read === null && write === null) return [];
        return [
          {
            project: secret.project,
            name: secret.name,
            note: secret.note,
            tags: secret.tags,
            expiresAt: secret.expiresAt,
            expired: isExpired(secret.expiresAt, now),
            read,
            write,
          },
        ];
      });
    });

    const listing = Effect.fn("gateway.listing")(function* (agent: AgentIdentity) {
      return approvalsFor(agent, yield* grants.active({ agentId: agent.agentId }));
    });

    return Gateway.of({
      tools: Effect.fn("gateway.tools")(function* ({ agent }) {
        return yield* toolsFor(agent, yield* listing(agent));
      }),
      secrets: Effect.fn("gateway.secrets")(function* ({ agent }) {
        return yield* secretsFor(agent, yield* listing(agent));
      }),
      access: Effect.fn("gateway.access")(function* ({ agent }) {
        const approvalFor = yield* listing(agent);
        const callable = yield* toolsFor(agent, approvalFor);
        return {
          agent: { id: agent.agentId, name: agent.name, organization: agent.organization },
          secrets: yield* secretsFor(agent, approvalFor),
          tools: callable.map(({ server, tool, approval }) => ({
            server: server.slug,
            name: tool.name,
            description: tool.description ?? "",
            approval,
            inputSchema: JSON.parse(JSON.stringify(tool.inputSchema ?? {})),
          })),
        };
      }),
      callTool: Effect.fn("gateway.call_tool")(function* (input) {
        const { agent } = input;
        const capability = toolCapability(input.server, input.tool);
        const grant = yield* authorize({
          agent,
          capability,
          arguments: input.arguments,
          callRef: input.callRef,
          waitMs: input.waitMs,
        });
        const { organizationId } = agent;
        const found = yield* servers.tool({ organizationId, slug: input.server, name: input.tool });
        if (!found) {
          // A wildcard grant covers names that do not exist.
          return yield* new UpstreamError({ message: `There is no tool ${capability} right now` });
        }
        const { server, tool } = found;
        const seen = yield* secrets.seenBy({ organizationId, agentId: agent.agentId });
        const redact = redactor(seen);
        // The entry comes first, so that a crash can't hide a call that happened.
        const entry = {
          organizationId: agent.organizationId,
          actor: agentActor(agent),
          target: capability,
        };
        yield* audit.record({
          ...entry,
          action: "tool.call",
          detail: {
            grantId: grant.id,
            ...(input.callRef ? { call: input.callRef } : {}),
            ...(settings.logArguments
              ? {
                  arguments: truncate(
                    canonicalJson(mapStrings(input.arguments, redact)),
                    LOGGED_ARGUMENTS,
                  ),
                }
              : {}),
          },
        });
        if (input.onStart) yield* input.onStart;
        const call = { server, tool, arguments: input.arguments, hiddenInErrors: seen };
        return yield* connections.callTool(call).pipe(
          Effect.tapError((error) =>
            audit.record({
              ...entry,
              action: "tool.result",
              outcome: "error",
              detail: { error: truncate(redact(error.message), 1000) },
            }),
          ),
          Effect.catchTag("SignInRequired", (error) =>
            servers.markNeedsAuth({ id: server.id, message: error.message }).pipe(
              Effect.andThen(
                Effect.fail(
                  new UpstreamError({
                    message: `${error.message}. Somebody has to sign in at ${settings.baseUrl}/servers/${server.id}`,
                  }),
                ),
              ),
            ),
          ),
        );
      }, withinLimits),
      readSecret: Effect.fn("gateway.read_secret")(function* ({
        agent,
        project,
        name,
        ...options
      }) {
        const capability = secretCapability("read", project, name);
        const grant = yield* authorize({ agent, capability, arguments: {}, ...options });
        const { secret, value } = yield* secrets.read({
          organizationId: agent.organizationId,
          project,
          name,
        });
        yield* secrets.markSeen({ agentId: agent.agentId, secretId: secret.id });
        // Without this entry there is no value.
        yield* audit.record({
          organizationId: agent.organizationId,
          actor: agentActor(agent),
          action: "secret.read",
          target: secretPath(project, name),
          detail: { grantId: grant.id, version: secret.version },
        });
        return { secret, value };
      }),
      writeSecret: Effect.fn("gateway.write_secret")(function* (input) {
        const { agent, project, name, changes, callRef, waitMs } = input;
        yield* authorize({
          agent,
          capability: secretCapability("write", project, name),
          // The person who approves sees what changes, and never the value.
          arguments: {
            ...changes,
            ...(changes.value === undefined ? {} : { value: "(new value)" }),
          },
          callRef,
          waitMs,
        });
        const target = {
          organizationId: agent.organizationId,
          project,
          name,
          actor: agentActor(agent),
        };
        const { value } = changes;
        return yield* secrets
          .update({ ...target, ...changes })
          .pipe(
            Effect.catchTag("NotFound", (error) =>
              value === undefined
                ? Effect.fail(error)
                : secrets.create({ ...target, ...changes, value }),
            ),
          );
      }),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
