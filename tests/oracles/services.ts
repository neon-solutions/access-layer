import { Effect, Layer, Logger, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";

import type { AuditSink } from "../../src/adapters/contracts.ts";
import { Keyring } from "../../src/core/keyring.ts";
import { Approvals } from "../../src/services/approvals.ts";
import { Audit } from "../../src/services/audit.ts";
import { AuditDelivery } from "../../src/services/audit-delivery.ts";
import { Grants } from "../../src/services/grants.ts";
import { BASE_URL, SECRET, startApp } from "../support/app.ts";
import { emptyDatabase } from "../support/database.ts";

/**
 * The services on a real database, with a clock that the test moves. All histories share the
 * database, and each one has agents of its own. The delivery to sinks sleeps on that clock too, so
 * only an oracle about the sinks has them.
 */
export const startServices = async (options: { readonly withSinks?: boolean } = {}) => {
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
  const delivery = AuditDelivery.layer({
    sinks: options.withSinks
      ? [
          { name: "first", write: (events, { signal }) => sinks.first(events, { signal }) },
          { name: "second", write: (events, { signal }) => sinks.second(events, { signal }) },
        ]
      : [],
  });
  const services = Layer.mergeAll(Grants.layer, Approvals.layer).pipe(
    Layer.provideMerge(Audit.layer),
    Layer.provideMerge(delivery),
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
    AuditDelivery,
    Grants,
    /** Runs something as another server on the same database, with the same sinks. */
    onAnotherServer: <A, E, R>(program: Effect.Effect<A, E, R>) =>
      program.pipe(Effect.provide(delivery, { local: true })),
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
