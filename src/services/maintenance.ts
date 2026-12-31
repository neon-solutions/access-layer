import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import type { Unavailable } from "../api/errors.ts";
import { orUnavailable } from "../db/helpers.ts";
import { Agents } from "./agents.ts";
import { AuditDelivery } from "./audit-delivery.ts";
import { Servers } from "./servers.ts";

/** A second call within this time does nothing, so anybody may trigger the maintenance. */
const PAUSE_MS = 60_000;
const CHECK_AFTER_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface MaintenanceReport {
  readonly ran: boolean;
  readonly serversChecked: number;
  readonly serversFailed: number;
}

/** Keeps the sign-ins of downstream servers alive and deletes what expired. */
export class Maintenance extends Context.Service<
  Maintenance,
  { readonly run: Effect.Effect<MaintenanceReport, Unavailable> }
>()("access-layer/Maintenance") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const servers = yield* Servers;
    const agents = yield* Agents;
    const delivery = yield* AuditDelivery;

    const cleanUp = Effect.fn("maintenance.clean_up")(function* (now: number) {
      const time = new Date(now);
      yield* sql`delete from al_oauth_flow where expires_at < ${time}`;
      yield* sql`delete from al_execution where expires_at < ${time}`;
      yield* sql`delete from al_replay where expires_at < ${time}`;
      yield* sql`delete from al_challenge where expires_at < ${time}`;
      yield* sql`update al_approval set status = 'expired'
        where status in ('pending', 'approved') and expires_at < ${time}`;
      // Agents that registered themselves and nobody approved.
      const abandoned = new Date(now - DAY_MS);
      yield* sql`delete from "agentCapabilityGrant" where "agentId" in (
        select id from agent where status = 'pending' and "createdAt" < ${abandoned})`;
      yield* sql`delete from agent where status = 'pending' and "createdAt" < ${abandoned}`;
      // MCP clients that registered themselves and never finished signing in.
      yield* sql`delete from "oauthClient" c where c."userId" is null
        and c."createdAt" < ${new Date(now - 7 * DAY_MS)}
        and not exists (select 1 from "oauthConsent" o where o."clientId" = c."clientId")`;
    }, orUnavailable("Deleting expired data"));

    return Maintenance.of({
      run: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const claimed = yield* sql`insert into al_claim (id, claimed_at)
          values ('maintenance', ${new Date(now)})
          on conflict (id) do update set claimed_at = excluded.claimed_at
            where al_claim.claimed_at < ${new Date(now - PAUSE_MS)}
          returning id`.pipe(orUnavailable("Starting the maintenance"));
        if (claimed.length === 0) return { ran: false, serversChecked: 0, serversFailed: 0 };
        yield* cleanUp(now);
        yield* agents.removeExpired;
        const [{ checked, failed }] = yield* Effect.all(
          [
            servers.checkAll({ before: new Date(now - CHECK_AFTER_MS) }),
            // Hosts end a request after a minute. The next run goes on where this one stopped.
            delivery.deliver.pipe(Effect.timeoutOption("45 seconds")),
          ],
          { concurrency: 2 },
        );
        return { ran: true, serversChecked: checked, serversFailed: failed };
      }).pipe(Effect.withSpan("maintenance.run")),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
