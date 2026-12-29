import { Effect } from "effect";
import type { SqlClient, Statement } from "effect/sql";

import { Unavailable } from "../api/errors.ts";
import { randomToken } from "../core/keyring.ts";

export const newId = (prefix: string) => `${prefix}_${randomToken(12).replaceAll(/[-_]/gu, "x")}`;

/** A JSON parameter. The text cast keeps drivers from encoding the value a second time. */
export const jsonb = (sql: SqlClient.SqlClient, value: unknown) =>
  sql`${JSON.stringify(value)}::text::jsonb`;

export const isoDate = (date: Date) => date.toISOString();
export const isoDateOrNull = (date: Date | null) => date?.toISOString() ?? null;

/** Logs an infrastructure failure with its cause and hides the details from the caller. */
export const orUnavailable =
  (what: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Unavailable, R> =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logError(`${what} failed`, cause)),
      Effect.mapError(
        () => new Unavailable({ message: `${what} failed. The server log has the cause.` }),
      ),
    );

/**
 * Makes the changes of what one agent may do wait for each other until the transaction ends. It
 * comes before every other statement of the change, so that two changes never wait for each other.
 */
export const lockAgent = (sql: SqlClient.SqlClient, id: Statement.Fragment) =>
  sql`select id from agent where id = ${id} for no key update`;

/** For a statement that always returns a row. */
export const onlyRow = <A>(rows: ReadonlyArray<A>): Effect.Effect<A> =>
  rows[0] === undefined
    ? Effect.die(new Error("The database returned no row"))
    : Effect.succeed(rows[0]);

/** The first row, or `error` when there is none. */
export const firstOr = <A, E>(rows: ReadonlyArray<A>, error: E): Effect.Effect<A, E> =>
  rows[0] === undefined ? Effect.fail(error) : Effect.succeed(rows[0]);
