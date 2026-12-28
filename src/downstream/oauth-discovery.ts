import { Effect, Schema } from "effect";

import { InvalidRequest, UpstreamError } from "../api/errors.ts";
import type { DownstreamHttp } from "./http.ts";

const HttpUrl = Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s/]+/u));

const ResourceMetadata = Schema.Struct({
  resource: Schema.optionalKey(HttpUrl),
  authorization_servers: Schema.optionalKey(Schema.Array(HttpUrl)),
  scopes_supported: Schema.optionalKey(Schema.Array(Schema.String)),
});

const AuthorizationServerMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: HttpUrl,
  token_endpoint: HttpUrl,
  registration_endpoint: Schema.optionalKey(HttpUrl),
  scopes_supported: Schema.optionalKey(Schema.Array(Schema.String)),
  code_challenge_methods_supported: Schema.optionalKey(Schema.Array(Schema.String)),
  token_endpoint_auth_methods_supported: Schema.optionalKey(Schema.Array(Schema.String)),
  client_id_metadata_document_supported: Schema.optionalKey(Schema.Boolean),
  authorization_response_iss_parameter_supported: Schema.optionalKey(Schema.Boolean),
});
export type AuthorizationServer = typeof AuthorizationServerMetadata.Type;

/** `name="value"` pairs of a `WWW-Authenticate: Bearer` header. */
export const parseChallenge = (header: string | null | undefined) =>
  new Map(
    [...(header ?? "").matchAll(/([a-z_]+)="([^"]*)"/giu)].map(([, name = "", value = ""]) => [
      name.toLowerCase(),
      value,
    ]),
  );

const wellKnown = (url: URL, document: string) => {
  const path = url.pathname.replace(/\/$/u, "");
  return [`${url.origin}/.well-known/${document}${path}`, `${url.origin}/.well-known/${document}`];
};

/**
 * Finds out how to sign in to an MCP server, as its specification describes: the 401 response or
 * a well-known address names the authorization server, which publishes its endpoints.
 */
export const discoverOAuth = Effect.fn("oauth.discover")(function* ({
  serverUrl,
  send,
}: {
  readonly serverUrl: string;
  readonly send: DownstreamHttp["Service"]["send"];
}) {
  const url = new URL(serverUrl);

  const readFirst = <S extends Schema.ConstraintDecoder<unknown>>(
    addresses: ReadonlyArray<string>,
    schema: S,
  ) =>
    Effect.gen(function* () {
      for (const address of new Set(addresses)) {
        const response = yield* send(address, { headers: { accept: "application/json" } }).pipe(
          Effect.option,
        );
        if (response._tag === "None" || response.value.status !== 200) continue;
        const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
          response.value.body,
        ).pipe(Effect.option);
        if (decoded._tag === "Some") return decoded.value;
      }
      return undefined;
    });

  const probe = yield* send(serverUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }).pipe(Effect.mapError((error) => new UpstreamError({ message: error.message })));
  const challenge = parseChallenge(probe.headers.get("www-authenticate"));
  const announced = challenge.get("resource_metadata");

  const resource = yield* readFirst(
    [...(announced ? [announced] : []), ...wellKnown(url, "oauth-protected-resource")],
    ResourceMetadata,
  );
  const issuer = new URL(resource?.authorization_servers?.[0] ?? url.origin);
  const issuerPath = issuer.pathname.replace(/\/$/u, "");
  const server = yield* readFirst(
    [
      `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
      `${issuer.origin}/.well-known/openid-configuration${issuerPath}`,
      `${issuer.origin}${issuerPath}/.well-known/openid-configuration`,
    ],
    AuthorizationServerMetadata,
  );
  if (!server) {
    return yield* new InvalidRequest({
      message: `${url.host} does not publish OAuth settings. If it takes an API key, choose headers instead.`,
    });
  }
  if (!(server.code_challenge_methods_supported ?? ["S256"]).includes("S256")) {
    return yield* new InvalidRequest({
      message: `${issuer.host} does not support PKCE with S256, which access-layer requires.`,
    });
  }
  if (resource?.resource && new URL(resource.resource).origin !== url.origin) {
    return yield* new InvalidRequest({
      message: `${url.host} says that it is ${resource.resource}, so its tokens would be for another server.`,
    });
  }
  return {
    server,
    /** Tokens are asked for exactly this resource. */
    resource: resource?.resource ?? `${url.origin}${url.pathname}`,
    scope: challenge.get("scope") ?? resource?.scopes_supported?.join(" "),
  };
});
