import { Effect, Redacted } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api";

import { DEFAULT_PROJECT } from "../core/references.ts";
import { AccessLayerApi } from "./api.ts";
import type { ApprovalPending } from "./errors.ts";
import { AgentCredential } from "./middleware.ts";
import type { AccessRequest, AgentAccess, Secret, UpdateSecret } from "./schema.ts";

/** Seconds that one request waits for an approval. Serverless hosts end longer ones. */
const WAIT_SECONDS = 25;

/** The agent endpoints as Effects. `bearer` runs for every request, so it can sign each one. */
export const makeAgentApi = Effect.fn("client.make_agent_api")(function* <E, R>(options: {
  readonly baseUrl: string;
  readonly bearer: Effect.Effect<Redacted.Redacted, E, R>;
}) {
  const client = yield* HttpClient.HttpClient;
  const context = yield* Effect.context<R>();
  const credential = HttpApiMiddleware.layerClient(AgentCredential, ({ next, request }) =>
    options.bearer.pipe(
      Effect.provideContext(context),
      Effect.orDie,
      Effect.flatMap((token) => next(HttpClientRequest.bearerToken(request, token))),
    ),
  );
  return yield* HttpApiClient.group(AccessLayerApi, {
    group: "agent",
    httpClient: client,
    baseUrl: options.baseUrl,
  }).pipe(Effect.provide(credential));
});

/** `billing/STRIPE_KEY`, or only `STRIPE_KEY` for the default project. */
export const parseSecretName = (path: string) => {
  const [first = "", second] = path.split("/");
  return second === undefined
    ? { project: DEFAULT_PROJECT, name: first }
    : { project: first, name: second };
};

/**
 * Repeats a call that waits for a person until they answer. A denied call fails with `Forbidden`,
 * and `ApprovalPending` means that nobody answered in time.
 */
export const waitForApproval = <A, E, R>(options: {
  readonly call: (query: { readonly waitSeconds: number }) => Effect.Effect<A, E, R>;
  readonly waitSeconds: number;
  readonly onWaiting?: ((pending: ApprovalPending) => Effect.Effect<void>) | undefined;
}): Effect.Effect<A, E, R> => {
  const isPending = (error: unknown): error is ApprovalPending =>
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "ApprovalPending";
  const go = (left: number, told: boolean): Effect.Effect<A, E, R> => {
    const waitSeconds = told ? Math.min(left, WAIT_SECONDS) : 0;
    return options.call({ waitSeconds }).pipe(
      Effect.catch((error) => {
        if (!isPending(error) || left - waitSeconds <= 0) return Effect.fail(error);
        const tell = told || !options.onWaiting ? Effect.void : options.onWaiting(error);
        return Effect.andThen(tell, go(left - waitSeconds, true));
      }),
    );
  };
  return go(options.waitSeconds, false);
};

export interface AgentClientOptions {
  /** Such as `https://access.example.com`. */
  readonly baseUrl: string;
  /** An agent token that starts with `alt_`. */
  readonly token: string;
  /** How long a call waits for a person when it needs approval. Default 0 seconds. */
  readonly waitSeconds?: number | undefined;
}

export interface AgentClient {
  /** The secrets and tools that this agent may use, without secret values. */
  readonly access: () => Promise<AgentAccess>;
  /** Reads `billing/STRIPE_KEY`, or `STRIPE_KEY` from the default project. */
  readonly readSecret: (path: string) => Promise<string>;
  readonly writeSecret: (path: string, changes: UpdateSecret) => Promise<Secret>;
  readonly callTool: (
    server: string,
    tool: string,
    args?: Readonly<Record<string, unknown>>,
  ) => Promise<unknown>;
  readonly requestAccess: (input: {
    readonly capabilities: readonly [string, ...Array<string>];
    readonly reason: string;
  }) => Promise<ReadonlyArray<AccessRequest>>;
}

/** Lets a program read its own secrets at runtime. */
export const createAgentClient = (options: AgentClientOptions): AgentClient => {
  const api = makeAgentApi({
    baseUrl: options.baseUrl,
    bearer: Effect.succeed(Redacted.make(options.token)),
  }).pipe(Effect.provide(FetchHttpClient.layer));
  type Api = Effect.Success<typeof api>;
  const run = <A, E>(use: (api: Api) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(api, use));
  const waitSeconds = options.waitSeconds ?? 0;
  return {
    access: () => run((agent) => agent.access()),
    readSecret: (path) =>
      run((agent) =>
        waitForApproval({
          waitSeconds,
          call: (query) => agent.readSecret({ params: parseSecretName(path), query }),
        }).pipe(Effect.map(({ value }) => value)),
      ),
    writeSecret: (path, changes) =>
      run((agent) =>
        waitForApproval({
          waitSeconds,
          call: (query) =>
            agent.writeSecret({ params: parseSecretName(path), query, payload: changes }),
        }),
      ),
    callTool: (server, tool, args = {}) =>
      run((agent) =>
        waitForApproval({
          waitSeconds,
          call: (query) =>
            agent.callTool({
              params: { server, tool },
              query,
              payload: { arguments: JSON.parse(JSON.stringify(args)) },
            }),
        }).pipe(Effect.map(({ result }) => result)),
      ),
    requestAccess: (payload) => run((agent) => agent.request({ payload })),
  };
};

