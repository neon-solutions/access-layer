import { expect, it } from "vitest";

import { startApp, type TestApp } from "./support/app.ts";
import { startTracker } from "./support/downstream.ts";

it("reports a conflict if another administrator removes the server during creation", async () => {
  const tracker = await startTracker();
  let removed = 0;
  const app: TestApp = await startApp({
    auditSinks: [
      {
        // The server is committed, but the creating request still needs its connection status.
        write: async ({ action, target }) => {
          if (action !== "server.create") return;
          const servers = await app.owner("GET", "/api/v1/servers");
          const server = servers.body.find(({ slug }: { slug: string }) => slug === target);
          removed = (await app.owner("DELETE", `/api/v1/servers/${server.id}`)).status;
        },
      },
    ],
  });
  try {
    for (const auth of ["oauth", "none"]) {
      removed = 0;
      const result = await app.owner("POST", "/api/v1/servers", {
        slug: "tracker",
        name: "Tracker",
        url: tracker.url,
        auth,
      });
      expect(removed).toBe(204);
      expect.soft(result.status).toBe(409);
      expect.soft(result.body._tag).toBe("Conflict");
    }
  } finally {
    await app.close();
    await tracker.close();
  }
});
