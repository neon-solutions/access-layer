import { PgClient } from "@effect/sql-pg";
import { Redacted } from "effect";

import type { Storage } from "./storage.ts";

export interface PostgresOptions {
  readonly url: string;
  /** Default 10. */
  readonly maxConnections?: number | undefined;
  /** How long an unused connection stays open. Default 10 seconds. */
  readonly idleTimeoutMs?: number | undefined;
}

/** Neon or any other Postgres. */
export const postgres = (options: PostgresOptions): Storage => ({
  layer: PgClient.layer({
    url: Redacted.make(options.url),
    applicationName: "access-layer",
    maxConnections: options.maxConnections ?? 10,
    idleTimeout: options.idleTimeoutMs ?? 10_000,
    acquireTimeout: 15_000,
  }),
});
