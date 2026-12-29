import { Context } from "effect";
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";

import type { AgentIdentity } from "../services/agents.ts";
import type { Viewer } from "../auth/service.ts";
import {
  ConfirmationRequired,
  Forbidden,
  InvalidRequest,
  Unauthorized,
  Unavailable,
} from "./errors.ts";

export class CurrentViewer extends Context.Service<CurrentViewer, Viewer>()(
  "access-layer/CurrentViewer",
) {}

export class CurrentAgent extends Context.Service<CurrentAgent, AgentIdentity>()(
  "access-layer/CurrentAgent",
) {}

/** A signed-in user, by session cookie. What gives access can also need a confirmation. */
export class UserSession extends HttpApiMiddleware.Service<
  UserSession,
  { provides: CurrentViewer }
>()("access-layer/UserSession", {
  error: [Unauthorized, Forbidden, ConfirmationRequired, Unavailable],
}) {}

/** An agent, by token, OAuth access token or signed Agent Auth token. */
export class AgentCredential extends HttpApiMiddleware.Service<
  AgentCredential,
  { provides: CurrentAgent; clientError: Unauthorized }
>()("access-layer/AgentCredential", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: [Unauthorized, Unavailable],
}) {}

/** Turns input that does not match the schema into a readable error. */
export class ReadableErrors extends HttpApiMiddleware.Service<ReadableErrors>()(
  "access-layer/ReadableErrors",
  { error: InvalidRequest },
) {}
