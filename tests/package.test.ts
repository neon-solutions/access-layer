import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { browser, OWNER, SECRET } from "./support/app.ts";
import { emptyDatabase } from "./support/database.ts";
import { listen } from "./support/downstream.ts";

/** These tests use the built package, as a program that installs it does. */
const DIST = join(import.meta.dirname, "../dist");
const { createAccessLayer }: typeof import("../src/index.ts") = await import(
  join(DIST, "index.js")
);
const { ui }: typeof import("../src/ui.ts") = await import(join(DIST, "ui.js"));

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "access-layer-ui-"));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

const open = async (baseUrl: string, servesUi: boolean) => {
  const { storage } = await emptyDatabase();
  const app = createAccessLayer({
    baseUrl,
    storage,
    secret: SECRET,
    ui: servesUi ? ui : undefined,
  });
  await app.migrate();
  return app;
};

describe("code mode in the package", () => {
  it("names only files that exist, because bundlers follow the names", async () => {
    const files = await readdir(DIST, { recursive: true });
    for (const file of files.filter((name) => name.endsWith(".js"))) {
      const code = await readFile(join(DIST, file), "utf8");
      for (const [, name = ""] of code.matchAll(/new URL\(\s*"(\.[^"]+)",\s*import\.meta\.url/gu)) {
        expect(existsSync(join(DIST, file, "..", name)), `${name} in ${file}`).toBe(true);
      }
    }
  });

  it("starts its thread without a file next to the bundle", async () => {
    const { quickJsRuntime }: typeof import("../src/index.ts") = await import(
      join(DIST, "index.js")
    );
    const result = await quickJsRuntime().run({
      code: "return (await tools.math.double(21)).value;",
      tools: [{ server: "math", name: "double" }],
      callTool: async (call) => ({
        type: "result",
        json: JSON.stringify({ value: Number(call.arguments) * 2 }),
      }),
      seed: { now: 0, random: 0 },
      limits: { timeoutMs: 1000, memoryBytes: 16 * 1024 * 1024, outputBytes: 1000 },
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ type: "completed", value: 42 });
  });
});

describe("the web app in the package", () => {
  it("is served with a policy that allows its own scripts alone", async () => {
    const app = await open("http://localhost:4100", true);
    const get = (path: string, encoding = "identity") =>
      app.fetch(
        new Request(new URL(path, "http://localhost:4100"), {
          headers: { "accept-encoding": encoding },
        }),
      );
    const start = await get("/");
    const html = await start.text();
    expect(start.headers.get("cache-control")).toBe("no-cache");
    expect(start.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    const [, policy = ""] =
      /http-equiv="Content-Security-Policy" content="([^"]+)"/u.exec(html) ?? [];
    const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([^]*?)<\/script>/gu)];
    expect(inline.length).toBeGreaterThan(0);
    for (const [, script = ""] of inline) {
      expect(policy).toContain(createHash("sha256").update(script).digest("base64"));
    }
    expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/u);

    expect(await (await get("/agents/some-id")).text()).toBe(html);
    const [style = ""] = /\/assets\/[^"]+\.css/u.exec(html) ?? [];
    const asset = await get(style, "br, gzip");
    expect(asset.headers.get("content-encoding")).toBe("br");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect((await get("/assets/missing.js")).status).toBe(404);
    expect((await get("/api/v1/missing")).headers.get("content-type")).toContain("json");
    await app.close();
  });

  it("works from another host that forwards the API", async () => {
    await promisify(execFile)(process.execPath, [
      join(DIST, "cli/main.js"),
      "export-ui",
      directory,
    ]);
    let api: Awaited<ReturnType<typeof open>>;
    const host = await listen(async (request) => {
      const { pathname } = new URL(request.url);
      if (/^\/(?:api|mcp|oauth|\.well-known)(?:\/|$)/u.test(pathname)) return api.fetch(request);
      const file = join(directory, pathname);
      const isAsset = pathname.startsWith("/assets/") && existsSync(file);
      return new Response(await readFile(isAsset ? file : join(directory, "index.html")));
    });
    api = await open(host.url, false);
    const visitor = browser((request) => fetch(request), host.url);
    expect((await visitor("GET", "/setup")).body).toContain("<title>access-layer</title>");
    expect((await visitor("POST", "/api/v1/setup", OWNER)).status).toBe(204);
    expect((await visitor("GET", "/api/v1/me")).body.email).toBe(OWNER.email);
    const metadata = await visitor("GET", "/.well-known/oauth-protected-resource/mcp");
    expect(metadata.body.resource).toBe(`${host.url}/mcp`);
    await host.close();
    await api.close();
  });
});
