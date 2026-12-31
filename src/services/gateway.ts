import { Clock, Context, Effect, Layer } from "effect";

import {
  ApprovalPending,
  Conflict,
  Forbidden,
  type InvalidRequest,
  NotFound,
  type SecretExpired,
  Unavailable,
  UpstreamError,
} from "../api/errors.ts";
import type {
  AgentAccess,
  ApprovalMode,
  Grant,
  PassedOnAccess,
  Secret,
  UpdateSecret,
} from "../api/schema.ts";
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
import { passOnUntil } from "../core/delegation.ts";
import { canonicalJson, mapStrings, truncate } from "../core/json.ts";
import { redactor, secretPath } from "../core/references.ts";
import { Connections, type ToolFailed } from "../downstream/connections.ts";
import type { ServerRow, StoredTool } from "../downstream/server-row.ts";
import { agentActor, type AgentIdentity, Agents } from "./agents.ts";
import { Approvals } from "./approvals.ts";
import { Audit } from "./audit.ts";
import { Grants } from "./grants.ts";
import { Secrets } from "./secrets.ts";
import { Servers } from "./servers.ts";

const LOGGED_ARGUMENTS = 4000;
/** The right of an agent to pass its access on to other agents. */
const GRANT_CAPABILITY = "agents.grant";
/** How many names the answer for a wrong name has. */
const SUGGESTED_AGENTS = 50;

const noGrant = (capability: string) =>
  `No grant allows ${capability}. Ask for it with request_access or \`access-layer request\`.`;

const actionOf = (capability: string) => {
  if (capability === GRANT_CAPABILITY) return "agent.grant";
  return capability.startsWith("tools.") ? "tool.call" : "secret.access";
};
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
    /** Gives another agent access that this agent has itself, and never more than that. */
    readonly passOn: (input: {
      readonly agent: AgentIdentity;
      readonly access: PassedOnAccess;
      readonly waitMs?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<Grant>, Refusal | NotFound | InvalidRequest>;
  }
>()("access-layer/Gateway") {
  static readonly make = Effect.gen(function* () {
    const settings = yield* Settings;
    const audit = yield* Audit;
    const agents = yield* Agents;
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
        action: actionOf(capability),
        target: capability,
        outcome: "denied",
        detail,
      });

    /** The grants that count, or none when the credential of the agent is restricted to others. */
    const rulesFor = ({ agentId, only }: AgentIdentity, capability: string) =>
      only === undefined || only.some((limit) => covers(limit, capability))
        ? grants.active({ agentId, capability })
        : Effect.succeed([]);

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
      const rules = yield* rulesFor(agent, capability);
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
              : noGrant(capability),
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

    const recipient = Effect.fn("gateway.recipient")(function* (
      { agentId, organizationId }: AgentIdentity,
      name: string,
    ) {
      const others = (yield* agents.list({ organizationId })).filter(({ id }) => id !== agentId);
      const [target, second] = others.filter((other) => other.name === name);
      if (!target) {
        const names = others.slice(0, SUGGESTED_AGENTS).map((other) => other.name);
        return yield* new NotFound({
          message: `There is no other agent with the name ${name}. Agents: ${names.join(", ") || "none"}`,
        });
      }
      if (second) {
        return yield* new NotFound({
          message: `Several agents have the name ${name}. Somebody has to rename them first.`,
        });
      }
      return target;
    });

    /** Until when this agent has each capability that it wants to pass on. */
    const passable = Effect.fn("gateway.passable")(function* (
      { only }: AgentIdentity,
      own: ReadonlyArray<Grant>,
      capabilities: ReadonlyArray<string>,
    ) {
      // The right to decide about access stays with the agents that a person chose.
      if (capabilities.includes(GRANT_CAPABILITY)) {
        return yield* new Forbidden({ message: `Only a person can grant ${GRANT_CAPABILITY}.` });
      }
      const missing: Array<string> = [];
      const wanted: Array<{ readonly capability: string; readonly until: number }> = [];
      for (const capability of new Set(capabilities)) {
        const permitted = only === undefined || only.some((limit) => covers(limit, capability));
        const until = permitted ? passOnUntil(own, capability) : undefined;
        if (until === undefined) missing.push(capability);
        else wanted.push({ capability, until });
      }
      if (missing.length > 0) {
        return yield* new Forbidden({
          message: `You can pass on only what you may use yourself without approval and without limits. Not possible: ${missing.join(", ")}`,
        });
      }
      return wanted;
    });

    const activeGrants = (agentId: string) =>
      Effect.map(grants.list({ agentId }), (all) =>
        all.filter(({ status }) => status === "active"),
      );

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
      passOn: Effect.fn("gateway.pass_on")(function* ({ agent, access, waitMs }) {
        const { agentId, organizationId } = agent;
        const { capabilities, agent: name, reason, ...options } = access;
        const logDenied = () => refused(agent, GRANT_CAPABILITY, { agent: name, capabilities });
        // Without the right, the answer does not say which agents exist.
        if ((yield* rulesFor(agent, GRANT_CAPABILITY)).length === 0) {
          yield* logDenied();
          return yield* new Forbidden({ message: noGrant(GRANT_CAPABILITY) });
        }
        const { id: targetId } = yield* recipient(agent, name);
        // Nobody should have to approve something that cannot work.
        yield* passable(agent, yield* activeGrants(agentId), capabilities).pipe(
          Effect.tapErrorTag("Forbidden", logDenied),
        );
        const right = yield* authorize({
          agent,
          capability: GRANT_CAPABILITY,
          arguments: access,
          // The person approves this agent, and not another one that gets the same name.
          callRef: targetId,
          waitMs,
        });
        return yield* Effect.gen(function* () {
          yield* grants.lock([agentId, targetId]);
          // Somebody can have changed both agents since the first check.
          const target = yield* recipient(agent, name);
          if (target.id !== targetId) {
            return yield* new NotFound({
              message: `Another agent has the name ${name} now. Send the request again.`,
            });
          }
          const own = yield* activeGrants(agentId);
          const wanted = yield* passable(agent, own, capabilities);
          const rights = yield* grants.active({ agentId, capability: GRANT_CAPABILITY });
          const decision = decide(rights, GRANT_CAPABILITY, access);
          const current = own.find((grant) => grant.id === right.id);
          if (!current || !decision.allowed || decision.grant.id !== right.id) {
            return yield* new Forbidden({
              message: `Your grant for ${GRANT_CAPABILITY} changed. Send the request again.`,
            });
          }
          return yield* Effect.forEach(wanted, ({ capability, until }) =>
            grants.add({
              organizationId,
              agentId: target.id,
              agentName: target.name,
              grant: { ...options, capability, reason: `From ${agent.name}: ${reason}` },
              expiresBy: Math.min(
                until,
                current.expiresAt === null ? Infinity : Date.parse(current.expiresAt),
                agent.endsAt?.getTime() ?? Infinity,
              ),
              userId: null,
              actor: agentActor(agent),
            }),
          );
          // The entry of a refusal comes after the transaction, which takes back its own entries.
        }).pipe(audit.together, Effect.tapErrorTag("Forbidden", logDenied));
      }),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
