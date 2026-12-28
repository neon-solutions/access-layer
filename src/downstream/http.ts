import { Context, Effect, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { guardedFetch, type NetworkOptions } from "./network.ts";

export class RequestFailed extends Schema.TaggedError<RequestFailed>()("RequestFailed", {
  message: Schema.String,
}) {}

const JSON_LIMIT = 1024 * 1024;

/** HTTP requests to hosts that a user entered. */
export class DownstreamHttp extends Context.Service<
  DownstreamHttp,
  {
    readonly client: HttpClient.HttpClient;
    /** Sends a request and returns the status, headers and body text. */
    readonly send: (
      url: string,
      init?: RequestInit,
    ) => Effect.Effect<
      { readonly status: number; readonly headers: Headers; readonly body: string },
      RequestFailed
    >;
  }
>()("access-layer/DownstreamHttp") {
  static readonly make = (options: NetworkOptions) =>
    Effect.gen(function* () {
      const guarded = yield* Effect.acquireRelease(
        Effect.sync(() => guardedFetch(options)),
        ({ close }) => Effect.promise(close),
      );
      const fetchClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      // The client looks `Fetch` up for each request, so it belongs on the request and not on the
      // layer. On the layer it would have no effect, and requests would skip the guard.
      const client = HttpClient.transformResponse(
        fetchClient,
        Effect.provideService(FetchHttpClient.Fetch, guarded.fetch),
      );
      return DownstreamHttp.of({
        client,
        send: Effect.fn("downstream_http.send")(function* (url, init) {
          return yield* Effect.tryPromise({
            try: async (signal) => {
              const response = await guarded.fetch(url, { ...init, signal });
              const reader = response.body?.getReader();
              const chunks: Array<Uint8Array> = [];
              let size = 0;
              for (;;) {
                const next = await reader?.read();
                if (!next || next.done) break;
                size += next.value.byteLength;
                if (size > JSON_LIMIT) {
                  await reader?.cancel();
                  throw new Error("The response is larger than 1 MB");
                }
                chunks.push(next.value);
              }
              return {
                status: response.status,
                headers: response.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              };
            },
            catch: (error) => new RequestFailed({ message: describeNetworkError(error) }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: "15 seconds",
              orElse: () =>
                Effect.fail(
                  new RequestFailed({
                    message: `${new URL(url).host} did not answer in 15 seconds`,
                  }),
                ),
            }),
          );
        }),
      });
    });

  static readonly layer = (options: NetworkOptions) => Layer.effect(this, this.make(options));
}

/** `fetch failed` says nothing, but its cause names the host and the reason. */
export const describeNetworkError = (error: unknown): string => {
  let current = error;
  let message = "The request failed";
  while (current instanceof Error) {
    if (current.message && current.message !== "fetch failed") message = current.message;
    current = current.cause;
  }
  return message;
};
