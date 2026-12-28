import { Cache, Clock, Context, Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/sql";

import {
  Conflict,
  InvalidRequest,
  NotFound,
  SecretExpired,
  type Unavailable,
} from "../api/errors.ts";
import type { CreateProject, Project, Secret, UpdateSecret } from "../api/schema.ts";
import {
  DEFAULT_PROJECT,
  parseSecretPath,
  secretPath,
  secretReferences,
} from "../core/references.ts";
import { isoDate, isoDateOrNull, jsonb, newId, orUnavailable } from "../db/helpers.ts";
import { type Actor, Audit } from "./audit.ts";
import { secretKey, SecretValues } from "./secret-values.ts";

interface KnownValue {
  readonly organizationId: string;
  readonly id: string;
  readonly version: number;
}

interface SecretRow {
  readonly id: string;
  readonly project: string;
  readonly name: string;
  readonly note: string;
  readonly tags: ReadonlyArray<string>;
  readonly expires_at: Date | null;
  readonly version: number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

interface ProjectRow {
  readonly slug: string;
  readonly name: string;
  readonly note: string;
  readonly secrets: number;
  readonly created_at: Date;
}

export interface NamedSecret {
  readonly organizationId: string;
  readonly project: string;
  readonly name: string;
}

export interface SecretLookup {
  /** By path, such as `billing/STRIPE_KEY`. */
  readonly values: ReadonlyMap<string, string>;
  /** Why the other secrets have no value, in words for a person. */
  readonly problems: ReadonlyArray<string>;
}

/** Lists for agents and people load all secrets of an organization with their notes. */
const MAX_SECRETS = 2000;

const expiredMessage = (path: string, at: Date) =>
  `${path} expired on ${at.toISOString().slice(0, 10)}. Somebody has to renew it in access-layer.`;

const toProject = (row: ProjectRow): Project => ({
  slug: row.slug,
  name: row.name,
  note: row.note,
  secrets: Number(row.secrets),
  createdAt: isoDate(row.created_at),
});

/** The vault. It never decides who may read; callers check that first. */
export class Secrets extends Context.Service<
  Secrets,
  {
    readonly projects: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<ReadonlyArray<Project>, Unavailable>;
    readonly createProject: (
      input: CreateProject & { readonly organizationId: string; readonly actor: Actor },
    ) => Effect.Effect<Project, Conflict | Unavailable>;
    readonly updateProject: (input: {
      readonly organizationId: string;
      readonly slug: string;
      readonly name?: string | undefined;
      readonly note?: string | undefined;
      readonly actor: Actor;
    }) => Effect.Effect<Project, NotFound | Unavailable>;
    readonly removeProject: (input: {
      readonly organizationId: string;
      readonly slug: string;
      readonly actor: Actor;
    }) => Effect.Effect<void, NotFound | Conflict | Unavailable>;
    readonly list: (input: {
      readonly organizationId: string;
    }) => Effect.Effect<ReadonlyArray<Secret>, Unavailable>;
    readonly create: (
      input: NamedSecret & UpdateSecret & { readonly value: string; readonly actor: Actor },
    ) => Effect.Effect<Secret, Conflict | NotFound | Unavailable>;
    /**
     * Changes the value, the details or both. A new value without an expiry clears the old expiry,
     * which was about the old value.
     */
    readonly update: (
      input: NamedSecret & UpdateSecret & { readonly actor: Actor },
    ) => Effect.Effect<Secret, NotFound | InvalidRequest | Unavailable>;
    readonly read: (
      input: NamedSecret,
    ) => Effect.Effect<
      { readonly secret: Secret; readonly value: string },
      NotFound | SecretExpired | Unavailable
    >;
    /** Remembers that an agent knows a value. */
    readonly markSeen: (input: {
      readonly agentId: string;
      readonly secretId: string;
    }) => Effect.Effect<void, Unavailable>;
    /** The values that an agent has read, to keep them out of the audit log. */
    readonly seenBy: (input: {
      readonly organizationId: string;
      readonly agentId: string;
    }) => Effect.Effect<ReadonlyArray<string>, Unavailable>;
    readonly values: (input: {
      readonly organizationId: string;
      readonly paths: ReadonlyArray<string>;
    }) => Effect.Effect<SecretLookup, Unavailable>;
    readonly remove: (
      input: NamedSecret & { readonly actor: Actor },
    ) => Effect.Effect<void, NotFound | Conflict | Unavailable>;
  }
>()("access-layer/Secrets") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const audit = yield* Audit;
    const store = yield* SecretValues;

    /** For `seenBy`, which every tool call needs. A new value has a new version. */
    const known = yield* Cache.makeWith(
      ({ organizationId, id }: KnownValue) => store.get({ organizationId, key: secretKey(id) }),
      {
        capacity: 1_000,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : "0 millis"),
      },
    );

    const usage = Effect.fn("secrets.usage")(function* (organizationId: string) {
      const servers = yield* sql<{
        slug: string;
        url: string;
        headers: Record<string, string>;
        oauth: { clientSecret?: string };
      }>`select slug, url, headers, oauth from al_server where org_id = ${organizationId}
        order by slug`;
      const used = new Map<string, Array<string>>();
      for (const server of servers) {
        const paths = new Set(secretReferences([server.url, ...Object.values(server.headers)]));
        if (server.oauth.clientSecret) paths.add(server.oauth.clientSecret);
        for (const path of paths) used.set(path, [...(used.get(path) ?? []), server.slug]);
      }
      return used;
    }, orUnavailable("Reading the servers"));

    const toSecret = (
      row: SecretRow,
      used: ReadonlyMap<string, ReadonlyArray<string>>,
    ): Secret => ({
      id: row.id,
      project: row.project,
      name: row.name,
      note: row.note,
      tags: row.tags,
      expiresAt: isoDateOrNull(row.expires_at),
      version: row.version,
      usedBy: used.get(secretPath(row.project, row.name)) ?? [],
      createdAt: isoDate(row.created_at),
      updatedAt: isoDate(row.updated_at),
    });

    const missing = ({ project, name }: { project: string; name: string }) =>
      new NotFound({ message: `There is no secret ${secretPath(project, name)}` });

    const find = Effect.fn("secrets.find")(function* (input: NamedSecret) {
      const [row] = yield* sql<SecretRow>`select * from al_secret
        where org_id = ${input.organizationId} and project = ${input.project}
          and name = ${input.name}`.pipe(orUnavailable("Reading the secret"));
      return row ?? (yield* missing(input));
    });

    const ensureProject = Effect.fn("secrets.ensure_project")(function* (
      organizationId: string,
      slug: string,
    ) {
      if (slug === DEFAULT_PROJECT) {
        yield* sql`insert into al_project (org_id, slug, name)
          values (${organizationId}, ${slug}, 'Default') on conflict do nothing`.pipe(
          orUnavailable("Saving the project"),
        );
        return;
      }
      const [row] = yield* sql`select slug from al_project
        where org_id = ${organizationId} and slug = ${slug}`.pipe(
        orUnavailable("Reading the project"),
      );
      if (!row) return yield* new NotFound({ message: `There is no project named ${slug}` });
    });

    const projectRows = (organizationId: string) => sql`select p.*,
      (select count(*) from al_secret s where s.org_id = p.org_id and s.project = p.slug) as secrets
      from al_project p where p.org_id = ${organizationId}`;

    const expiry = (value: string | null | undefined) =>
      value === undefined || value === null ? null : new Date(value);

    return Secrets.of({
      projects: Effect.fn("secrets.projects")(function* ({ organizationId }) {
        const rows = yield* sql<ProjectRow>`${projectRows(organizationId)} order by p.slug`;
        return rows.map(toProject);
      }, orUnavailable("Reading the projects")),
      createProject: Effect.fn("secrets.create_project")(function* (input) {
        const [row] = yield* sql<ProjectRow>`insert into al_project (org_id, slug, name, note)
          values (${input.organizationId}, ${input.slug}, ${input.name}, ${input.note ?? ""})
          on conflict do nothing returning *, 0 as secrets`.pipe(
          orUnavailable("Saving the project"),
        );
        if (!row) {
          return yield* new Conflict({ message: `A project named ${input.slug} exists already` });
        }
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "project.create",
          target: input.slug,
        });
        return toProject(row);
      }, audit.together),
      updateProject: Effect.fn("secrets.update_project")(function* (input) {
        yield* sql`update al_project set
          name = coalesce(${input.name ?? null}::text, name),
          note = coalesce(${input.note ?? null}::text, note)
          where org_id = ${input.organizationId} and slug = ${input.slug}`.pipe(
          orUnavailable("Saving the project"),
        );
        const [row] = yield* sql<ProjectRow>`${projectRows(input.organizationId)}
          and p.slug = ${input.slug}`.pipe(orUnavailable("Reading the project"));
        if (!row)
          return yield* new NotFound({ message: `There is no project named ${input.slug}` });
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "project.update",
          target: input.slug,
        });
        return toProject(row);
      }, audit.together),
      removeProject: Effect.fn("secrets.remove_project")(function* (input) {
        const [row] = yield* sql<ProjectRow>`${projectRows(input.organizationId)}
          and p.slug = ${input.slug}`.pipe(orUnavailable("Reading the project"));
        if (!row)
          return yield* new NotFound({ message: `There is no project named ${input.slug}` });
        if (Number(row.secrets) > 0) {
          return yield* new Conflict({
            message: `${row.name} still has ${Number(row.secrets)} secrets. Delete them first.`,
          });
        }
        yield* sql`delete from al_project
          where org_id = ${input.organizationId} and slug = ${input.slug}`.pipe(
          orUnavailable("Deleting the project"),
        );
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: "project.delete",
          target: input.slug,
        });
      }, audit.together),
      list: Effect.fn("secrets.list")(function* ({ organizationId }) {
        const rows = yield* sql<SecretRow>`select * from al_secret
          where org_id = ${organizationId} order by project, name`.pipe(
          orUnavailable("Reading the secrets"),
        );
        const used = yield* usage(organizationId);
        return rows.map((row) => toSecret(row, used));
      }),
      create: Effect.fn("secrets.create")(function* (input) {
        const { organizationId, project, name } = input;
        yield* ensureProject(organizationId, project);
        const [all] = yield* sql<{ secrets: number }>`select count(*)::integer as secrets
          from al_secret where org_id = ${organizationId}`.pipe(
          orUnavailable("Reading the secrets"),
        );
        if ((all?.secrets ?? 0) >= MAX_SECRETS) {
          return yield* new Conflict({
            message: `An organization can have ${MAX_SECRETS} secrets. Delete one that nobody needs.`,
          });
        }
        const [row] = yield* sql<SecretRow>`insert into al_secret
            (id, org_id, project, name, note, tags, expires_at)
            values (${newId("sec")}, ${organizationId}, ${project}, ${name}, ${input.note ?? ""},
              ${jsonb(sql, [...new Set(input.tags ?? [])])}, ${expiry(input.expiresAt)})
            on conflict (org_id, project, name) do nothing returning *`.pipe(
          orUnavailable("Writing the secret"),
        );
        if (!row) {
          return yield* new Conflict({ message: `${secretPath(project, name)} exists already` });
        }
        yield* audit.record({
          organizationId,
          actor: input.actor,
          action: "secret.create",
          target: secretPath(project, name),
          detail: { version: row.version, expiresAt: isoDateOrNull(row.expires_at) },
        });
        // Last, because a rollback does not reach a store outside of the database.
        yield* store.put({ organizationId, key: secretKey(row.id), value: input.value });
        return toSecret(row, yield* usage(organizationId));
      }, audit.together),
      update: Effect.fn("secrets.update")(function* (input) {
        const { organizationId, project, name, value } = input;
        const changed = [
          ...(value === undefined ? [] : ["value"]),
          ...(input.note === undefined ? [] : ["note"]),
          ...(input.tags === undefined ? [] : ["tags"]),
          ...(input.expiresAt === undefined ? [] : ["expiresAt"]),
        ];
        if (changed.length === 0) {
          return yield* new InvalidRequest({ message: "Send a value or a detail to change" });
        }
        const setExpiry = input.expiresAt !== undefined || value !== undefined;
        // The row lock makes two writers take turns, so the version matches the value.
        const [row] = yield* sql<SecretRow>`update al_secret set
              version = version + ${value === undefined ? 0 : 1}::integer, updated_at = now(),
              note = coalesce(${input.note ?? null}::text, note),
              tags = coalesce(${input.tags ? JSON.stringify([...new Set(input.tags)]) : null}::text::jsonb, tags),
              expires_at = case when ${setExpiry}::boolean
                then ${expiry(input.expiresAt)}::timestamptz else expires_at end
              where org_id = ${organizationId} and project = ${project} and name = ${name}
              returning *`.pipe(orUnavailable("Writing the secret"));
        if (!row) return yield* missing(input);
        yield* audit.record({
          organizationId,
          actor: input.actor,
          action: "secret.update",
          target: secretPath(project, name),
          detail: { changed, version: row.version, expiresAt: isoDateOrNull(row.expires_at) },
        });
        if (value !== undefined) {
          yield* store.put({ organizationId, key: secretKey(row.id), value });
        }
        return toSecret(row, yield* usage(organizationId));
      }, audit.together),
      read: Effect.fn("secrets.read")(function* (input) {
        const row = yield* find(input);
        const now = yield* Clock.currentTimeMillis;
        const path = secretPath(input.project, input.name);
        if (row.expires_at !== null && row.expires_at.getTime() <= now) {
          return yield* new SecretExpired({ message: expiredMessage(path, row.expires_at) });
        }
        const value = yield* store.get({
          organizationId: input.organizationId,
          key: secretKey(row.id),
        });
        if (value === undefined) {
          return yield* new NotFound({ message: `${path} has no value` });
        }
        // Another store can change a value without a new version.
        const { organizationId } = input;
        yield* Cache.set(known, { organizationId, id: row.id, version: row.version }, value);
        return { secret: toSecret(row, yield* usage(input.organizationId)), value };
      }),
      markSeen: Effect.fn("secrets.mark_seen")(function* ({ agentId, secretId }) {
        yield* sql`insert into al_agent_secret (agent_id, secret_id)
          values (${agentId}, ${secretId}) on conflict do nothing`;
      }, orUnavailable("Reading the secret")),
      seenBy: Effect.fn("secrets.seen_by")(function* ({ organizationId, agentId }) {
        const rows = yield* sql<{ id: string; version: number }>`
          select secret.id, secret.version from al_agent_secret seen
            join al_secret secret on secret.id = seen.secret_id
          where seen.agent_id = ${agentId}`.pipe(orUnavailable("Reading the secrets"));
        const values = yield* Effect.forEach(
          rows,
          ({ id, version }) => Cache.get(known, { organizationId, id, version }),
          { concurrency: 8 },
        );
        return values.flatMap((value) => value ?? []);
      }),
      values: Effect.fn("secrets.values")(function* ({ organizationId, paths }) {
        if (paths.length === 0) return { values: new Map(), problems: [] };
        const rows = yield* sql<SecretRow>`select * from al_secret
          where org_id = ${organizationId}
            and name in ${sql.in(paths.map((path) => parseSecretPath(path).name))}`.pipe(
          orUnavailable("Reading the secrets"),
        );
        const now = yield* Clock.currentTimeMillis;
        const byPath = new Map(rows.map((row) => [secretPath(row.project, row.name), row]));
        const found = yield* Effect.forEach(
          paths,
          (path) =>
            Effect.gen(function* () {
              const row = byPath.get(path);
              if (!row) return { path, problem: `The vault has no secret ${path}` };
              if (row.expires_at !== null && row.expires_at.getTime() <= now) {
                return { path, problem: expiredMessage(path, row.expires_at) };
              }
              const value = yield* store.get({ organizationId, key: secretKey(row.id) });
              return value === undefined
                ? { path, problem: `${path} has no value` }
                : { path, value };
            }),
          { concurrency: 8 },
        );
        return {
          values: new Map(
            found.flatMap((entry) =>
              entry.value === undefined ? [] : [[entry.path, entry.value] as const],
            ),
          ),
          problems: found.flatMap((entry) => entry.problem ?? []),
        };
      }),
      remove: Effect.fn("secrets.remove")(function* (input) {
        const row = yield* find(input);
        const path = secretPath(input.project, input.name);
        const used = (yield* usage(input.organizationId)).get(path);
        if (used) {
          return yield* new Conflict({
            message: `${path} is used by ${used.join(", ")}. Remove it from there first.`,
          });
        }
        yield* sql`delete from al_secret where id = ${row.id}`.pipe(
          orUnavailable("Deleting the secret"),
          Effect.andThen(
            audit.record({
              organizationId: input.organizationId,
              actor: input.actor,
              action: "secret.delete",
              target: path,
            }),
          ),
          audit.together,
        );
        // After the commit, because a rollback does not bring back a value from another store.
        yield* store.remove({ organizationId: input.organizationId, key: secretKey(row.id) });
        // A caller that goes away must not leave the value behind.
      }, Effect.uninterruptible),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
