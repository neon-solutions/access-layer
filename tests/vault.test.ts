import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startApp, type TestApp } from "./support/app.ts";

let app: TestApp;
beforeAll(async () => {
  app = await startApp();
});
afterAll(() => app.close());

describe("setup", () => {
  it("signs the first user in as owner and refuses a second setup", async () => {
    const me = await app.owner("GET", "/api/v1/me");
    expect(me.body).toMatchObject({ email: "ada@example.com", organization: { role: "owner" } });
    const again = await app.owner("POST", "/api/v1/setup", {
      name: "Eve",
      email: "eve@example.com",
      password: "another password",
      organization: "Evil",
    });
    expect(again.status).toBe(409);
  });
});

describe("secrets", () => {
  it("keeps a secret with its project, note, tags and expiry", async () => {
    const project = await app.owner("POST", "/api/v1/projects", {
      slug: "billing",
      name: "Billing",
    });
    expect(project.status).toBe(200);
    const created = await app.owner("POST", "/api/v1/secrets", {
      project: "billing",
      name: "STRIPE_KEY",
      value: "sk_test_123",
      note: "Test mode. Renew in the Stripe dashboard.",
      tags: ["payments"],
      expiresAt: "2099-01-01T00:00:00Z",
    });
    expect(created.body).toMatchObject({
      project: "billing",
      name: "STRIPE_KEY",
      tags: ["payments"],
      expiresAt: "2099-01-01T00:00:00.000Z",
      version: 1,
    });
    expect(JSON.stringify(created.body)).not.toContain("sk_test_123");
  });
});
