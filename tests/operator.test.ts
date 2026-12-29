import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pglite } from "../src/adapters/pglite.ts";
import { createAccessLayer } from "../src/index.ts";
import { agentClient, BASE_URL, browser, OWNER } from "./support/app.ts";
import { addPasskey, createAuthenticator } from "./support/authenticator.ts";

const MAIN = join(import.meta.dirname, "../src/cli/main.ts");
const OLD = "the-old-secret-with-more-than-32-characters";
const NEW = "the-new-secret-with-more-than-32-characters";

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "access-layer-operator-"));
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

const cli = (args: ReadonlyArray<string>, env: Record<string, string>) =>
  new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: directory,
        ACCESS_LAYER_DATA_DIR: directory,
        ACCESS_LAYER_URL: BASE_URL,
        ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ code, output }));
  });

const open = (secret: string) =>
  createAccessLayer({
    baseUrl: BASE_URL,
    secret,
    storage: pglite({ dataDir: join(directory, "db") }),
  });

describe("operating a server", () => {
  it("rotates the key, resets a password and removes lost passkeys", async () => {
    const before = open(OLD);
    await before.migrate();
    const owner = browser(before.fetch);
    await owner("POST", "/api/v1/setup", OWNER);
    await owner("POST", "/api/v1/secrets", { name: "KEY", value: "kept" });
    const agent = await owner("POST", "/api/v1/agents", { name: "Careful" });
    await owner("POST", `/api/v1/agents/${agent.body.id}/grants`, {
      capability: "secrets.write.default.KEY",
      approval: "required",
    });
    const alt = await owner("POST", `/api/v1/agents/${agent.body.id}/tokens`, { name: "ci" });
    const write = (fetch: typeof before.fetch) =>
      agentClient(fetch, alt.body.token)("PUT", "/secrets/default/KEY", { note: "Changed" });
    const asked = await write(before.fetch);
    expect(asked.body._tag).toBe("ApprovalPending");
    expect((await addPasskey(owner, createAuthenticator())).status).toBe(200);
    expect((await owner("POST", "/api/v1/secrets/default/KEY/reveal")).status).toBe(403);
    await before.close();

    const rotated = await cli(["rotate-key"], {
      ACCESS_LAYER_SECRET: NEW,
      ACCESS_LAYER_PREVIOUS_SECRETS: OLD,
    });
    expect(rotated).toMatchObject({ code: 0 });
    expect(rotated.output).toContain("Encrypted 1 values");
    const reset = await cli(["reset-password", OWNER.email], { ACCESS_LAYER_SECRET: NEW });
    const token = /\?token=(\S+)/u.exec(reset.output)?.[1];
    const removed = await cli(["remove-passkeys", OWNER.email], { ACCESS_LAYER_SECRET: NEW });
    expect(removed.output).toContain("Removed 1 passkey");
    expect(
      (await cli(["reset-password", "no@example.com"], { ACCESS_LAYER_SECRET: NEW })).code,
    ).toBe(1);
    expect((await cli(["setup-link"], { ACCESS_LAYER_SECRET: NEW })).output).toBe(
      `The first owner exists. Sign in on ${BASE_URL}\n`,
    );

    const after = open(NEW);
    const visitor = browser(after.fetch);
    const newPassword = "another long password";
    expect((await visitor("POST", "/api/auth/reset-password", { token, newPassword })).status).toBe(
      200,
    );
    const signIn = (password: string) =>
      visitor("POST", "/api/auth/sign-in/email", { email: OWNER.email, password });
    expect((await signIn(OWNER.password)).status).toBe(401);
    expect((await signIn(newPassword)).status).toBe(200);
    expect((await visitor("POST", "/api/v1/secrets/default/KEY/reveal")).body).toEqual({
      value: "kept",
    });
    const waiting = await visitor("GET", "/api/v1/approvals?status=pending");
    expect(waiting.body).toMatchObject([
      { id: asked.body.approvalId, arguments: { note: "Changed" } },
    ]);
    await visitor("POST", `/api/v1/approvals/${asked.body.approvalId}`, { decision: "approve" });
    expect((await write(after.fetch)).status).toBe(200);
    const log = await visitor("GET", "/api/v1/audit");
    expect(log.body).toContainEqual(
      expect.objectContaining({ action: "key.rotate", actorName: "Operator" }),
    );
    // The keys that sign the tokens of MCP clients were created again.
    expect((await visitor("GET", "/api/auth/jwks")).status).toBe(200);
    await after.close();
  });

  it("replaces the key of a local server, also after a failure in between", async () => {
    const folder = join(directory, "local");
    const env = { ACCESS_LAYER_DATA_DIR: folder };
    const key = async (name = "secret") => (await readFile(join(folder, name), "utf8")).trim();
    await cli(["migrate"], env);
    const first = await key();
    const openLocal = async () =>
      createAccessLayer({
        baseUrl: BASE_URL,
        secret: await key(),
        storage: pglite({ dataDir: join(folder, "db") }),
      });
    const before = await openLocal();
    const owner = browser(before.fetch);
    await owner("POST", "/api/v1/setup", OWNER);
    await owner("POST", "/api/v1/secrets", { name: "KEY", value: "kept" });
    await before.close();

    const outside = await cli(["rotate-key"], {
      ...env,
      ACCESS_LAYER_SECRET: NEW,
      ACCESS_LAYER_PREVIOUS_SECRETS: first,
    });
    expect(outside).toMatchObject({ code: 1 });
    expect(outside.output).toContain("Run rotate-key without ACCESS_LAYER_SECRET");
    expect(await cli(["rotate-key"], env)).toMatchObject({ code: 0 });
    const second = await key();
    expect(second).not.toBe(first);

    // As if the process ended after it wrote the new key.
    await writeFile(join(folder, "secret.previous"), second);
    await writeFile(join(folder, "secret"), NEW);
    expect(await cli(["migrate"], env)).toMatchObject({ code: 0 });
    expect(await cli(["rotate-key"], env)).toMatchObject({ code: 0 });
    expect(await key()).toBe(NEW);
    expect((await readdir(folder)).toSorted()).toEqual(["db", "secret"]);

    const after = await openLocal();
    const visitor = browser(after.fetch);
    await visitor("POST", "/api/auth/sign-in/email", {
      email: OWNER.email,
      password: OWNER.password,
    });
    const revealed = await visitor("POST", "/api/v1/secrets/default/KEY/reveal");
    expect(revealed.body).toEqual({ value: "kept" });
    await after.close();
  });

  it("lets one process at a time use a local database", async () => {
    const folder = join(directory, "locked");
    await mkdir(folder);
    const env = { ACCESS_LAYER_SECRET: NEW, ACCESS_LAYER_DATA_DIR: folder };
    await writeFile(join(folder, "server.lock"), String(process.pid));
    const refused = await cli(["migrate"], env);
    expect(refused).toMatchObject({ code: 1 });
    expect(refused.output).toContain(`process ${process.pid}) uses ${folder}. Stop it first.`);
    // A server that was killed leaves its lock behind.
    const { pid } = spawnSync(process.execPath, ["--version"]);
    await writeFile(join(folder, "server.lock"), String(pid));
    expect(await cli(["migrate"], env)).toMatchObject({ code: 0 });
    expect(await readdir(folder)).toEqual(["db"]);
  });

  it("prints a setup link that only the operator can make", async () => {
    const empty = {
      ACCESS_LAYER_SECRET: NEW,
      ACCESS_LAYER_URL: "https://access.example.com",
      ACCESS_LAYER_DATA_DIR: join(directory, "empty"),
    };
    await cli(["migrate"], empty);
    const { output } = await cli(["setup-link"], empty);
    expect(output).toMatch(/^https:\/\/access\.example\.com\/setup\?token=[\w-]{24}\n$/u);
    const other = await cli(["setup-link"], { ...empty, ACCESS_LAYER_SECRET: OLD });
    expect(other.output).not.toBe(output);
    const short = await cli(["migrate"], { ACCESS_LAYER_SECRET: "short" });
    expect(short).toMatchObject({ code: 1 });
    expect(short.output).toContain("at least 32 characters");
  });
});
