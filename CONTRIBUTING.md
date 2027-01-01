# Contributing

## Setup

You need Node.js 22.18 or newer and pnpm.

```bash
pnpm install
pnpm run build
pnpm run dev
```

`dev` starts the server on http://localhost:3000 from the TypeScript sources and serves the web app of the last build. For work on the web app, tell the server the address of Vite, and start Vite in a second terminal. It forwards the API to port 3000, or to `PORT` when you set it for both:

```bash
ACCESS_LAYER_URL=http://localhost:5173 pnpm run dev
pnpm --filter access-layer-web run dev
```

## Layout

| Path             | What is in it                                                                       |
| ---------------- | ----------------------------------------------------------------------------------- |
| `src/core`       | Pure logic: capabilities, secret references, tool declarations, encryption          |
| `src/services`   | Effect services for the vault, servers, agents, grants, approvals and the audit log |
| `src/downstream` | MCP client, OAuth and the network guard for downstream servers                      |
| `src/api`        | The REST contract (`HttpApi`) and the clients that follow from it                   |
| `src/http`       | Handlers of the REST API, sign-in, discovery and the web app                        |
| `src/mcp`        | The MCP server and its tools                                                        |
| `src/auth`       | Better Auth with the plugins for organizations, agent auth and OAuth                |
| `src/adapters`   | The parts that a host can replace, with their contracts                             |
| `src/cli`        | The `access-layer` command                                                          |
| `web`            | The web app: TanStack Start as a single-page app, Tailwind CSS, Base UI             |
| `examples/neon`  | The deployment on Neon                                                              |

`pnpm run build` puts the web app into `dist` as one module, so the npm package has no files that a bundler can miss.

## Checks

```bash
pnpm run lint
pnpm run lint:oracles
pnpm run format:check
pnpm run typecheck
pnpm run build && pnpm run test
```

The tests run against a real database and real MCP servers on localhost. The default database is PGlite. For Postgres, set `TEST_DATABASE_URL`, and every test file creates a database there. CI runs both.

### Mobile layout

After `pnpm run build`, run `node scripts/check-mobile.ts` with `agent-browser` and Chromium installed. It starts the built CLI with a temporary home and database, opens Team at 320 × 640, and checks long names, invitation dialogs and copy feedback. When Chromium grants clipboard access, the check compares the copied link with the displayed URL.

### Gateway benchmark

Run `pnpm run bench` on Node 24. It creates a fresh in-memory PGlite database, two local HTTP MCP servers and a gateway on a free loopback port. Set `TEST_DATABASE_URL` to use a disposable Postgres cluster. Each run leaves a test database on that cluster.

```sh
BENCH_SAMPLES=500 BENCH_WARMUP=50 BENCH_CONCURRENCY=4 BENCH_GRANTS=1000 pnpm run bench
```

The first three measurements time approval lookup for one catalog with individual grants, a wildcard or no grants. The HTTP measurements run REST access, MCP search and audited tool calls through REST and MCP code mode. Two agents share the gateway. The final workloads add one server with a tool per grant, list it over MCP and call a tool on the original server with the larger grant set.

Each workload warms up before collecting 200 samples by default. Workers send the next request when the previous response arrives. Compare matching rows on the same machine and database, with the same script and settings on both revisions. Alternate revisions and repeat runs. Compare successful requests per second and p50, p95 and p99 latency. CPU, resident memory and event loop delay cover the whole Node process, including the clients, MCP servers and PGlite. Postgres runs separately. A null delay means the timer took no samples.

The benchmark checks each response, counts downstream writes and audit events including warmup, and verifies the audit chain. Failed requests make the command fail. Compare runs only when the final record says `"verified":true`.

The Gateway benchmark workflow runs both revisions twice on the same Postgres runner. It uses the candidate script and dependencies for both, so the baseline must support them. Download the four JSONL files from the `gateway-benchmark` artifact.

### Oracles

`tests/oracles` holds the promises of the README and of `docs/security.md` as laws, written with [`@tanstack/oracles`](https://github.com/TanStack/oracles). Each file starts with its laws. It generates inputs, such as a sequence of grants and revocations, and compares the code with a small model that states the rule in another way. `pnpm run test` runs them with all other tests, and the [Z3 checks](docs/verification.md) exercise pause and resume against the services on both databases. To run all the oracles with the gap check:

```bash
pnpm run gaps:oracles --contexts 2
```

The gap check changes the code of one module, one place at a time, and reports each change that no law notices. A finished change of an owned module has 0 gaps:

```bash
export TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/postgres"
pnpm run gaps:oracles --source src/services/grants.ts --contexts 2
```

The modules in `src/services` need a Postgres server for it. PGlite has one connection, so changes never happen at the same time there, and a missing lock goes unnoticed. The check takes up to 15 minutes for a module, and a workflow runs it for all of them every week.

## Publishing to npm

Every push to `main` runs `.github/workflows/release.yml`: all checks, then `npm publish` with provenance, then a GitHub release.

`scripts/release-version.ts` picks the version. It is the one in `package.json` when npm does not have it yet, and the next patch otherwise. For a minor or major release, change `version` in `package.json` in the pull request. The version 1.0.0 cannot be used, because an earlier owner of the name unpublished it, so the script continues with 1.0.1.

A second run for the same commit publishes nothing.

npm accepts the workflow through [trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no npm token. The settings at https://www.npmjs.com/package/access-layer/access are:

| Field             | Value            |
| ----------------- | ---------------- |
| Organization      | `neon-solutions` |
| Repository        | `access-layer`   |
| Workflow filename | `release.yml`    |
| Environment       | `npm`            |
