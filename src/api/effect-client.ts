import { Config, Context, Effect, Layer, Redacted, type Schema } from "effect";
import type { HttpClient, HttpClientError } from "effect/http";

import { parseSecretPath } from "../core/references.ts";
import { agentCalls } from "./agent-api.ts";
import {
  type ApprovalPending,
  type Conflict,
  type Forbidden,
  InvalidRequest,
  type NotFound,
  type SecretExpired,
  type Unauthorized,
  type Unavailable,
  type UpstreamError,
} from "./errors.ts";
import type { AccessRequest, AgentAccess, Grant, Secret, UpdateSecret } from "./schema.ts";

export {
  ApprovalPending,
  Conflict,
  Forbidden,
  InvalidRequest,
  NotFound,
  SecretExpired,
  Unauthorized,
  Unavailable,
  UpstreamError,
} from "./errors.ts";
export type { AccessRequest, AgentAccess, Grant, Secret } from "./schema.ts";

export interface AgentClientOptions {
  /** Such as `https://access.example.com`. */
  readonly baseUrl: string;
  /** An agent token that starts with `alt_`. */
  readonly token: Redacted.Redacted;
  /** How long a call waits for a person when it needs approval. Default 0 seconds. */
  readonly waitSeconds?: number | undefined;
  /** Runs once for a call that starts to wait, for example to print the approval link. */
  readonly onWaiting?: ((pending: ApprovalPending) => Effect.Effect<void>) | undefined;
}

/** What every call can fail with. A `SchemaError` is an input or an answer of the wrong shape. */
export type AgentClientError =
  | Unauthorized
  | InvalidRequest
  | Unavailable
  | HttpClientError.HttpClientError
  | Schema.SchemaError;

export interface SecretChanges extends Omit<UpdateSecret, "value"> {
  /** Without a value, only the details change. */
  readonly value?: Redacted.Redacted | undefined;
}

export interface AgentClientOperations {
  /** The secrets and tools that this agent may use, without secret values. */
  // oxlint-disable-next-line effecttsgo/lazy-effect -- A function can get options later without breaking callers.
  readonly access: () => Effect.Effect<AgentAccess, AgentClientError>;
  /** Reads `billing/STRIPE_KEY`, or `STRIPE_KEY` from the default project. */
  readonly readSecret: (
    path: string,
  ) => Effect.Effect<
    Redacted.Redacted,
    AgentClientError | ApprovalPending | Forbidden | NotFound | SecretExpired
  >;
  readonly writeSecret: (
    path: string,
    changes: SecretChanges,
  ) => Effect.Effect<Secret, AgentClientError | ApprovalPending | Conflict | Forbidden | NotFound>;
  readonly callTool: (
    server: string,
    tool: string,
    args?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<Schema.Json, AgentClientError | ApprovalPending | Forbidden | UpstreamError>;
  readonly requestAccess: (input: {
    readonly capabilities: readonly [string, ...Array<string>];
    readonly reason: string;
    /** Leave it out to ask for access until somebody revokes it. */
    readonly expiresInMinutes?: number;
  }) => Effect.Effect<ReadonlyArray<AccessRequest>, AgentClientError>;
  /**
   * Gives another agent access that this agent may use itself without approval and without limits.
   * This agent needs the grant `agents.grant`.
   */
  readonly grantAccess: (input: {
    /** The name of the other agent. */
    readonly agent: string;
    readonly capabilities: readonly [string, ...Array<string>];
    readonly reason: string;
    /** `required` asks a person before each use. Default `auto`. */
    readonly approval?: "auto" | "required";
    /** Without it, the access lasts as long as your own, or until somebody revokes it. */
    readonly expiresInMinutes?: number;
  }) => Effect.Effect<
    ReadonlyArray<Grant>,
    AgentClientError | ApprovalPending | Forbidden | NotFound
  >;
}

/** Leaves out fields that are not set, as every JSON client does. */
const toJson = (args: Readonly<Record<string, unknown>>) =>
  Effect.try({
    try: (): Readonly<Record<string, Schema.Json>> => JSON.parse(JSON.stringify(args)),
    catch: (cause) =>
      new InvalidRequest({
        message: `The arguments cannot be sent as JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

/** The HTTP client throws for a name that a URL cannot contain, or asks for another address. */
const checkNames = (...names: ReadonlyArray<string>) => {
  const wrong = names.find((name) => ["", ".", ".."].includes(name) || !name.isWellFormed());
  return wrong === undefined
    ? Effect.void
    : Effect.fail(new InvalidRequest({ message: `${JSON.stringify(wrong)} is not a name` }));
};

const checkPath = (path: string) => {
  const { name, project } = parseSecretPath(path);
  return checkNames(project, name);
};

const makeClient = Effect.fn("agent_client.make")(function* (options: AgentClientOptions) {
  const calls = yield* agentCalls(options);
  const operations: AgentClientOperations = {
    access: Effect.fn("agent_client.access")(() => calls.access()),
    readSecret: Effect.fn("agent_client.read_secret")(function* (path) {
      yield* checkPath(path);
      return Redacted.make(yield* calls.readSecret(path));
    }),
    writeSecret: Effect.fn("agent_client.write_secret")(function* (path, { value, ...details }) {
      yield* checkPath(path);
      return yield* calls.writeSecret(
        path,
        value === undefined ? details : { ...details, value: Redacted.value(value) },
      );
    }),
    callTool: Effect.fn("agent_client.call_tool")(function* (server, tool, args = {}) {
      yield* checkNames(server, tool);
      return yield* calls.callTool(server, tool, yield* toJson(args));
    }),
    requestAccess: Effect.fn("agent_client.request_access")((input) => calls.requestAccess(input)),
    grantAccess: Effect.fn("agent_client.grant_access")((input) => calls.grantAccess(input)),
  };
  return operations;
});

/**
 * Lets an Effect program read its own secrets and call tools at runtime.
 * `access-layer/client` has the same client with promises.
 */
// oxlint-disable-next-line effecttsgo/lazy-effect -- See `access` above.
export class AgentClient extends Context.Service<AgentClient, AgentClientOperations>()(
  "access-layer/client/effect/AgentClient",
) {
  /** For programs that act as several agents. */
  static readonly make = (
    options: AgentClientOptions,
  ): Effect.Effect<AgentClientOperations, never, HttpClient.HttpClient> => makeClient(options);

  static readonly layer = (
    options: AgentClientOptions,
  ): Layer.Layer<AgentClient, never, HttpClient.HttpClient> =>
    Layer.effect(this, this.make(options));

  static readonly layerConfig = (
    options: Config.Wrap<AgentClientOptions>,
  ): Layer.Layer<AgentClient, Config.ConfigError, HttpClient.HttpClient> =>
    Layer.effect(this, Effect.flatMap(Config.unwrap(options), this.make));
}
