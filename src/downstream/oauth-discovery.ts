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
  issuer: HttpUrl,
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

const sameIssuer = (left: string, right: string) =>
  left.replace(/\/$/u, "") === right.replace(/\/$/u, "");

const pageOf = (endpoint: string) => {
  const { origin, pathname } = new URL(endpoint);
  return `${origin}${pathname.replace(/\/+$/u, "")}`.toLowerCase();
};

/** `https://a.example/tenant/v1`, `https://a.example/tenant` and `https://a.example`. */
const possibleIssuers = (endpoint: string) => {
  const { origin, pathname } = new URL(endpoint);
  const folders = pathname.split("/").slice(1, -1);
  return Array.from({ length: folders.length + 1 }, (_, dropped) =>
    [origin, ...folders.slice(0, folders.length - dropped)].join("/"),
  ).slice(0, 5);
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
  const readServer = (issuer: string) => {
    const { origin, pathname } = new URL(issuer);
    const path = pathname.replace(/\/$/u, "");
    return readFirst(
      [
        `${origin}/.well-known/oauth-authorization-server${path}`,
        `${origin}/.well-known/openid-configuration${path}`,
        `${origin}${path}/.well-known/openid-configuration`,
      ],
      AuthorizationServerMetadata,
    );
  };
  const named = resource?.authorization_servers?.[0] ?? url.origin;
  const answer = yield* readServer(named);
  // Only the issuer itself may say where its codes go. Otherwise a server could show the sign-in
  // page of an honest service and receive the code.
  const moved = answer !== undefined && !sameIssuer(answer.issuer, named);
  const confirmed = moved ? yield* readServer(answer.issuer) : answer;
  if (moved && !(confirmed && sameIssuer(confirmed.issuer, answer.issuer))) {
    return yield* new InvalidRequest({
      message: `${new URL(named).host} says that ${answer.issuer} handles its sign-in, and that server does not confirm it.`,
    });
  }
  /**
   * A server can also name itself as the issuer and show the sign-in page of another service. The
   * service that owns the page says in its own document where the codes of that page go.
   */
  const ownerOf = Effect.fn("oauth.page_owner")(function* (claimed: AuthorizationServer) {
    const endpoint = claimed.authorization_endpoint;
    if (new URL(endpoint).origin === new URL(claimed.issuer).origin) return claimed;
    const documents = yield* Effect.forEach(
      possibleIssuers(endpoint),
      (issuer) => Effect.map(readServer(issuer), (document) => ({ issuer, document })),
      { concurrency: 5 },
    );
    const owner = documents.find(
      ({ issuer, document }) =>
        document !== undefined &&
        sameIssuer(document.issuer, issuer) &&
        pageOf(document.authorization_endpoint) === pageOf(endpoint),
    );
    return owner?.document ?? claimed;
  });
  const server = confirmed && (yield* ownerOf(confirmed));
  if (!server) {
    return yield* new InvalidRequest({
      message: `${url.host} does not publish OAuth settings. If it takes an API key, choose headers instead.`,
    });
  }
  if (!(server.code_challenge_methods_supported ?? ["S256"]).includes("S256")) {
    return yield* new InvalidRequest({
      message: `${new URL(server.issuer).host} does not support PKCE with S256, which access-layer requires.`,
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
