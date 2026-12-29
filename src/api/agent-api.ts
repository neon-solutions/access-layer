import { Effect, type Redacted, type Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api";

import { parseSecretPath } from "../core/references.ts";
import { AccessLayerApi } from "./api.ts";
import type { ApprovalPending } from "./errors.ts";
import { AgentCredential } from "./middleware.ts";
import type { UpdateSecret } from "./schema.ts";

/** Seconds that one request waits for an approval. Serverless hosts end longer ones. */
const WAIT_SECONDS = 25;

/** The agent endpoints as Effects. `bearer` runs for every request, so it can sign each one. */
export const agentApi = Effect.fn("client.make_agent_api")(function* (options: {
  readonly baseUrl: string;
  readonly bearer: Effect.Effect<Redacted.Redacted>;
}) {
  const client = yield* HttpClient.HttpClient;
  const credential = HttpApiMiddleware.layerClient(AgentCredential, ({ next, request }) =>
    options.bearer.pipe(
      Effect.flatMap((token) => next(HttpClientRequest.bearerToken(request, token))),
    ),
  );
  return yield* HttpApiClient.group(AccessLayerApi, {
    group: "agent",
    httpClient: client,
    baseUrl: options.baseUrl,
  }).pipe(Effect.provide(credential));
});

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

type AgentApi = Effect.Success<ReturnType<typeof agentApi>>;
type AccessInput = Parameters<AgentApi["request"]>[0]["payload"];

/** What the clients for programs share. Each of them has its own types for secrets and errors. */
export const agentCalls = Effect.fn("client.make_agent_calls")(function* (options: {
  readonly baseUrl: string;
  readonly token: Redacted.Redacted;
  readonly waitSeconds?: number | undefined;
  readonly onWaiting?: ((pending: ApprovalPending) => Effect.Effect<void>) | undefined;
}) {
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
  return {
    access: () => api.access(),
    readSecret: (path: string) =>
      withApproval((query) => api.readSecret({ params: parseSecretPath(path), query })).pipe(
        Effect.map(({ value }) => value),
      ),
    writeSecret: (path: string, payload: UpdateSecret) =>
      withApproval((query) => api.writeSecret({ params: parseSecretPath(path), query, payload })),
    callTool: (server: string, tool: string, args: Readonly<Record<string, Schema.Json>>) =>
      withApproval((query) =>
        api.callTool({ params: { server, tool }, query, payload: { arguments: args } }),
      ).pipe(Effect.map(({ result }) => result)),
    requestAccess: (payload: AccessInput) => api.request({ payload }),
  };
});
