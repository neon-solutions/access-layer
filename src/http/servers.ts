import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { Servers } from "../services/servers.ts";
import { admin, member } from "./session.ts";

export const serversHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "servers",
  Effect.fn(function* (handlers) {
    const servers = yield* Servers;
    return handlers.handleAll({
      list: () => Effect.flatMap(member, servers.list),
      get: ({ params }) =>
        Effect.flatMap(member, ({ organizationId }) => servers.get({ ...params, organizationId })),
      create: ({ payload }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          servers.create({ ...payload, organizationId, actor }),
        ),
      update: ({ params, payload }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          servers.update({ ...params, organizationId, actor, changes: payload }),
        ),
      remove: ({ params }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          servers.remove({ ...params, organizationId, actor }),
        ),
      check: ({ params }) =>
        Effect.flatMap(member, ({ organizationId }) =>
          servers.check({ ...params, organizationId }),
        ),
      connect: ({ params }) =>
        Effect.flatMap(admin, ({ organizationId, userId }) =>
          servers.connect({ ...params, organizationId, userId }),
        ).pipe(Effect.map((url) => ({ url }))),
      disconnect: ({ params }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          servers.disconnect({ ...params, organizationId, actor }),
        ),
    });
  }),
);
