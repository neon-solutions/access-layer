import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import { SqlClient } from "effect/sql";

import {
  Conflict,
  InvalidRequest,
  NotFound,
  type Unavailable,
  UpstreamError,
} from "../api/errors.ts";
import type { CreateServer, McpServer, UpdateServer } from "../api/schema.ts";
import { mapStrings, storable, truncate } from "../core/json.ts";
import { secretPath, secretReferences } from "../core/references.ts";
import { jsonb, newId, orUnavailable } from "../db/helpers.ts";
import { Connections } from "../downstream/connections.ts";
import { ServerOAuth } from "../downstream/oauth.ts";
import {
  type ServerRow,
  type ServerTarget,
  type StoredTool,
  toServer,
} from "../downstream/server-row.ts";
import { type Actor, Audit, systemActor } from "./audit.ts";
import { Secrets } from "./secrets.ts";

type Catalog = Pick<ServerRow, "slug" | "name" | "tools">;

interface ServerId {
  readonly organizationId: string;
  readonly id: string;
}

/** The first segment of `secrets.read.NAME`, so a server can't use it. */
const RESERVED_SLUGS = new Set(["secrets"]);

/** Tool lists come from servers that nobody has to trust, and as objects they take much memory. */
const CHECKS_AT_ONCE = 4; // The scheduled ones use half, so that people do not wait for them.
const CHECK_TIMEOUT = "30 seconds";
const MAX_TOOL_CHARACTERS = 100_000;
const MAX_CHARACTERS_OF_ALL_TOOLS = 2_000_000;

/** The server or its sign-in service can choose the text of an error. */
const statusMessage = (text: string) => storable(truncate(text, 1000));

/** The downstream MCP servers of an organization. */
export class Servers extends Context.Service<
  Servers,
  {
    readonly list: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<ReadonlyArray<McpServer>, Unavailable>;
    /** The rows with everything that a call needs. */
    readonly enabled: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<ReadonlyArray<Catalog>, Unavailable>;
    /** One tool of an enabled server, without reading the other ones. */
    readonly tool: (input: {
      readonly organizationId: string;
      readonly slug: string;
      readonly name: string;
    }) => Effect.Effect<
      { readonly server: ServerTarget; readonly tool: StoredTool } | undefined,
      Unavailable
    >;
    readonly get: (input: ServerId) => Effect.Effect<McpServer, NotFound | Unavailable>;
    readonly create: (
      input: CreateServer & { readonly organizationId: string; readonly actor: Actor },
    ) => Effect.Effect<McpServer, Conflict | InvalidRequest | Unavailable>;
    readonly update: (
      input: ServerId & { readonly changes: UpdateServer; readonly actor: Actor },
    ) => Effect.Effect<McpServer, InvalidRequest | NotFound | Unavailable>;
    readonly remove: (
      input: ServerId & { readonly actor: Actor },
    ) => Effect.Effect<void, NotFound | Unavailable>;
    /** Connects, reads the tools and stores the result. A failure is a status, not an error. */
    readonly check: (input: ServerId) => Effect.Effect<McpServer, NotFound | Unavailable>;
    readonly connect: (
      input: ServerId & { readonly userId: string },
    ) => Effect.Effect<string, InvalidRequest | NotFound | UpstreamError | Unavailable>;
    readonly finishConnect: (input: {
      readonly userId: string;
      readonly state: string;
      readonly code: string;
      readonly issuer: string | undefined;
      readonly actor: Actor;
    }) => Effect.Effect<McpServer, InvalidRequest | NotFound | UpstreamError | Unavailable>;
    readonly disconnect: (
      input: ServerId & { readonly actor: Actor },
    ) => Effect.Effect<McpServer, NotFound | Unavailable>;
    /** Records that a call found the credentials rejected. */
    readonly markNeedsAuth: (input: {
      readonly id: string;
      readonly message: string;
    }) => Effect.Effect<void, Unavailable>;
    /** Checks every enabled server that was not checked since `before`. */
    readonly checkAll: (input: {
      readonly before: Date;
    }) => Effect.Effect<{ readonly checked: number; readonly failed: number }, Unavailable>;
  }
>()("access-layer/Servers") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const audit = yield* Audit;
    const secrets = yield* Secrets;
    const oauth = yield* ServerOAuth;
    const connections = yield* Connections;

    const withExpiry = sql`select s.*, o.expires_at from al_server s
      left join al_server_oauth o on o.server_id = s.id`;

    const find = Effect.fn("servers.find")(function* ({ organizationId, id }: ServerId) {
      const [row] = yield* sql<ServerRow>`${withExpiry}
        where s.org_id = ${organizationId} and s.id = ${id}`.pipe(
        orUnavailable("Reading the server"),
      );
      if (!row) return yield* new NotFound({ message: "There is no such server" });
      return row;
    });

    const validate = Effect.fn("servers.validate")(function* (input: {
      readonly organizationId: string;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly clientSecret: string | undefined;
    }) {
      if (!URL.canParse(input.url)) {
        return yield* new InvalidRequest({ message: "Enter a complete URL" });
      }
      for (const [name, value] of Object.entries(input.headers)) {
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u.test(name) || /[\r\n]/u.test(value)) {
          return yield* new InvalidRequest({ message: `${name} is not a valid header` });
        }
      }
      const paths = [
        ...secretReferences([input.url, ...Object.values(input.headers)]),
        ...(input.clientSecret === undefined ? [] : [input.clientSecret]),
      ];
      const known = new Set(
        (yield* secrets.list({ organizationId: input.organizationId })).map(({ project, name }) =>
          secretPath(project, name),
        ),
      );
      const missing = paths.filter((path) => !known.has(path));
      if (missing.length > 0) {
        return yield* new InvalidRequest({
          message: `Add ${missing.join(", ")} to the vault first`,
        });
      }
    });

    /** The searches of agents load the tools of all servers of their organization. */
    const requireRoom = Effect.fn("servers.require_room")(function* (
      server: ServerRow,
      tools: ReadonlyArray<StoredTool>,
    ) {
      const sizes = tools.map((tool) => ({ name: tool.name, size: JSON.stringify(tool).length }));
      const largest = sizes.find(({ size }) => size > MAX_TOOL_CHARACTERS);
      if (largest) {
        return yield* new UpstreamError({
          message: `${server.name} describes its tool ${largest.name.slice(0, 100)} with ${largest.size} characters, and the limit is ${MAX_TOOL_CHARACTERS}`,
        });
      }
      const [others] = yield* sql<{ characters: string }>`
        select coalesce(sum(length(tools::text)), 0) as characters from al_server
          where org_id = ${server.org_id} and id <> ${server.id}`.pipe(
        orUnavailable("Reading the servers"),
      );
      const all = sizes.reduce((sum, { size }) => sum + size, Number(others?.characters));
      if (all > MAX_CHARACTERS_OF_ALL_TOOLS) {
        return yield* new UpstreamError({
          message: `With ${server.name}, the descriptions of all tools have ${all} characters, and the limit is ${MAX_CHARACTERS_OF_ALL_TOOLS}. Remove a server that nobody needs.`,
        });
      }
    });

    const checks = yield* Semaphore.make(CHECKS_AT_ONCE);
    const probe = Effect.fn("servers.probe")(
      function* (server: ServerRow) {
        const result = yield* connections.listTools(server).pipe(
          Effect.timeoutOrElse({
            duration: CHECK_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new UpstreamError({ message: `${server.name} did not list its tools in time` }),
              ),
          }),
          Effect.tap(({ tools }) => requireRoom(server, tools)),
          Effect.map(({ protocol, tools }) => ({
            status: "connected" as const,
            message: null,
            protocol,
            tools: mapStrings(tools, storable),
          })),
          // Such as a list that is nested too deeply for the functions that read it.
          Effect.catchDefect((defect) =>
            Effect.logError(`Reading the tools of ${server.id} failed`, defect).pipe(
              Effect.andThen(
                new UpstreamError({
                  message: `access-layer cannot read the tools of ${server.name}`,
                }),
              ),
            ),
          ),
          Effect.catchTags({
            SignInRequired: ({ message }) =>
              Effect.succeed({ status: "needs_auth" as const, message: statusMessage(message) }),
            UpstreamError: ({ message }) =>
              Effect.succeed({ status: "error" as const, message: statusMessage(message) }),
          }),
        );
        const now = new Date(yield* Clock.currentTimeMillis);
        // A changed server gets a check of its own, so an old answer must not overwrite it.
        const saved = yield* (
          result.status === "connected"
            ? sql`update al_server set status = 'connected', status_message = null,
              checked_at = ${now}, protocol = ${result.protocol}, tools = ${jsonb(sql, result.tools)}
              where id = ${server.id} and revision = ${server.revision} returning id`
            : sql`update al_server set status = ${result.status},
              status_message = ${result.message}, checked_at = ${now}
              where id = ${server.id} and revision = ${server.revision} returning id`
        ).pipe(orUnavailable("Saving the server"));
        if (saved.length > 0 && result.status !== server.status) {
          yield* audit.record({
            organizationId: server.org_id,
            actor: systemActor,
            action: "server.status",
            target: server.slug,
            outcome: result.status === "connected" ? "ok" : "error",
            detail: { from: server.status, to: result.status, message: result.message },
          });
        }
        return result.status;
      },
      (check) => checks.withPermit(check),
    );

    const check: Servers["Service"]["check"] = Effect.fn("servers.check")(function* (input) {
      yield* probe(yield* find(input));
      return toServer(yield* find(input));
    });

    return Servers.of({
      list: Effect.fn("servers.list")(function* ({ organizationId }) {
        const rows = yield* sql<ServerRow>`${withExpiry}
          where s.org_id = ${organizationId} order by s.name`;
        return rows.map((row) => toServer(row, { schemas: false }));
      }, orUnavailable("Reading the servers")),
      enabled: Effect.fn("servers.enabled")(function* ({ organizationId }) {
        return yield* sql<Catalog>`select slug, name, tools from al_server
          where org_id = ${organizationId} and enabled order by slug`;
      }, orUnavailable("Reading the servers")),
      tool: Effect.fn("servers.tool")(function* ({ organizationId, slug, name }) {
        const [row] = yield* sql<ServerTarget & { tool: StoredTool }>`select s.id, s.org_id, s.slug,
          s.name, s.url, s.auth, s.headers, s.revision, s.protocol, t.tool
          from al_server s cross join lateral jsonb_array_elements(s.tools) as t (tool)
          where s.org_id = ${organizationId} and s.slug = ${slug} and s.enabled
            and t.tool ->> 'name' = ${name} limit 1`;
        return row && { server: row, tool: row.tool };
      }, orUnavailable("Reading the server")),
      get: Effect.fn("servers.get")(function* (input) {
        return toServer(yield* find(input));
      }),
      create: Effect.fn("servers.create")(function* (input) {
        if (RESERVED_SLUGS.has(input.slug)) {
          return yield* new InvalidRequest({ message: `${input.slug} is reserved` });
        }
        const headers = input.headers ?? {};
        const oauthConfig = input.oauth ?? {};
        yield* validate({
          organizationId: input.organizationId,
          url: input.url,
          headers,
          clientSecret: oauthConfig.clientSecret,
        });
        const id = newId("srv");
        yield* Effect.gen(function* () {
          const created = yield* sql`insert into al_server
            (id, org_id, slug, name, url, auth, headers, oauth, status)
            values (${id}, ${input.organizationId}, ${input.slug}, ${input.name}, ${input.url},
              ${input.auth}, ${jsonb(sql, headers)}, ${jsonb(sql, oauthConfig)},
              ${input.auth === "oauth" ? "needs_auth" : "unknown"})
            on conflict (org_id, slug) do nothing returning id`.pipe(
            orUnavailable("Saving the server"),
          );
          if (created.length === 0) {
            return yield* new Conflict({ message: `A server named ${input.slug} exists already` });
          }
          yield* audit.record({
            organizationId: input.organizationId,
            actor: input.actor,
            action: "server.create",
            target: input.slug,
            detail: { url: input.url, auth: input.auth, headers: Object.keys(headers) },
          });
        }).pipe(audit.together);
        const target = { organizationId: input.organizationId, id };
        const status =
          input.auth === "oauth" ? Effect.map(find(target), (row) => toServer(row)) : check(target);
        return yield* Effect.catchTag(status, "NotFound", () =>
          Effect.fail(new Conflict({ message: "The server was removed during setup" })),
        );
      }),
      update: Effect.fn("servers.update")(function* ({ changes, actor, ...target }) {
        const current = yield* find(target);
        const next = {
          name: changes.name ?? current.name,
          url: changes.url ?? current.url,
          auth: changes.auth ?? current.auth,
          headers: changes.headers ?? current.headers,
          oauth: changes.oauth ?? current.oauth,
          enabled: changes.enabled ?? current.enabled,
        };
        yield* validate({
          organizationId: target.organizationId,
          url: next.url,
          headers: next.headers,
          clientSecret: next.oauth.clientSecret,
        });
        // Tokens were issued for one server and must not reach another one.
        const moved = next.url !== current.url || next.auth !== current.auth;
        yield* sql`update al_server set name = ${next.name}, url = ${next.url},
          auth = ${next.auth}, headers = ${jsonb(sql, next.headers)},
          oauth = ${jsonb(sql, next.oauth)}, enabled = ${next.enabled}, revision = revision + 1
          where id = ${current.id}`.pipe(
          orUnavailable("Saving the server"),
          Effect.andThen(
            audit.record({
              organizationId: target.organizationId,
              actor,
              action: "server.update",
              target: current.slug,
              detail: { changed: Object.keys(changes) },
            }),
          ),
          Effect.andThen(moved ? oauth.disconnect(current) : Effect.void),
          audit.together,
        );
        if (!next.enabled) return toServer(yield* find(target));
        return yield* check(target);
      }),
      remove: Effect.fn("servers.remove")(function* ({ actor, ...target }) {
        const server = yield* find(target);
        yield* sql`delete from al_server where id = ${server.id}`.pipe(
          orUnavailable("Deleting the server"),
          Effect.andThen(
            audit.record({
              organizationId: target.organizationId,
              actor,
              action: "server.delete",
              target: server.slug,
            }),
          ),
          Effect.andThen(oauth.disconnect(server)),
          audit.together,
        );
      }),
      check,
      connect: Effect.fn("servers.connect")(function* ({ userId, ...target }) {
        const server = yield* find(target);
        if (server.auth !== "oauth") {
          return yield* new InvalidRequest({ message: `${server.name} does not use OAuth` });
        }
        return yield* oauth.start({ server, userId });
      }),
      finishConnect: Effect.fn("servers.finish_connect")(function* ({ actor, ...callback }) {
        const { serverId, organizationId } = yield* oauth.finish(callback);
        const target = { organizationId, id: serverId };
        const server = yield* find(target);
        yield* sql`update al_server set revision = revision + 1 where id = ${serverId}`.pipe(
          orUnavailable("Saving the server"),
          Effect.andThen(
            audit.record({
              organizationId,
              actor,
              action: "server.connect",
              target: server.slug,
            }),
          ),
          audit.together,
        );
        return yield* check(target);
      }),
      disconnect: Effect.fn("servers.disconnect")(function* ({ actor, ...target }) {
        const server = yield* find(target);
        yield* sql`update al_server set status = 'needs_auth', revision = revision + 1,
          status_message = 'Nobody has signed in to this server yet'
          where id = ${server.id}`.pipe(
          orUnavailable("Saving the server"),
          Effect.andThen(
            audit.record({
              organizationId: target.organizationId,
              actor,
              action: "server.disconnect",
              target: server.slug,
            }),
          ),
          Effect.andThen(oauth.disconnect(server)),
          audit.together,
        );
        return toServer(yield* find(target));
      }),
      markNeedsAuth: Effect.fn("servers.mark_needs_auth")(function* ({ id, message }) {
        yield* sql`update al_server set status = 'needs_auth', status_message = ${statusMessage(message)}
          where id = ${id}`;
      }, orUnavailable("Saving the server")),
      checkAll: Effect.fn("servers.check_all")(function* ({ before }) {
        // Without the tools, because this reads the servers of all organizations.
        const rows = yield* sql<{ id: string; org_id: string }>`select id, org_id from al_server
          where enabled and (checked_at is null or checked_at < ${before})`.pipe(
          orUnavailable("Reading the servers"),
        );
        const statuses = yield* Effect.forEach(
          rows,
          ({ id, org_id }) =>
            find({ organizationId: org_id, id }).pipe(
              Effect.flatMap(probe),
              // Somebody removed it in the meantime.
              Effect.catchTag("NotFound", () => Effect.succeed("connected" as const)),
              // The servers of other organizations still need their check.
              Effect.catchCause((cause) =>
                Effect.as(Effect.logError(`Checking ${id} failed`, cause), "error" as const),
              ),
            ),
          { concurrency: CHECKS_AT_ONCE / 2 },
        );
        return {
          checked: statuses.length,
          failed: statuses.filter((status) => status !== "connected").length,
        };
      }),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
