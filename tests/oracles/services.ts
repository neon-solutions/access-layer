import { Effect, Layer, Logger, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";

import type { AuditSink } from "../../src/adapters/contracts.ts";
import { Keyring } from "../../src/core/keyring.ts";
import { Approvals } from "../../src/services/approvals.ts";
import { Audit } from "../../src/services/audit.ts";
import { Grants } from "../../src/services/grants.ts";
import { BASE_URL, SECRET, startApp } from "../support/app.ts";
import { emptyDatabase } from "../support/database.ts";

/**
 * The services on a real database, with a clock that the test moves. All histories share the
 * database, and each one has agents of its own.
 */
export const startServices = async () => {
  const database = await emptyDatabase();
  const { app, owner } = await startApp({ storage: database.storage, baseUrl: BASE_URL });
  const [person] =
    await database.query(`select u.id as user_id, u.name as user_name, o.id as organization_id
    from "user" u cross join organization o`);
  const nobody = async () => {};
  const sinks: { first: AuditSink["write"]; second: AuditSink["write"] } = {
    first: nobody,
    second: nobody,
  };
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Keyring.layer({ secret: SECRET, previousSecrets: [] }),
      database.storage.layer,
      TestClock.layer(),
      // Sinks that fail are part of the histories.
      Logger.layer([]),
    ),
  );
  const services = Layer.mergeAll(Grants.layer, Approvals.layer).pipe(
    Layer.provideMerge(
      Audit.layer({
        sinks: [
          { write: (event) => sinks.first(event) },
          { write: (event) => sinks.second(event) },
        ],
      }),
    ),
  );
  return {
    ...database,
    /** The places that get a copy of each audit entry. A history can replace them. */
    sinks,
    organizationId: String(person.organization_id),
    userId: String(person.user_id),
    userName: String(person.user_name),
    Approvals,
    Audit,
    Grants,
    /** Builds the services again for each history, so that each one also covers how they start. */
    run: <A, E>(
      program: Effect.Effect<
        A,
        E,
        Layer.Success<typeof services> | ManagedRuntime.ManagedRuntime.Services<typeof runtime>
      >,
    ) => runtime.runPromise(program.pipe(Effect.provide(services, { local: true }))),
    removeAgent: async (agentId: string) => {
      await owner("DELETE", `/api/v1/agents/${agentId}`);
    },
    createAgent: async (name = "Claude") => {
      const agent = await owner("POST", "/api/v1/agents", { name });
      return String(agent.body.id);
    },
    close: async () => {
      await runtime.dispose();
      await app.close();
    },
  };
};

export type TestServices = Awaited<ReturnType<typeof startServices>>;
