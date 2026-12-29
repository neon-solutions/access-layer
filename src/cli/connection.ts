import { Console, Context, Effect, Layer, Redacted } from "effect";
import { FetchHttpClient, HttpClientError } from "effect/http";

import { agentApi, waitForApproval } from "../api/agent-api.ts";
import type { ApprovalPending } from "../api/errors.ts";
import { signRequest } from "./agent-key.ts";
import { Credentials } from "./credentials.ts";
import { CliFailure } from "./failure.ts";

const DEFAULT_WAIT_SECONDS = 600;

type AgentApi = Effect.Success<ReturnType<typeof agentApi>>;

const askForApproval = ({ approvalUrl }: ApprovalPending) =>
  Console.error(`Waiting for approval: ${approvalUrl}`);

/** The server that this machine is signed in to, with errors that say what to do. */
export class Connection extends Context.Service<
  Connection,
  {
    readonly baseUrl: string;
    readonly call: <A, E>(
      use: (api: AgentApi) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, CliFailure>;
    /** Prints the approval link when the call needs a person, and waits for their answer. */
    readonly callWithApproval: <A, E>(
      use: (api: AgentApi, query: { readonly waitSeconds: number }) => Effect.Effect<A, E>,
      options?: { readonly waitSeconds?: number | undefined },
    ) => Effect.Effect<A, CliFailure>;
  }
>()("access-layer/cli/Connection") {
  static readonly make = Effect.gen(function* () {
    const credential = yield* (yield* Credentials).find;
    const { baseUrl } = credential;
    const api = yield* agentApi({
      baseUrl,
      bearer:
        credential.type === "token"
          ? Effect.succeed(credential.token)
          : signRequest({ baseUrl, key: credential.key }).pipe(
              Effect.map((token) => Redacted.make(token)),
              // Our own key signs, so this only fails when the stored key was edited.
              Effect.orDie,
            ),
    });

    const explain = (error: unknown) => {
      const tag = hasTag(error) ? error._tag : undefined;
      if (HttpClientError.isHttpClientError(error)) {
        return new CliFailure({
          message: error.response
            ? `${baseUrl} answered with the status ${error.response.status}. Check that access-layer runs there.`
            : `${baseUrl} does not answer`,
        });
      }
      if (tag === "Unauthorized" && credential.type === "key") {
        return new CliFailure({
          message: `${baseUrl} does not accept this sign-in any more. Run: access-layer login ${baseUrl}`,
        });
      }
      if (tag === "ApprovalPending") {
        return new CliFailure({ message: "Nobody approved this in time. Run the command again." });
      }
      return new CliFailure({
        message: error instanceof Error ? error.message : String(error),
      });
    };

    return Connection.of({
      baseUrl,
      call: (use) => use(api).pipe(Effect.mapError(explain), Effect.withSpan("connection.call")),
      callWithApproval: (use, options) =>
        waitForApproval({
          waitSeconds: options?.waitSeconds ?? DEFAULT_WAIT_SECONDS,
          call: (query) => use(api, query),
          onWaiting: askForApproval,
        }).pipe(Effect.mapError(explain), Effect.withSpan("connection.call_with_approval")),
    });
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([Credentials.layer, FetchHttpClient.layer]),
  );
}

const hasTag = (error: unknown): error is { readonly _tag: string } =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string";
