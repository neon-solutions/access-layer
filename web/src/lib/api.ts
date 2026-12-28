import { AccessLayerApi } from "@server/api/api.ts";
import { Cause, Effect, Exit } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";

/** A failure that the server explained. */
export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The endpoints for people, typed by the definition that the server implements. */
const makeApi = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const options = { httpClient, baseUrl: window.location.origin };
  return yield* Effect.all({
    setup: HttpApiClient.group(AccessLayerApi, { ...options, group: "setup" }),
    account: HttpApiClient.group(AccessLayerApi, { ...options, group: "account" }),
    vault: HttpApiClient.group(AccessLayerApi, { ...options, group: "vault" }),
    servers: HttpApiClient.group(AccessLayerApi, { ...options, group: "servers" }),
    agents: HttpApiClient.group(AccessLayerApi, { ...options, group: "agents" }),
    access: HttpApiClient.group(AccessLayerApi, { ...options, group: "access" }),
    team: HttpApiClient.group(AccessLayerApi, { ...options, group: "team" }),
    audit: HttpApiClient.group(AccessLayerApi, { ...options, group: "audit" }),
  });
}).pipe(Effect.provide(FetchHttpClient.layer));

export type Api = Effect.Success<typeof makeApi>;

const toError = (error: unknown) => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    const message = "message" in error ? String(error.message) : "Something went wrong";
    return error._tag === "HttpClientError"
      ? new Error("The server does not answer. Try again in a moment.")
      : new ApiError(String(error._tag), message);
  }
  return error instanceof Error ? error : new Error(String(error));
};

export const callApi = async <A, E>(use: (api: Api) => Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(Effect.flatMap(makeApi, use));
  if (Exit.isSuccess(exit)) return exit.value;
  throw toError(Cause.squash(exit.cause));
};

/** Sign-in, sign-up, invitations and members are endpoints of Better Auth. */
export const callAuth = async (
  path: string,
  body: Readonly<Record<string, unknown>> = {},
  headers: Readonly<Record<string, string>> = {},
): Promise<Readonly<Record<string, unknown>>> => {
  const response = await fetch(`/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const answer: unknown = await response.json().catch(() => null);
  const fields = typeof answer === "object" && answer !== null ? { ...answer } : {};
  if (response.ok) return fields;
  if (response.status === 429) {
    throw new ApiError("RateLimited", "Too many attempts. Wait a minute and try again.");
  }
  const message = "message" in fields ? fields.message : undefined;
  throw new ApiError(
    String(response.status),
    typeof message === "string" && message ? message : `The server answered ${response.status}`,
  );
};
