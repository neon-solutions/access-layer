import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const client = join(root, "web/dist/client");

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** Allows the inline scripts of the start page by their hash, and nothing from elsewhere. */
const addPolicy = (html: string) => {
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([^]*?)<\/script>/gu)].map(
    ([, script = ""]) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`,
  );
  if (hashes.length === 0) throw new Error("The start page has no inline script any more");
  const policy = [
    "default-src 'none'",
    `script-src 'self' ${[...new Set(hashes)].join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
  const head = "<head>";
  if (!html.includes(head)) throw new Error("The start page has no <head>");
  return html.replace(
    head,
    `${head}<meta http-equiv="Content-Security-Policy" content="${policy}"/>`,
  );
};

const assets = Object.fromEntries(
  readdirSync(client, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
    .map((file) => {
      const path = `/${relative(client, file).split(sep).join("/")}`;
      const type = TYPES[extname(file)];
      if (!type) throw new Error(`No content type for ${path}`);
      const content =
        path === "/index.html"
          ? Buffer.from(addPolicy(readFileSync(file, "utf8")))
          : readFileSync(file);
      const body = brotliCompressSync(content, {
        params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY },
      }).toString("base64");
      return [path, { type, body }] as const;
    }),
);
if (!assets["/index.html"]) throw new Error("The web app has no start page");
writeFileSync(
  join(root, "dist/ui-assets.js"),
  `export const assets = ${JSON.stringify(assets)};\n`,
);

/** A bundle of a serverless host has no files next to it, so the worker is part of the code. */
const worker = await build({
  entryPoints: [join(root, "dist/adapters/quickjs-worker.js")],
  bundle: true,
  write: false,
  minify: true,
  format: "esm",
  platform: "node",
  target: "node22",
  // QuickJS makes a `require` from its address, and a data URL is not a valid one for that.
  define: { "import.meta.url": "workerAddress" },
  banner: {
    js: 'import { pathToFileURL } from "node:url"; const workerAddress = pathToFileURL("worker.js").href;',
  },
});
const [bundle] = worker.outputFiles;
if (!bundle) throw new Error("esbuild wrote no worker");
writeFileSync(
  join(root, "dist/adapters/quickjs-worker-source.js"),
  `export const workerSource = ${JSON.stringify(Buffer.from(bundle.contents).toString("base64"))};\n`,
);

// Bundlers follow this address, and TypeScript changes only the ones in imports.
const runtimeFile = join(root, "dist/adapters/quickjs.js");
const runtimeCode = readFileSync(runtimeFile, "utf8");
if (!/quickjs-worker\.[jt]s/u.test(runtimeCode)) throw new Error("The worker has another name");
writeFileSync(runtimeFile, runtimeCode.replaceAll("quickjs-worker.ts", "quickjs-worker.js"));

const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
writeFileSync(
  join(root, "dist/version.js"),
  `export const VERSION = ${JSON.stringify(version)};\n`,
);

const kilobytes = (bytes: number) => `${Math.round(bytes / 1024)} kB`;
const size = Object.values(assets).reduce((total, { body }) => total + body.length, 0);
console.log(`Embedded ${Object.keys(assets).length} files, ${kilobytes(size)}`);
console.log(`Embedded the worker, ${kilobytes(bundle.contents.length)}`);
