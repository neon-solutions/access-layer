import { Config, Context, Effect, Layer, Redacted, type Schema } from "effect";
import type { HttpClient, HttpClientError } from "effect/http";

import { parseSecretPath } from "../core/references.ts";
import { agentApi, waitForApproval } from "./agent-api.ts";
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
import type { AccessRequest, AgentAccess, Secret, UpdateSecret } from "./schema.ts";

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
export type { AccessRequest, AgentAccess, Secret } from "./schema.ts";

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

const makeClient = Effect.fn("agent_client.make")(function* (options: AgentClientOptions) {
  const api = yield* agentApi({
    baseUrl: options.baseUrl,
    bearer: Effect.succeed(options.token),
  });
  const withApproval = <A, E>(
    call: (query: { readonly waitSeconds: number }) => Effect.Effect<A, E>,
  ) =>
    waitForApproval({
      call,
      waitSeconds: options.waitSeconds ?? 0,
      onWaiting: options.onWaiting,
    });

  const operations: AgentClientOperations = {
    access: Effect.fn("agent_client.access")(() => api.access()),
    readSecret: Effect.fn("agent_client.read_secret")((path) =>
      withApproval((query) => api.readSecret({ params: parseSecretPath(path), query })).pipe(
        Effect.map(({ value }) => Redacted.make(value)),
      ),
    ),
    writeSecret: Effect.fn("agent_client.write_secret")((path, { value, ...details }) =>
      withApproval((query) =>
        api.writeSecret({
          params: parseSecretPath(path),
          query,
          payload: value === undefined ? details : { ...details, value: Redacted.value(value) },
        }),
      ),
    ),
    callTool: Effect.fn("agent_client.call_tool")((server, tool, args = {}) =>
      toJson(args).pipe(
        Effect.flatMap((json) =>
          withApproval((query) =>
            api.callTool({ params: { server, tool }, query, payload: { arguments: json } }),
          ),
        ),
        Effect.map(({ result }) => result),
      ),
    ),
    requestAccess: Effect.fn("agent_client.request_access")((payload) => api.request({ payload })),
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
