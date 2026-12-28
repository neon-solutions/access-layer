import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

import type { SecretStore } from "../adapters/contracts.ts";
import { Unavailable } from "../api/errors.ts";
import { Keyring } from "../core/keyring.ts";
import { orUnavailable } from "../db/helpers.ts";

export interface ValueKey {
  readonly organizationId: string;
  readonly key: string;
}

/** Where a vault secret and the tokens of a server are in the store. */
export const secretKey = (secretId: string) => `secret/${secretId}`;
export const serverTokensKey = (serverId: string) => `server-tokens/${serverId}`;

class StoreFailed extends Schema.TaggedError<StoreFailed>()("StoreFailed", {
  cause: Schema.Defect(),
}) {}

/** Confidential values: vault secrets and the tokens of downstream servers. */
// oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- It has one layer per kind of store.
export class SecretValues extends Context.Service<
  SecretValues,
  {
    readonly get: (key: ValueKey) => Effect.Effect<string | undefined, Unavailable>;
    readonly put: (
      entry: ValueKey & { readonly value: string },
    ) => Effect.Effect<void, Unavailable>;
    readonly remove: (key: ValueKey) => Effect.Effect<void, Unavailable>;
  }
>()("access-layer/SecretValues") {
  /** Encrypted in the database. */
  static readonly makeDatabase = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const keyring = yield* Keyring;
    const context = ({ organizationId, key }: ValueKey) => `${organizationId}/${key}`;
    return SecretValues.of({
      get: Effect.fn("secret_values.get")(function* (key) {
        const [row] = yield* sql<{ value: string }>`select value from al_secret_value
          where org_id = ${key.organizationId} and key = ${key.key}`;
        if (!row) return undefined;
        return yield* keyring.decrypt({ value: row.value, context: context(key) });
      }, orUnavailable("Reading from the secret store")),
      put: Effect.fn("secret_values.put")(function* ({ value, ...key }) {
        const encrypted = yield* keyring.encrypt({ value, context: context(key) });
        yield* sql`insert into al_secret_value (org_id, key, value)
          values (${key.organizationId}, ${key.key}, ${encrypted})
          on conflict (org_id, key) do update set value = excluded.value, updated_at = now()`;
      }, orUnavailable("Writing to the secret store")),
      remove: Effect.fn("secret_values.remove")(function* (key) {
        yield* sql`delete from al_secret_value
          where org_id = ${key.organizationId} and key = ${key.key}`;
      }, orUnavailable("Deleting from the secret store")),
    });
  });

  static readonly layerDatabase = Layer.effect(this, this.makeDatabase);

  static readonly layerAdapter = (store: SecretStore) => {
    const call = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => new StoreFailed({ cause }) });
    return Layer.succeed(this, {
      get: Effect.fn("secret_values.get")(
        (key: ValueKey) => call(() => store.get(key)),
        orUnavailable("Reading from the secret store"),
      ),
      put: Effect.fn("secret_values.put")(
        (entry: ValueKey & { readonly value: string }) => call(() => store.put(entry)),
        orUnavailable("Writing to the secret store"),
      ),
      remove: Effect.fn("secret_values.remove")(
        (key: ValueKey) => call(() => store.remove(key)),
        orUnavailable("Deleting from the secret store"),
      ),
    });
  };
}

/** Encrypts everything that stays again with the current key, after the operator changed it. */
export const reencryptValues = Effect.fn("secret_values.reencrypt")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const keyring = yield* Keyring;
  const current = `v1.${keyring.currentKeyId}.%`;
  const renew = (value: string, context: string) =>
    keyring
      .decrypt({ value, context })
      .pipe(Effect.flatMap((plain) => keyring.encrypt({ value: plain, context })));

  const values = yield* sql<{ org_id: string; key: string; value: string }>`
    select org_id, key, value from al_secret_value where value not like ${current}`;
  for (const row of values) {
    const encrypted = yield* renew(row.value, `${row.org_id}/${row.key}`);
    // Matching the old value keeps a change that happened in the meantime.
    yield* sql`update al_secret_value set value = ${encrypted}
      where org_id = ${row.org_id} and key = ${row.key} and value = ${row.value}`;
  }
  const approvals = yield* sql<{ id: string; arguments: string }>`
    select id, arguments from al_approval where arguments not like ${current}`;
  for (const row of approvals) {
    const encrypted = yield* renew(row.arguments, `approval/${row.id}`);
    yield* sql`update al_approval set arguments = ${encrypted} where id = ${row.id}`;
  }
  return values.length;
});
