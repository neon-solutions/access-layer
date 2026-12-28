import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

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

const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
writeFileSync(
  join(root, "dist/version.js"),
  `export const VERSION = ${JSON.stringify(version)};\n`,
);

const size = Object.values(assets).reduce((total, { body }) => total + body.length, 0);
console.log(`Embedded ${Object.keys(assets).length} files, ${Math.round(size / 1024)} kB`);
