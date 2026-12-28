import type { Layer } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

/** A Postgres database. Create one with `postgres()` or `pglite()`. */
export interface Storage {
  readonly layer: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>;
}
