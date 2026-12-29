import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { Forbidden } from "../api/errors.ts";
import { Auth } from "../auth/service.ts";
import { Features, Settings } from "../config.ts";
import { Team } from "../services/team.ts";
import { isForeignOrigin } from "./middleware.ts";

export const setupHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "setup",
  Effect.fn(function* (handlers) {
    const auth = yield* Auth;
    const settings = yield* Settings;
    const features = yield* Features;
    const team = yield* Team;
    return handlers.handleAll({
      status: () =>
        Effect.map(auth.needsSetup, (needsSetup) => ({
          needsSetup,
          setupTokenRequired: settings.setupToken !== undefined,
          signups: settings.signups,
          emailDelivery: features.emailDelivery,
          socialProviders: features.socialProviders,
          passkeys: features.passkeys,
          baseUrl: settings.baseUrl,
        })),
      start: Effect.fn("http.setup")(function* ({ payload }) {
        const { method, headers } = yield* HttpServerRequest.HttpServerRequest;
        // Otherwise any website could set up a server on the machine of its visitor.
        if (isForeignOrigin({ method, origin: headers["origin"], baseUrl: settings.baseUrl })) {
          return yield* new Forbidden({ message: `Set it up on ${settings.baseUrl}/setup` });
        }
        const session = yield* auth.setup({ ...payload, setupToken: payload.setupToken });
        const cookies = new Headers();
        for (const cookie of session.getSetCookie()) cookies.append("set-cookie", cookie);
        return HttpServerResponse.fromWeb(new Response(null, { status: 204, headers: cookies }));
      }),
      invitation: ({ params }) => team.invitation(params),
    });
  }),
);
