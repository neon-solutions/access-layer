import { brotliDecompressSync } from "node:zlib";

import type { Ui } from "./adapters/contracts.ts";
import { assets } from "./ui-assets.ts";

export interface UiAsset {
  readonly type: string;
  /** Compressed with Brotli, as base64. */
  readonly body: string;
}

const START_PAGE = "/index.html";

const securityHeaders = {
  // The start page has the rest of the policy in its `<meta>`, so that it holds on every host.
  "content-security-policy": "frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

/** The built web app. It needs the REST API on the same origin. */
export const ui: Ui = {
  serve: ({ pathname, acceptEncoding }) => {
    const file = assets[pathname];
    const asset = file ?? assets[START_PAGE];
    if (!asset || (!file && pathname.startsWith("/assets/"))) {
      return new Response("Not found", { status: 404, headers: securityHeaders });
    }
    const compressed = Buffer.from(asset.body, "base64");
    const isBrotli = /\bbr\b/u.test(acceptEncoding);
    return new Response(new Uint8Array(isBrotli ? compressed : brotliDecompressSync(compressed)), {
      headers: {
        ...securityHeaders,
        "content-type": asset.type,
        vary: "accept-encoding",
        ...(isBrotli ? { "content-encoding": "br" } : {}),
        // Files under /assets have their hash in the name.
        "cache-control": pathname.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      },
    });
  },
};

/** The files of the web app, for a host that serves them itself. */
export const uiFiles = (): ReadonlyMap<string, Uint8Array> =>
  new Map(
    Object.entries(assets).map(([path, { body }]) => [
      path,
      brotliDecompressSync(Buffer.from(body, "base64")),
    ]),
  );
