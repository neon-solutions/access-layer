# Configuration

`access-layer serve` and `optionsFromEnv` read these variables. [`.env.example`](../.env.example) has all of them.

| Variable                                    | Default                  | What it does                                                                                                   |
| ------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `ACCESS_LAYER_URL`                          | `http://localhost:3000`  | The public address                                                                                             |
| `ACCESS_LAYER_SECRET`                       | A file for local servers | Encrypts secrets and signs sessions. At least 32 characters.                                                   |
| `ACCESS_LAYER_PREVIOUS_SECRETS`             |                          | Earlier values, separated by commas, while you replace the secret                                              |
| `DATABASE_URL`                              |                          | Postgres. Without it, `serve` uses PGlite in `ACCESS_LAYER_DATA_DIR`.                                          |
| `ACCESS_LAYER_DATA_DIR`                     | `~/.access-layer`        | The local database and its key                                                                                 |
| `HOST`, `PORT`                              | `127.0.0.1`, `3000`      | Where `serve` listens. The setup link has a token when other machines can reach it.                            |
| `ACCESS_LAYER_SIGNUPS`                      | `invited`                | With `open`, anybody can create an account and an organization. With `invited`, both need an invitation.       |
| `ACCESS_LAYER_ALLOW_PRIVATE_NETWORK`        | `false`                  | Allows MCP servers on private addresses and over http                                                          |
| `ACCESS_LAYER_REDACT_ARGUMENTS`             | `false`                  | Keeps the arguments of tool calls out of the audit log                                                         |
| `ACCESS_LAYER_AUDIT_OTLP_URL`               |                          | Sends a copy of the audit log to this OpenTelemetry endpoint, such as `https://collector.example.com/v1/logs`  |
| `ACCESS_LAYER_AUDIT_OTLP_HEADERS`           |                          | Headers for it, such as `authorization=Bearer%20<token>`. Commas separate several, and values are URL-encoded. |
| `ACCESS_LAYER_TRUST_PROXY`                  | `false`                  | Reads the client address from `X-Forwarded-For`                                                                |
| `RESEND_API_KEY`, `ACCESS_LAYER_EMAIL_FROM` |                          | Sends invitations and password resets with Resend                                                              |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`  |                          | Sign-in with GitHub                                                                                            |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`  |                          | Sign-in with Google                                                                                            |

The callback URLs for social sign-in are `<your server>/api/auth/callback/github` and `<your server>/api/auth/callback/google`. Social sign-in follows the same invitation rule as passwords.

## Accounts without email

Without an email adapter, the page Team shows a link for every invitation, which you send to the person. An operator with access to the database can reset a password:

```bash
access-layer reset-password ada@example.com
```

## The local database

One process at a time can use the folder in `ACCESS_LAYER_DATA_DIR`. Stop `access-layer serve` before you run `rotate-key`, `reset-password`, `remove-passkeys` or another command that opens the database. With `DATABASE_URL`, the commands work while the server runs.

## Replace the encryption key

A local server keeps its key in the file `secret` of `ACCESS_LAYER_DATA_DIR`. Stop the server and run `access-layer rotate-key`, which puts a new key there and encrypts all stored values with it.

With `ACCESS_LAYER_SECRET`:

1. Create a value with `access-layer generate-key`.
2. Set it as `ACCESS_LAYER_SECRET` and move the old one to `ACCESS_LAYER_PREVIOUS_SECRETS`. Deploy or restart.
3. Run `access-layer rotate-key` with the same variables.
4. Remove `ACCESS_LAYER_PREVIOUS_SECRETS`. Deploy or restart.

Run step 3 directly after step 2, because nobody can sign in in between. Everybody has to sign in again after it. Agent tokens and connected MCP servers continue to work.

## MCP servers

A server has a URL and optional headers. Both can contain references: `${secrets.NAME}` for the project `default` and `${secrets.billing.NAME}` for another one. access-layer replaces them for each request, so a changed secret applies immediately.

access-layer checks a server when you add it and about every ten minutes after that. The check lists the tools of the server, which also proves that its API key or sign-in works. The page of the server shows the last result.
