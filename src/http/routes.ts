import { ByteSize, Effect, Layer, Option } from "effect";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import type { Ui } from "../adapters/contracts.ts";
import { InvalidRequest } from "../api/errors.ts";
import { Auth } from "../auth/service.ts";
import { Settings } from "../config.ts";
import { CALLBACK_PATH, CLIENT_METADATA_PATH, clientMetadata } from "../downstream/oauth.ts";
import { MCP_PATH } from "../mcp/server.ts";
import { Maintenance } from "../services/maintenance.ts";
import { Servers } from "../services/servers.ts";

export const MAINTAIN_PATH = "/internal/maintain";

const json = (body: unknown, options?: HttpServerResponse.Options.WithContentType) =>
  HttpServerResponse.jsonUnsafe(body, options);

const unavailable = <E extends { readonly message: string }, R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.catch(effect, ({ message }) =>
    Effect.succeed(json({ error: "unavailable", message }, { status: 503 })),
  );

/** Sign-in and setup read a body before they know who sent it, so no body may fill the memory. */
export const bodyLimit = HttpRouter.middleware(
  (answer) => Effect.provideService(answer, HttpServerRequest.MaxBodySize, ByteSize.megabytes(2)),
  { global: true },
);

/** What Better Auth stores comes partly from people without an account. */
const AUTH_BODY = ByteSize.kilobytes(64);

/** Better Auth reads the body itself, so the limit has to apply before that. */
const toLimitedRequest = Effect.fn("http.limited_request")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const { source, method, headers } = request;
  const target =
    source instanceof Request
      ? source.url
      : Option.getOrUndefined(HttpServerRequest.toURL(request));
  if (method === "GET" || method === "HEAD" || target === undefined) {
    return yield* HttpServerRequest.toWeb(request);
  }
  const body = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, AUTH_BODY),
  );
  // A request without a body has to stay one, because an empty text is not JSON.
  return new Request(target, { method, headers, body: body.byteLength === 0 ? null : body });
});

/** Better Auth, OAuth discovery, the way back from downstream sign-ins, and maintenance. */
export const routes = HttpRouter.use(
  Effect.fn(function* (router) {
    const auth = yield* Auth;
    const settings = yield* Settings;
    const servers = yield* Servers;
    const maintenance = yield* Maintenance;
    const { baseUrl } = settings;

    yield* router.add("GET", "/healthz", json({ status: "ok" }));

    yield* router.add(
      "*",
      "/api/auth/*",
      HttpServerRequest.HttpServerRequest.pipe(
        Effect.flatMap(toLimitedRequest),
        Effect.flatMap(auth.handle),
        Effect.map((response) => HttpServerResponse.fromWeb(response)),
        Effect.catchTags({
          InvalidRequest: ({ message }) =>
            Effect.succeed(json({ error: "invalid_request", message }, { status: 400 })),
          // The answer of the error itself, such as 413 for a body that is too large.
          HttpServerError: HttpServerRespondable.toResponse,
        }),
        unavailable,
      ),
    );

    const authorizationServer = HttpServerRequest.HttpServerRequest.pipe(
      Effect.flatMap(HttpServerRequest.toWeb),
      Effect.flatMap(auth.authorizationServerMetadata),
      Effect.map((response) => HttpServerResponse.fromWeb(response)),
      unavailable,
    );
    yield* router.add("GET", "/.well-known/oauth-authorization-server", authorizationServer);
    yield* router.add(
      "GET",
      "/.well-known/oauth-authorization-server/api/auth",
      authorizationServer,
    );

    const protectedResource = json({
      resource: `${baseUrl}${MCP_PATH}`,
      authorization_servers: [`${baseUrl}/api/auth`],
      scopes_supported: ["mcp", "offline_access"],
      bearer_methods_supported: ["header"],
      resource_name: "access-layer",
    });
    yield* router.add("GET", "/.well-known/oauth-protected-resource", protectedResource);
    yield* router.add("GET", `/.well-known/oauth-protected-resource${MCP_PATH}`, protectedResource);
    yield* router.add(
      "GET",
      "/.well-known/agent-configuration",
      auth.agentConfiguration.pipe(
        Effect.map((configuration) => json(configuration)),
        unavailable,
      ),
    );

    yield* router.add(
      "GET",
      CLIENT_METADATA_PATH,
      json({ client_id: `${baseUrl}${CLIENT_METADATA_PATH}`, ...clientMetadata(baseUrl) }),
    );

    yield* router.add(
      "GET",
      CALLBACK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const query = new URL(request.url, baseUrl).searchParams;
        const viewer = yield* auth.viewer({ headers: new Headers(request.headers) });
        const [state, code] = [query.get("state"), query.get("code")];
        if (!state || !code) {
          return yield* new InvalidRequest({
            message:
              query.get("error_description") ?? query.get("error") ?? "The sign-in was cancelled",
          });
        }
        const server = yield* servers.finishConnect({
          userId: viewer.userId,
          state,
          code,
          issuer: query.get("iss") ?? undefined,
          actor: { type: "user", id: viewer.userId, name: viewer.name },
        });
        return HttpServerResponse.redirect(`${baseUrl}/servers/${server.id}`, { status: 303 });
      }).pipe(
        Effect.catch(({ message }) =>
          Effect.succeed(
            HttpServerResponse.redirect(
              `${baseUrl}/servers?error=${encodeURIComponent(message.slice(0, 500))}`,
              { status: 303 },
            ),
          ),
        ),
      ),
    );

    // Safe without a credential: it takes no input, and it runs at most once a minute.
    yield* router.add(
      "POST",
      MAINTAIN_PATH,
      maintenance.run.pipe(
        Effect.map(({ ran }) => json({ ran })),
        unavailable,
      ),
    );
  }),
);

/** The web app. Unknown paths belong to its router, so they get its start page. */
export const uiRoutes = (ui: Ui | undefined) =>
  HttpRouter.add(
    "GET",
    "/*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { pathname } = new URL(request.url, "http://localhost");
      const reserved = /^\/(?:api|mcp|internal|\.well-known|oauth)(?:\/|$)/u.test(pathname);
      const response =
        ui && !reserved
          ? ui.serve({ pathname, acceptEncoding: request.headers["accept-encoding"] ?? "" })
          : undefined;
      return response
        ? HttpServerResponse.fromWeb(response)
        : json({ error: "not_found" }, { status: 404 });
    }),
  );

export const routesLayer = (ui: Ui | undefined) => Layer.mergeAll(routes, uiRoutes(ui));
