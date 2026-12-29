import { AccessLayerApi } from "@server/api/api.ts";
import { ConfirmationRequired } from "@server/api/errors.ts";
import { CONFIRMATION_HEADER } from "@server/api/schema.ts";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { confirmWithPasskey } from "./passkey.ts";

/** A failure that the server explained. */
export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Sends a request again with the answer of the passkey, when the server asks for one. */
const withConfirmation = async <A>(send: (headers: Record<string, string>) => Promise<A>) => {
  try {
    return await send({});
  } catch (error) {
    if (!(error instanceof ConfirmationRequired)) throw error;
    return send({ [CONFIRMATION_HEADER]: await confirmWithPasskey(error.passkey) });
  }
};

/** The endpoints for people, typed by the definition that the server implements. */
const makeApi = Effect.fnUntraced(function* (headers: Record<string, string>) {
  const httpClient = HttpClient.mapRequest(
    yield* HttpClient.HttpClient,
    HttpClientRequest.setHeaders(headers),
  );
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
}, Effect.provide(FetchHttpClient.layer));

export type Api = Effect.Success<ReturnType<typeof makeApi>>;

const toError = (error: unknown) => {
  if (error instanceof ConfirmationRequired) return error;
  if (typeof error === "object" && error !== null && "_tag" in error) {
    const message = "message" in error ? String(error.message) : "Something went wrong";
    return error._tag === "HttpClientError"
      ? new Error("The server does not answer. Try again in a moment.")
      : new ApiError(String(error._tag), message);
  }
  return error instanceof Error ? error : new Error(String(error));
};

export const callApi = <A, E>(use: (api: Api) => Effect.Effect<A, E>): Promise<A> =>
  withConfirmation(async (headers) => {
    const exit = await Effect.runPromiseExit(Effect.flatMap(makeApi(headers), use));
    if (Exit.isSuccess(exit)) return exit.value;
    throw toError(Cause.squash(exit.cause));
  });

/** Sign-in, sign-up, invitations and members are endpoints of Better Auth. */
export const callAuth = (
  path: string,
  body: Readonly<Record<string, unknown>> = {},
  headers: Readonly<Record<string, string>> = {},
) => withConfirmation((proof) => sendAuth(path, body, { ...headers, ...proof }));

const sendAuth = async (
  path: string,
  body: Readonly<Record<string, unknown>>,
  headers: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, unknown>>> => {
  const response = await fetch(`/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const answer: unknown = await response.json().catch(() => null);
  const fields = typeof answer === "object" && answer !== null ? { ...answer } : {};
  if (response.ok) return fields;
  const confirmation = Schema.decodeUnknownOption(ConfirmationRequired)(answer);
  if (Option.isSome(confirmation)) throw confirmation.value;
  if (response.status === 429) {
    throw new ApiError("RateLimited", "Too many attempts. Wait a minute and try again.");
  }
  const message = "message" in fields ? fields.message : undefined;
  throw new ApiError(
    String(response.status),
    typeof message === "string" && message ? message : `The server answered ${response.status}`,
  );
};
