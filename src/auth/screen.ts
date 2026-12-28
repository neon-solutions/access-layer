import { Effect, Schema } from "effect";
import { decodeJwt } from "jose";

import { InvalidRequest } from "../api/errors.ts";
import { Capability, Constraints } from "../api/schema.ts";

const RequestedCapabilities = Schema.Struct({
  capabilities: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Capability,
        Schema.Struct({ name: Capability, constraints: Schema.optionalKey(Constraints) }),
      ]),
    ).check(Schema.isMaxLength(20)),
  ),
});

const claimsOf = (headers: Headers) => {
  const authorization = headers.get("authorization");
  if (authorization === null) return {};
  try {
    // The same reading as in Better Auth, which ignores what follows the signature.
    return decodeJwt(authorization.replace(/^Bearer\s+/iu, ""));
  } catch {
    // Better Auth refuses it with its own message.
    return {};
  }
};

/**
 * Checks what the plugins of Better Auth take from strangers. A URL in a registration makes the
 * server send requests, and its network can reach more than the internet.
 */
export const screenAuthRequest = Effect.fn("auth.screen")(function* (request: Request) {
  const claims = claimsOf(request.headers);
  if ("host_jwks_url" in claims || "agent_jwks_url" in claims) {
    return yield* new InvalidRequest({
      message: "Send public keys in host_public_key and agent_public_key. Key URLs do not work.",
    });
  }
  const { pathname } = new URL(request.url);
  if (request.method !== "POST" || !/\/(?:agent|oauth2)\/register$/u.test(pathname)) return;
  const body: unknown = yield* Effect.tryPromise({
    try: () => request.clone().json(),
    catch: () => new InvalidRequest({ message: "Send JSON" }),
  });
  if (pathname.endsWith("/oauth2/register")) {
    if (typeof body === "object" && body !== null && "backchannel_logout_uri" in body) {
      return yield* new InvalidRequest({ message: "backchannel_logout_uri does not work here" });
    }
    return;
  }
  yield* Schema.decodeUnknownEffect(RequestedCapabilities)(body).pipe(
    Effect.mapError(({ message }) => new InvalidRequest({ message })),
  );
});
