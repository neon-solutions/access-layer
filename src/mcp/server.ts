import { Effect, Layer, Option, Schema } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import {
  HttpEffect,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import { CurrentAgent } from "../api/middleware.ts";
import { Auth } from "../auth/service.ts";
import { Settings } from "../config.ts";
import { accessToolkit, accessToolkitLayer } from "./tools.ts";
import { VERSION } from "../version.ts";

export const MCP_PATH = "/mcp";
const SESSION_HEADER = "mcp-session-id";
const VERSION_HEADER = "mcp-protocol-version";
const STATELESS_VERSION = McpProtocol.v2026_07_28.protocolVersion;

const Message = Schema.fromJsonString(Schema.Struct({ method: Schema.optionalKey(Schema.String) }));

/**
 * Protocol versions before 2026-07-28 have sessions, which the Effect server keeps in memory. A
 * serverless host sends the next request to another instance, or restarts in between. So every
 * request gets a new session of its own here, and clients never see a session ID. Nothing is lost,
 * because the tools keep no state in a session.
 */
const withoutSessions = Effect.fn("mcp.without_sessions")(function* <E>(
  handle: Effect.Effect<HttpServerResponse.HttpServerResponse, E, CurrentAgent>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.method !== "POST" || request.headers[VERSION_HEADER] === STATELESS_VERSION) {
    return yield* handle;
  }
  const body = yield* request.text;
  // A handler of its own for each inner request, because the server sets the session header
  // while the response leaves.
  const inner = HttpEffect.toWebHandlerWith<CurrentAgent, CurrentAgent>(
    yield* Effect.context<CurrentAgent>(),
  )(Effect.interruptible(handle));
  const send = (text: string, extra: Readonly<Record<string, string>> = {}) => {
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    headers.delete(SESSION_HEADER);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    const url = new URL(request.url, "http://localhost");
    return Effect.promise((signal) =>
      inner(new Request(url, { method: "POST", headers, body: text, signal })),
    );
  };
  const answer = (response: Response) => {
    const headers = new Headers(response.headers);
    headers.delete(SESSION_HEADER);
    return HttpServerResponse.fromWeb(
      new Response(response.body, { status: response.status, headers }),
    );
  };
  const message = Schema.decodeOption(Message)(body);
  if (Option.isSome(message) && message.value.method === "initialize") {
    return answer(yield* send(body));
  }
  const protocolVersion =
    request.headers[VERSION_HEADER] ?? McpProtocol.v2025_03_26.protocolVersion;
  const started = yield* send(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "session",
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "client", version: "0" } },
    }),
  );
  const session = started.headers.get(SESSION_HEADER);
  if (session === null) return answer(started);
  yield* Effect.promise(() => started.arrayBuffer());
  return answer(yield* send(body, { [SESSION_HEADER]: session }));
});

/** Signs the agent in before the MCP server sees the request. */
const signIn = HttpRouter.middleware<{ provides: CurrentAgent }>()(
  Effect.gen(function* () {
    const auth = yield* Auth;
    const settings = yield* Settings;
    const challenge = `Bearer resource_metadata="${settings.baseUrl}/.well-known/oauth-protected-resource${MCP_PATH}", scope="mcp offline_access"`;
    return (handle) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        const agent = yield* auth.agent({ headers: new Headers(headers) });
        return yield* withoutSessions(handle).pipe(Effect.provideService(CurrentAgent, agent));
      }).pipe(
        Effect.catchTags({
          Unauthorized: ({ message }) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { error: "invalid_token", error_description: message },
                { status: 401, headers: { "www-authenticate": challenge } },
              ),
            ),
          Unavailable: ({ message }) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe({ error: "unavailable", message }, { status: 503 }),
            ),
          // The answer of the error itself, such as 413 for a body that is too large.
          HttpServerError: HttpServerRespondable.toResponse,
        }),
      );
  }),
);

export const mcpLayer = Layer.unwrap(
  Effect.gen(function* () {
    const settings = yield* Settings;
    return McpServer.layerHttp({
      name: "access-layer",
      version: VERSION,
      instructions:
        "One endpoint for the MCP tools and secrets that this agent may use. Find tools with `search` and call them from code with `execute`. `list_secrets` shows which secrets exist and how to pass them to a program without seeing their values. Ask for missing access with `request_access`.",
      path: MCP_PATH,
      protocols: [
        McpProtocol.v2026_07_28,
        McpProtocol.v2025_11_25,
        McpProtocol.v2025_06_18,
        McpProtocol.v2025_03_26,
        McpProtocol.v2024_11_05,
      ],
      allowedOrigins: [new URL(settings.baseUrl).origin],
      allowSubscriptions: false,
      maxSessions: 1000,
      registrations: McpServer.toolkit(accessToolkit).pipe(Layer.provide(accessToolkitLayer)),
    });
  }),
).pipe(Layer.provide(signIn.layer));
