import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pglite } from "../src/adapters/pglite.ts";
import { createAccessLayer } from "../src/index.ts";
import { BASE_URL, browser, OWNER } from "./support/app.ts";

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
  it("rotates the key and resets a password", async () => {
    const before = open(OLD);
    await before.migrate();
    const owner = browser(before.fetch);
    await owner("POST", "/api/v1/setup", OWNER);
    await owner("POST", "/api/v1/secrets", { name: "KEY", value: "kept" });
    await before.close();

    const rotated = await cli(["rotate-key"], {
      ACCESS_LAYER_SECRET: NEW,
      ACCESS_LAYER_PREVIOUS_SECRETS: OLD,
    });
    expect(rotated).toMatchObject({ code: 0 });
    expect(rotated.output).toContain("Encrypted 1 values");
    const reset = await cli(["reset-password", OWNER.email], { ACCESS_LAYER_SECRET: NEW });
    const token = /\?token=(\S+)/u.exec(reset.output)?.[1];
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
    // The keys that sign the tokens of MCP clients were created again.
    expect((await visitor("GET", "/api/auth/jwks")).status).toBe(200);
    await after.close();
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
