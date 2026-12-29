import { Effect, type Redacted } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api";

import { AccessLayerApi } from "./api.ts";
import type { ApprovalPending } from "./errors.ts";
import { AgentCredential } from "./middleware.ts";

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
