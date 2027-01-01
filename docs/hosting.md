# Hosting

access-layer needs Node.js 22.18 or newer, a Postgres database and an origin of its own, such as `https://access.example.com`. One origin serves the web app, the REST API, the MCP endpoint and the sign-in pages, because sessions and OAuth depend on it.

Something has to start the maintenance every few minutes. It refreshes OAuth sign-ins, checks the MCP servers, deletes expired data and sends audit entries that a sink does not have yet. `access-layer serve` does it on its own. Serverless hosts send `POST /internal/maintain` on a schedule. The path needs no credential, and it does nothing when the last run is less than a minute old.

## Neon

[`examples/neon`](../examples/neon) runs everything on one Neon branch: Postgres, a Function for the server and a schedule for the maintenance.

```bash
npx degit neon-solutions/access-layer/examples/neon access-layer-on-neon
cd access-layer-on-neon
npm install
npx neon link
npm run deploy
```

The deploy scripts need Node.js 24. The last line of the output is the link that creates the first owner:

```text
https://<branch>-access.compute.<region>.aws.neon.tech/setup?token=…
```

`deploy` creates `ACCESS_LAYER_SECRET` in `.env.prod` the first time. Back that file up, because the stored secrets cannot be decrypted without it. Later deploys update the tables first and then the code.

Every Neon branch gets its own deployment, so you can try a new version on a copy of your data: create a branch, select it with `npx neon checkout <branch>`, and deploy with the same `.env.prod`. Its schedule also refreshes the sign-ins of your MCP servers. A provider that replaces the refresh token each time then signs out the original, so disconnect such servers on the copy or keep it for a short time only. Give the copy another `ACCESS_LAYER_AUDIT_OTLP_URL` or none, because its audit entries have the same organization and numbers as those of the original.

## Containers and virtual machines

`access-layer serve` updates the tables when it starts, answers requests and runs the maintenance.

```dockerfile
FROM node:24-slim
RUN npm install --global access-layer
USER node
ENV HOST=0.0.0.0 PORT=3000 ACCESS_LAYER_TRUST_PROXY=true
EXPOSE 3000
CMD ["access-layer", "serve"]
```

Set `ACCESS_LAYER_URL`, `ACCESS_LAYER_SECRET` and `DATABASE_URL`. `access-layer generate-key` prints a value for the secret. `/healthz` answers health checks.

`ACCESS_LAYER_TRUST_PROXY=true` makes the server read the address of the client from `X-Forwarded-For`. Use it only behind a proxy that overwrites this header, and leave it out otherwise. Sign-in limits depend on that address.

## Other serverless hosts

`createAccessLayer` returns a `fetch` function that takes a `Request` and returns a `Response`, which most hosts accept directly:

```ts
import { createAccessLayer, optionsFromEnv } from "access-layer";
import { postgres } from "access-layer/storage/postgres";
import { ui } from "access-layer/ui";

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error("Set DATABASE_URL");

const { fetch } = createAccessLayer({
  ...optionsFromEnv(process.env),
  baseUrl: "https://access.example.com",
  storage: postgres({ url: DATABASE_URL }),
  ui,
});

export default { fetch };
```

Run `access-layer migrate` before each deploy, and add a schedule for `POST /internal/maintain`. The host has to allow requests of 60 seconds, because `execute` waits for tools and for approvals.

`fetch` reads the address of the client from `X-Forwarded-For` to limit sign-in attempts. Most hosts set this header. In your own server, overwrite it with the address of the connection.

## The web app on another host

The web app is a static single-page app, so Vercel, Netlify or Cloudflare can serve it and forward the rest to the server. Browsers and agents then use the address of the web app, so set `ACCESS_LAYER_URL` on the server to that address.

```bash
npx access-layer export-ui public
```

The host forwards these paths, and answers every other path with `index.html`:

| Path             | For                                |
| ---------------- | ---------------------------------- |
| `/api/*`         | REST API and sign-in               |
| `/mcp`           | MCP clients                        |
| `/oauth/*`       | Sign-ins of downstream MCP servers |
| `/.well-known/*` | Discovery for MCP clients          |

Send the header `X-Frame-Options: DENY` with the pages. The rest of the content security policy is part of `index.html`.

The server sees the address of the forwarding host instead of the address of the client, so everybody shares the limit on sign-in attempts.

### Vercel

```json
{
  "outputDirectory": "public",
  "headers": [{ "source": "/(.*)", "headers": [{ "key": "X-Frame-Options", "value": "DENY" }] }],
  "rewrites": [
    { "source": "/api/:path*", "destination": "https://<server>/api/:path*" },
    { "source": "/mcp", "destination": "https://<server>/mcp" },
    { "source": "/oauth/:path*", "destination": "https://<server>/oauth/:path*" },
    { "source": "/.well-known/:path*", "destination": "https://<server>/.well-known/:path*" },
    { "source": "/(.*)", "destination": "/index.html" }
  ]
}
```

### Netlify

`public/_redirects`:

```text
/api/*          https://<server>/api/:splat          200
/mcp            https://<server>/mcp                 200
/oauth/*        https://<server>/oauth/:splat        200
/.well-known/*  https://<server>/.well-known/:splat  200
/*              /index.html                          200
```

`public/_headers`:

```text
/*
  X-Frame-Options: DENY
```

### Cloudflare

`wrangler.jsonc`:

```jsonc
{
  "name": "access-layer",
  "main": "worker.js",
  "compatibility_date": "2026-12-01",
  "assets": {
    "directory": "public",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/mcp", "/oauth/*", "/.well-known/*"],
  },
}
```

`worker.js`:

```js
const SERVER = "https://<server>";

export default {
  fetch: (request) => {
    const { pathname, search } = new URL(request.url);
    return fetch(new Request(SERVER + pathname + search, request), { redirect: "manual" });
  },
};
```

`public/_headers` is the same as for Netlify.
