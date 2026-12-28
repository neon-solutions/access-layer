import { setTimeout } from "node:timers/promises";

import { PGlite } from "@electric-sql/pglite";
import { Client } from "pg";

import { pglite } from "../../src/adapters/pglite.ts";
import { postgres } from "../../src/adapters/postgres.ts";
import type { Storage } from "../../src/index.ts";

export interface TestDatabase {
  readonly storage: Storage;
  // Tests read columns of many different tables.
  // oxlint-disable-next-line typescript/no-explicit-any
  readonly query: (statement: string, values?: Array<unknown>) => Promise<ReadonlyArray<any>>;
  /**
   * Starts the changes one after the other, so that each one is still open when the next one
   * starts: another connection holds the audit log, where every change ends. PGlite has one
   * connection, so there each change waits for the one before it.
   */
  readonly overlap: <A>(
    organizationId: string,
    changes: ReadonlyArray<() => Promise<A>>,
  ) => Promise<ReadonlyArray<A>>;
}

const inPostgres = async (server: string): Promise<TestDatabase> => {
  const run = async (url: string, statement: string, values: Array<unknown> = []) => {
    const client = new Client(url);
    await client.connect();
    try {
      return (await client.query(statement, values)).rows;
    } finally {
      await client.end();
    }
  };
  // The server picks the name, because the gap check runs the same random numbers many times.
  const [{ name }] = await run(
    server,
    `select 'access_layer_test_' || replace(gen_random_uuid()::text, '-', '') as name`,
  );
  await run(server, `create database ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  const query: TestDatabase["query"] = (statement, values) => run(url.href, statement, values);
  const waiting = async () => {
    const [row] = await query(`select count(*)::int as count from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`);
    return Number(row.count);
  };
  return {
    storage: postgres({ url: url.href }),
    query,
    overlap: async <A>(organizationId: string, changes: ReadonlyArray<() => Promise<A>>) => {
      const holder = new Client(url.href);
      await holder.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from al_audit_head where org_id = $1 for update", [
          organizationId,
        ]);
        const started: Array<Promise<A>> = [];
        const done = new Set<number>();
        for (const [index, change] of changes.entries()) {
          started.push(change().finally(() => done.add(index)));
          while (!done.has(index) && (await waiting()) + done.size <= index) await setTimeout(2);
        }
        await holder.query("commit");
        return await Promise.all(started);
      } finally {
        await holder.end();
      }
    },
  };
};

/** PGlite, or a new database on the throwaway server of `TEST_DATABASE_URL`. */
export const emptyDatabase = async (): Promise<TestDatabase> => {
  const server = process.env["TEST_DATABASE_URL"];
  if (server) return inPostgres(server);
  const client = await PGlite.create();
  return {
    storage: pglite({ client }),
    query: async (statement, values) => (await client.query(statement, values)).rows,
    overlap: (_organizationId, changes) => Promise.all(changes.map((change) => change())),
  };
};
