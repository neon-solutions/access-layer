import { setImmediate } from "node:timers/promises";

import { type Context, Effect, Predicate } from "effect";
import type { SqlClient } from "effect/sql";
import {
  type DatabaseConnection,
  type Dialect,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from "kysely";

const toResult = <R>(raw: unknown): QueryResult<R> => {
  if (Array.isArray(raw)) return { rows: raw };
  if (!Predicate.isReadonlyObject(raw)) return { rows: [] };
  const rows = Array.isArray(raw["rows"]) ? raw["rows"] : [];
  const affected = raw["rowCount"] ?? raw["affectedRows"];
  return typeof affected === "number" ? { rows, numAffectedRows: BigInt(affected) } : { rows };
};

/** Runs the queries of Better Auth on the same client as everything else. */
export const sqlClientDialect = (
  sql: SqlClient.SqlClient,
  // oxlint-disable-next-line anti-slop-effect/no-service-parameters -- Better Auth calls the dialect from promises, outside of any Effect.
  services: Context.Context<never>,
): Dialect & { readonly idle: () => Promise<void> } => {
  const runEffect = Effect.runPromiseWith(services);
  const pending = new Set<Promise<unknown>>();
  const run = async <A, E>(effect: Effect.Effect<A, E>) => {
    const result = runEffect(effect);
    pending.add(result);
    try {
      return await result;
    } finally {
      pending.delete(result);
    }
  };
  const connection: DatabaseConnection = {
    executeQuery: async (query) => toResult(await run(sql.unsafe(query.sql, query.parameters).raw)),
    streamQuery: () => {
      throw new Error("Streaming is not supported");
    },
  };
  const noTransactions = () => Promise.reject(new Error("Transactions are not supported"));
  return {
    /** Resolves when no query runs and none follows. Better Auth starts some in the background. */
    idle: async () => {
      while (pending.size > 0) {
        await Promise.allSettled(pending);
        await setImmediate();
      }
    },
    createAdapter: () => new PostgresAdapter(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createDriver: () => ({
      init: async () => {},
      acquireConnection: async () => connection,
      // Better Auth only starts one when its `database.transaction` option is on.
      beginTransaction: noTransactions,
      commitTransaction: noTransactions,
      rollbackTransaction: noTransactions,
      releaseConnection: async () => {},
      destroy: async () => {},
    }),
  };
};
