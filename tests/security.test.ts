import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pglite } from "../src/adapters/pglite.ts";
import { setupTokenFor } from "../src/core/keyring.ts";
import { guardedFetch, isInternalAddress } from "../src/downstream/network.ts";
import { createAccessLayer } from "../src/index.ts";
import { browser, OWNER, SECRET, startApp, type TestApp } from "./support/app.ts";
import { listen } from "./support/downstream.ts";

describe("requests to servers that a user configured", () => {
  it("recognizes every notation of an internal address", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b::7f00:1",
      "64:ff9b:1::7f00:1",
      "2002:7f00:1::",
    ]) {
      expect([address, isInternalAddress(address)]).toEqual([address, true]);
    }
    for (const address of ["1.1.1.1", "2606:4700:4700::1111"]) {
      expect([address, isInternalAddress(address)]).toEqual([address, false]);
    }
  });

  it("refuses internal hosts, http and redirects", async () => {
    const guarded = guardedFetch({ allowPrivateNetwork: false });
    await expect(guarded.fetch("https://127.0.0.1/")).rejects.toThrow("internal address");
    await expect(guarded.fetch("https://2130706433/")).rejects.toThrow("internal address");
    await expect(guarded.fetch("https://[::1]/")).rejects.toThrow("internal address");
    // A public name with a private address.
    await expect(guarded.fetch("https://localtest.me/")).rejects.toThrow("internal address");
    await expect(guarded.fetch("http://example.com/")).rejects.toThrow("https://");
    await guarded.close();

    const redirecting = await listen(
      async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/" } }),
    );
    const local = guardedFetch({ allowPrivateNetwork: true });
    expect((await local.fetch(redirecting.url)).status).toBe(302);
    await local.close();
    await redirecting.close();
  });
});

describe("a server on the internet", () => {
  it("lets only its operator create the first owner", async () => {
    const baseUrl = "https://access.example.com";
    const app = createAccessLayer({ baseUrl, storage: pglite(), secret: SECRET });
    await app.migrate();
    const visitor = browser(app.fetch, baseUrl);
    expect((await visitor("GET", "/api/v1/setup")).body).toMatchObject({
      needsSetup: true,
      setupTokenRequired: true,
    });
    expect((await visitor("POST", "/api/v1/setup", OWNER)).status).toBe(403);
    expect((await visitor("POST", "/api/v1/setup", { ...OWNER, setupToken: "guess" })).status).toBe(
      403,
    );
    const setupToken = await setupTokenFor(SECRET);
    expect((await visitor("POST", "/api/v1/setup", { ...OWNER, setupToken })).status).toBe(204);
    // The token works once.
    expect((await visitor("POST", "/api/v1/setup", { ...OWNER, setupToken })).status).toBe(409);
    await app.close();
  });
});

describe("data at rest", () => {
  let database: PGlite;
  let app: TestApp;

  beforeAll(async () => {
    database = await PGlite.create();
    app = await startApp({ storage: pglite({ client: database }) });
    await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "plain-value-1" });
  });
  afterAll(async () => {
    await database.close();
  });

  it("stores no secret in plain text", async () => {
    const { rows: tables } = await database.query<{ name: string }>(
      "select table_name as name from information_schema.tables where table_schema = 'public'",
    );
    for (const { name } of tables) {
      const { rows } = await database.query(`select * from "${name}"`);
      expect(JSON.stringify(rows)).not.toContain("plain-value-1");
    }
  });

  it("notices when somebody edits, moves or deletes audit entries", async () => {
    const verify = async () => (await app.owner("GET", "/api/v1/audit/verify")).body;
    expect(await verify()).toMatchObject({ valid: true, brokenAt: null });
    const { rows } = await database.query<{ seq: number; actor_name: string }>(
      "select seq, actor_name from al_audit order by seq limit 1",
    );
    const [first] = rows;
    await database.query("update al_audit set actor_name = 'Eve' where seq = $1", [first?.seq]);
    expect(await verify()).toMatchObject({ valid: false, brokenAt: Number(first?.seq) });
    await database.query("update al_audit set actor_name = $1 where seq = $2", [
      first?.actor_name,
      first?.seq,
    ]);
    expect(await verify()).toMatchObject({ valid: true });
    await database.query("delete from al_audit where seq = (select max(seq) from al_audit)");
    expect(await verify()).toMatchObject({ valid: false });
  });

  it("refuses a ciphertext that was copied to another secret", async () => {
    await app.owner("POST", "/api/v1/secrets", { name: "OTHER", value: "other-value-2" });
    const { rows } = await database.query<{ key: string; value: string }>(
      "select key, value from al_secret_value",
    );
    const [one, two] = rows;
    await database.query("update al_secret_value set value = $1 where key = $2", [
      one?.value,
      two?.key,
    ]);
    const answers = await Promise.all(
      ["KEY", "OTHER"].map((name) => app.owner("POST", `/api/v1/secrets/default/${name}/reveal`)),
    );
    expect(answers.map(({ status }) => status).toSorted((a, b) => a - b)).toEqual([200, 503]);
    await database.query("update al_secret_value set value = $1 where key = $2", [
      two?.value,
      two?.key,
    ]);
  });
});

describe("maintenance", () => {
  it("runs once a minute, whoever asks", async () => {
    const app = await startApp();
    const visitor = browser(app.fetch);
    const runs = await Promise.all(
      Array.from({ length: 5 }, () => visitor("POST", "/internal/maintain")),
    );
    expect(runs.filter(({ body }) => body.ran)).toHaveLength(1);
    expect((await visitor("POST", "/internal/maintain")).body).toEqual({ ran: false });
    await app.close();
  });
});
