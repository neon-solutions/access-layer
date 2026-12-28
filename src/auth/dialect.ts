import { setImmediate } from "node:timers/promises";

import { type Context, Effect, Exit, Predicate, Scope } from "effect";
import type { SqlClient, SqlConnection } from "effect/sql";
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

interface EffectConnection extends DatabaseConnection {
  /** Set while a transaction holds a connection of its own. */
  reserved?: { readonly connection: SqlConnection.Connection; readonly scope: Scope.Closeable };
}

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
  const connect = (): EffectConnection => {
    const connection: EffectConnection = {
      executeQuery: async (query) => {
        const { reserved } = connection;
        return toResult(
          await run(
            reserved
              ? reserved.connection.executeRaw(query.sql, query.parameters)
              : sql.unsafe(query.sql, query.parameters).raw,
          ),
        );
      },
      streamQuery: () => {
        throw new Error("Streaming is not supported");
      },
    };
    return connection;
  };
  const finish = async (connection: EffectConnection, statement: "commit" | "rollback") => {
    const { reserved } = connection;
    if (!reserved) return;
    delete connection.reserved;
    await run(
      reserved.connection
        .executeRaw(statement, [])
        .pipe(Effect.onExit((exit) => Scope.close(reserved.scope, Exit.asVoid(exit)))),
    );
  };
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
      acquireConnection: async () => connect(),
      beginTransaction: async (connection: EffectConnection) => {
        const scope = await run(Scope.make());
        const reserved = await run(Scope.provide(sql.reserve, scope));
        connection.reserved = { connection: reserved, scope };
        await run(reserved.executeRaw("begin", []));
      },
      commitTransaction: (connection: EffectConnection) => finish(connection, "commit"),
      rollbackTransaction: (connection: EffectConnection) => finish(connection, "rollback"),
      releaseConnection: async () => {},
      destroy: async () => {},
    }),
  };
};
