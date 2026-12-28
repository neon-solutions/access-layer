import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { CurrentViewer } from "../api/middleware.ts";
import { Team } from "../services/team.ts";
import { admin, member } from "./session.ts";

export const accountHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "account",
  Effect.fn(function* (handlers) {
    const team = yield* Team;
    return handlers.handleAll({
      me: () =>
        Effect.map(CurrentViewer, ({ userId, name, email, membership }) => ({
          id: userId,
          name,
          email,
          organization: membership
            ? {
                id: membership.organizationId,
                name: membership.organization,
                role: membership.role,
              }
            : null,
        })),
      overview: () =>
        Effect.flatMap(member, ({ organizationId, isAdmin, userId }) =>
          team.overview({ organizationId, userId: isAdmin ? undefined : userId }),
        ),
    });
  }),
);

export const teamHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "team",
  Effect.fn(function* (handlers) {
    const team = yield* Team;
    return handlers.handleAll({
      members: () => Effect.flatMap(member, team.members),
      invitations: () => Effect.flatMap(admin, team.invitations),
    });
  }),
);
