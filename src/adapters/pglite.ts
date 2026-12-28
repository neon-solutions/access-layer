import { PgliteClient } from "@effect/sql-pglite";
import type { PGliteInterface } from "@electric-sql/pglite";

import type { Storage } from "./storage.ts";

export interface PgliteOptions {
  /** Where the data lives. Without it, everything is in memory and gone after a restart. */
  readonly dataDir?: string | undefined;
  /** An open database that the caller closes. */
  readonly client?: PGliteInterface | undefined;
}

/** Postgres inside this process. For one server with a disk, and for tests. */
export const pglite = ({ dataDir, client }: PgliteOptions = {}): Storage => ({
  layer: PgliteClient.layer(client ? { liveClient: client } : { dataDir }),
});
