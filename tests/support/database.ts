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
}

const inPostgres = async (server: string): Promise<TestDatabase> => {
  const name = `access_layer_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const run = async (url: string, statement: string, values: Array<unknown> = []) => {
    const client = new Client(url);
    await client.connect();
    try {
      return (await client.query(statement, values)).rows;
    } finally {
      await client.end();
    }
  };
  await run(server, `create database ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  return {
    storage: postgres({ url: url.href }),
    query: (statement, values) => run(url.href, statement, values),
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
  };
};
