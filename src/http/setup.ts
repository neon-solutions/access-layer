import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { Auth } from "../auth/service.ts";
import { Features, Settings } from "../config.ts";
import { Team } from "../services/team.ts";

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
          baseUrl: settings.baseUrl,
        })),
      start: ({ payload }) =>
        auth.setup({ ...payload, setupToken: payload.setupToken }).pipe(
          Effect.map((headers) => {
            const cookies = new Headers();
            for (const cookie of headers.getSetCookie()) cookies.append("set-cookie", cookie);
            return HttpServerResponse.fromWeb(
              new Response(null, { status: 204, headers: cookies }),
            );
          }),
        ),
      invitation: ({ params }) => team.invitation(params),
    });
  }),
);
