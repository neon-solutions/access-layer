import { expect, it } from "vitest";

import { startApp } from "./support/app.ts";
import { emptyDatabase } from "./support/database.ts";
import { startTracker } from "./support/downstream.ts";

it("reports a conflict if another administrator removes the server during creation", async () => {
  const tracker = await startTracker();
  const database = await emptyDatabase();
  const app = await startApp({ storage: database.storage });
  // The server is gone right after its commit, and the creating request still needs its status.
  await database.query(`create function remove_server() returns trigger language plpgsql as
    $$ begin delete from al_server where id = new.id; return null; end $$`);
  await database.query(`create constraint trigger removed after insert on al_server
    deferrable initially deferred for each row execute function remove_server()`);
  try {
    for (const auth of ["oauth", "none"]) {
      const result = await app.owner("POST", "/api/v1/servers", {
        slug: "tracker",
        name: "Tracker",
        url: tracker.url,
        auth,
      });
      expect.soft(result.status).toBe(409);
      expect.soft(result.body._tag).toBe("Conflict");
    }
  } finally {
    await app.close();
    await tracker.close();
  }
});
