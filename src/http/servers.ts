import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import type { McpServer } from "../api/schema.ts";
import { Confirmations } from "../services/confirmations.ts";
import { Servers } from "../services/servers.ts";
import { admin, member } from "./session.ts";

/** Paths and queries can contain keys. */
const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : "");

/** People also paste keys instead of references, so members see only where a server is. */
const forMember = (server: McpServer): McpServer => ({
  ...server,
  url: server.url.replace(/^(https?:\/\/)(?:[^/?#]*@)?([^/?#]*)[^]*$/u, "$1$2"),
  headers: Object.fromEntries(Object.keys(server.headers).map((name) => [name, "(hidden)"])),
});

export const serversHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "servers",
  Effect.fn(function* (handlers) {
    const servers = yield* Servers;
    const confirmations = yield* Confirmations;
    return handlers.handleAll({
      list: Effect.fn("http.list_servers")(function* () {
        const { organizationId, isAdmin } = yield* member;
        const all = yield* servers.list({ organizationId });
        return isAdmin ? all : all.map(forMember);
      }),
      get: Effect.fn("http.get_server")(function* ({ params }) {
        const { organizationId, isAdmin } = yield* member;
        const server = yield* servers.get({ ...params, organizationId });
        return isAdmin ? server : forMember(server);
      }),
      // The address of a server gets the secrets that its settings name.
      create: Effect.fn("http.create_server")(function* ({ payload }) {
        const by = yield* admin;
        const { organizationId, actor } = by;
        yield* confirmations.confirm({
          by,
          action: "server.create",
          target: payload.name,
          detail: { host: hostOf(payload.url) },
          request: payload,
        });
        return yield* servers.create({ ...payload, organizationId, actor });
      }),
      update: Effect.fn("http.update_server")(function* ({ params, payload }) {
        const by = yield* admin;
        const { organizationId, actor } = by;
        const { name: _name, enabled: _enabled, ...connection } = payload;
        if (Object.keys(connection).length > 0) {
          const server = yield* servers.get({ ...params, organizationId });
          yield* confirmations.confirm({
            by,
            action: "server.update",
            target: server.name,
            detail: { host: hostOf(payload.url ?? server.url) },
            request: { ...params, ...payload },
          });
        }
        return yield* servers.update({ ...params, organizationId, actor, changes: payload });
      }),
      remove: ({ params }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          servers.remove({ ...params, organizationId, actor }),
        ),
      check: ({ params }) =>
        Effect.flatMap(member, ({ organizationId, isAdmin }) =>
          Effect.map(servers.check({ ...params, organizationId }), (server) =>
            isAdmin ? server : forMember(server),
          ),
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
