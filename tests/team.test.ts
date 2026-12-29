import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { browser, startApp, type TestApp } from "./support/app.ts";
import { emptyDatabase, type TestDatabase } from "./support/database.ts";

let app: TestApp;
let database: TestDatabase;
const emails: Array<{ to: string; subject: string; text: string }> = [];

beforeAll(async () => {
  database = await emptyDatabase();
  app = await startApp({
    storage: database.storage,
    email: {
      send: async (email) => {
        emails.push(email);
      },
    },
  });
});
afterAll(() => app.close());

const invite = async (email: string, role = "member") => {
  const sent = await app.owner("POST", "/api/auth/organization/invite-member", { email, role });
  expect(sent.status).toBe(200);
  return String(sent.body.id);
};

/** Follows an invitation link as somebody without an account. */
const join = async (email: string, role = "member") => {
  const id = await invite(email, role);
  const user = browser(app.fetch);
  const signedUp = await user(
    "POST",
    "/api/auth/sign-up/email",
    { name: "Grace", email, password: "a long password" },
    { "x-access-layer-invitation": id },
  );
  expect(signedUp.status).toBe(200);
  const accepted = await user("POST", "/api/auth/organization/accept-invitation", {
    invitationId: id,
  });
  expect(accepted.status).toBe(200);
  return user;
};

describe("invitations", () => {
  it("brings a new person into the organization", async () => {
    const user = await join("grace@example.com");
    const me = await user("GET", "/api/v1/me");
    expect(me.body.organization).toMatchObject({ name: "Acme", role: "member" });
    expect(
      emails.some(({ to, text }) => to === "grace@example.com" && text.includes("/invite/")),
    ).toBe(true);
    const log = await app.owner("GET", "/api/v1/audit");
    const actions = log.body.map((entry: { action: string }) => entry.action);
    expect(actions).toContain("member.invite");
    expect(actions).toContain("member.join");
  });

  it("shows the invitation to whoever has the link", async () => {
    const id = await invite("linus@example.com", "admin");
    const seen = await browser(app.fetch)("GET", `/api/v1/invitations/${id}`);
    expect(seen.body).toMatchObject({
      email: "linus@example.com",
      organization: "Acme",
      inviter: "Ada",
      role: "admin",
      hasAccount: false,
    });
    expect((await browser(app.fetch)("GET", "/api/v1/invitations/nothing")).status).toBe(404);
  });

  it("keeps everybody else out", async () => {
    const id = await invite("alan@example.com");
    const signUp = (email: string, headers: Record<string, string> = {}) =>
      browser(app.fetch)(
        "POST",
        "/api/auth/sign-up/email",
        { name: "Eve", email, password: "a long password" },
        headers,
      );
    expect((await signUp("eve@example.com")).status).toBe(403);
    // The address of an invitation is no proof without its link, and the link fits one address.
    expect((await signUp("alan@example.com")).status).toBe(403);
    expect((await signUp("eve@example.com", { "x-access-layer-invitation": id })).status).toBe(403);
  });
});

describe("members", () => {
  it("see secrets but change nothing, and manage only their own agents", async () => {
    await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "value" });
    const user = await join("mary@example.com");
    expect((await user("GET", "/api/v1/secrets")).body).toHaveLength(1);
    for (const [method, path, body] of [
      ["POST", "/api/v1/secrets", { name: "OTHER", value: "x" }],
      ["PATCH", "/api/v1/secrets/default/KEY", { value: "x" }],
      ["DELETE", "/api/v1/secrets/default/KEY", undefined],
      ["POST", "/api/v1/secrets/default/KEY/reveal", undefined],
      ["POST", "/api/v1/servers", { slug: "a", name: "A", url: "https://a.example", auth: "none" }],
      ["GET", "/api/v1/audit", undefined],
      ["GET", "/api/v1/requests", undefined],
      ["GET", "/api/v1/approvals", undefined],
      ["GET", "/api/v1/invitations", undefined],
    ] as const) {
      expect([method, path, (await user(method, path, body)).status]).toEqual([method, path, 403]);
    }
    const foreign = await app.createAgent([]);
    expect((await user("GET", `/api/v1/agents/${foreign.id}`)).status).toBe(404);
    const own = await user("POST", "/api/v1/agents", { name: "Mine" });
    expect((await user("GET", "/api/v1/agents")).body).toHaveLength(1);
    const token = await user("POST", `/api/v1/agents/${own.body.id}/tokens`, { name: "laptop" });
    expect(token.body.token).toMatch(/^alt_/u);
    const grant = await user("POST", `/api/v1/agents/${own.body.id}/grants`, {
      capability: "secrets.read.*",
    });
    expect(grant.status).toBe(403);
  });

  it("see which headers a server gets, and not what is in them", async () => {
    const user = await join("joan@example.com");
    const created = await app.owner("POST", "/api/v1/servers", {
      slug: "api",
      name: "API",
      url: "https://127.0.0.1:1/mcp/pasted-key?key=pasted",
      auth: "headers",
      headers: { authorization: "Bearer pasted-instead-of-a-reference" },
    });
    expect(created.body.headers.authorization).toContain("pasted");
    const hidden = { url: "https://127.0.0.1:1", headers: { authorization: "(hidden)" } };
    expect((await user("GET", "/api/v1/servers")).body).toMatchObject([hidden]);
    const path = `/api/v1/servers/${created.body.id}`;
    expect((await user("GET", path)).body).toMatchObject(hidden);
    expect((await user("POST", `${path}/check`)).body).toMatchObject(hidden);
  });

  it("cannot start an organization of their own on a server with invitations", async () => {
    const user = await join("hedy@example.com");
    const created = await user("POST", "/api/auth/organization/create", {
      name: "Mine",
      slug: "mine",
    });
    expect(created.status).toBe(403);
  });

  it("take their agents' access with them when they leave", async () => {
    const user = await join("leaver@example.com");
    const agent = await user("POST", "/api/v1/agents", { name: "Mine" });
    const { body } = await user("POST", `/api/v1/agents/${agent.body.id}/tokens`, { name: "x" });
    const access = () =>
      app.fetch(
        new Request("http://localhost:4100/api/v1/agent/access", {
          headers: { authorization: `Bearer ${body.token}` },
        }),
      );
    expect((await access()).status).toBe(200);
    const members = await app.owner("GET", "/api/v1/members");
    const member = members.body.find(
      (entry: { email: string }) => entry.email === "leaver@example.com",
    );
    const removed = await app.owner("POST", "/api/auth/organization/remove-member", {
      memberIdOrEmail: member.id,
    });
    expect(removed.status).toBe(200);
    expect((await access()).status).toBe(401);
    await database.query("update al_agent_token set expires_at = now() where agent_id = $1", [
      agent.body.id,
    ]);
    const expired = await access();
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ message: "The agent token expired" });
    expect((await user("GET", "/api/v1/secrets")).status).toBe(403);
  });
});

describe("cookies", () => {
  it("do not work from another site", async () => {
    const created = await app.owner(
      "POST",
      "/api/v1/secrets",
      { name: "FOREIGN", value: "x" },
      { origin: "https://evil.example" },
    );
    expect(created.status).toBe(403);
  });
});

describe("passwords", () => {
  it("can be reset by email", async () => {
    await app.owner("POST", "/api/auth/request-password-reset", {
      email: "ada@example.com",
      redirectTo: "http://localhost:4100/reset-password",
    });
    const email = emails.find(({ subject }) => subject.includes("Reset"));
    const token = /reset-password\/([^?\s]+)/u.exec(email?.text ?? "")?.[1];
    const user = browser(app.fetch);
    const reset = await user("POST", "/api/auth/reset-password", {
      token,
      newPassword: "a different password",
    });
    expect(reset.status).toBe(200);
    const signedIn = await user("POST", "/api/auth/sign-in/email", {
      email: "ada@example.com",
      password: "a different password",
    });
    expect(signedIn.status).toBe(200);
  });
});
