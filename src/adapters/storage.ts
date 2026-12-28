import type { Layer } from "effect";
import type { SqlClient } from "effect/sql";

/** A Postgres database. Create one with `postgres()` or `pglite()`. */
export interface Storage {
  readonly layer: Layer.Layer<SqlClient.SqlClient, unknown>;
}
