import { Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiMiddleware } from "effect/http-api";

import { Forbidden, InvalidRequest } from "../api/errors.ts";
import {
  AgentCredential,
  CurrentAgent,
  CurrentViewer,
  ReadableErrors,
  UserSession,
} from "../api/middleware.ts";
import { Auth } from "../auth/service.ts";
import { Settings } from "../config.ts";

/**
 * Cookies come along with requests from other sites, so a change has to come from our own pages.
 * Browsers always send `Origin` with these methods.
 */
export const isForeignOrigin = (input: {
  readonly method: string;
  readonly origin: string | undefined;
  readonly baseUrl: string;
}) =>
  !["GET", "HEAD", "OPTIONS"].includes(input.method) &&
  input.origin !== new URL(input.baseUrl).origin;

// oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- The class belongs to the API contract, which clients import.
const userSession = Layer.effect(
  UserSession,
  Effect.gen(function* () {
    const auth = yield* Auth;
    const settings = yield* Settings;
    return UserSession.of(
      Effect.fn("http.user_session")(function* (httpEffect) {
        const { method, headers } = yield* HttpServerRequest.HttpServerRequest;
        if (isForeignOrigin({ method, origin: headers["origin"], baseUrl: settings.baseUrl })) {
          return yield* new Forbidden({
            message: `Send this from ${settings.baseUrl}. Agents use the endpoints below /api/v1/agent.`,
          });
        }
        const viewer = yield* auth.viewer({ headers: new Headers(headers) });
        return yield* Effect.provideService(httpEffect, CurrentViewer, viewer);
      }),
    );
  }),
);

// oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- The class belongs to the API contract, which clients import.
const agentCredential = Layer.effect(
  AgentCredential,
  Effect.gen(function* () {
    const auth = yield* Auth;
    return AgentCredential.of({
      bearer: Effect.fn("http.agent_credential")(function* (httpEffect) {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        const agent = yield* auth.agent({ headers: new Headers(headers) });
        return yield* Effect.provideService(httpEffect, CurrentAgent, agent);
      }),
    });
  }),
);

const readableErrors = HttpApiMiddleware.layerSchemaErrorTransform(ReadableErrors, (error) =>
  error.kind === "Body" || error.kind === "ResponseHeaders"
    ? Effect.fail(error)
    : Effect.fail(new InvalidRequest({ message: error.cause.message })),
);

export const middlewareLayer = Layer.mergeAll(userSession, agentCredential, readableErrors);
