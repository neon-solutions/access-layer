# access-layer

A secret vault and MCP gateway for agents, published as the npm package `access-layer`. [README.md](README.md) shows the interface, and [CONTRIBUTING.md](CONTRIBUTING.md) has the layout, the checks and the release process.

## Rules

- **Secret values never reach an MCP answer, a log, an error message or the audit log.** An agent gets values only through the REST API and the CLI. New output that can contain text of a downstream server goes through the redaction in `src/services`.
- **Every action writes an audit entry.** A change commits together with its entry (`audit.together`). A tool call and a secret read write the entry first.
- **Access is denied by default.** A new way to act for an agent goes through `Gateway`, which checks grants, approvals and arguments.
- **The server is Effect v4.** Services are `Context.Service` classes with `make` and `static readonly layer`, failures are tagged errors in the error channel, and operations are named with `Effect.fn`. Effects run only in `src/index.ts`, `src/cli/main.ts` and `src/api/client.ts`, and where a library calls back with promises (Better Auth, Kysely, the code runtime).
- **Adapters are plain TypeScript** (`src/adapters/contracts.ts`), so nobody needs Effect to write one.
- **SQL works on PGlite and Postgres.** Postgres returns `bigint` as a string.
- **Tests use real parts**: no mocks, no skipped tests. Test through HTTP, MCP or the CLI.
- **Migrations only move forward.** Published ones in `src/db/migrations.ts` never change.
- **The previous release keeps running while a new one migrates**, so a migration must not break it.
- TypeScript runs without a build step in development, so there are no enums, namespaces or parameter properties, and imports end in `.ts`.

## Before a pull request

Run the checks in CONTRIBUTING.md. For changes to the web app, also build it, run `node dist/cli/main.js serve` and look at the pages in light and dark mode and on a narrow screen.
