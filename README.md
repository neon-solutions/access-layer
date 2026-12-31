# access-layer

Keep your tools when you switch agent harnesses. Connect your MCP servers once to [access-layer](https://access-layer.dev), a self-hosted MCP gateway and secret vault. In any harness that supports MCP over HTTP, add the same `/mcp` endpoint and select the same agent to use its existing grants.

If you run agents on a VPS, give each one exactly the credentials it needs. For example, let an invoice sync agent read only `billing/API_KEY` from the vault. For an agent that reads GitHub issues, grant just `issue_read`. The gateway sends the token to GitHub and returns the result to the agent.

- **Vault.** Secrets with a project, tags, a note and an expiry. Agents see that context, and they use a value through the CLI, so it stays out of the chat.
- **MCP gateway.** One MCP endpoint in front of all your MCP servers. access-layer injects the API keys, refreshes OAuth sign-ins and checks every server.
- **Code mode.** Agents find tools with `search` and call them from JavaScript with `execute`, so 200 tools cost five tool definitions in the context.
- **Fine-grained, temporary access.** For example three secrets to read, four tools of one server and two of another, for one hour.
- **Approvals.** A grant can require that a person approves every call.
- **Audit log.** Every read, call, grant and denial, in a hash chain that shows later changes.

![An approval request with the exact arguments of the call](docs/images/approval.png)

## Quick start

Node.js 22.18 or newer is the only requirement. Without `DATABASE_URL`, the data goes to `~/.access-layer`.

```bash
npx access-layer serve
```

```text
access-layer is ready: http://localhost:3000
Set it up: http://localhost:3000/setup
```

Open the link, create the first account and your organization, and invite your team. Then:

1. **Add a secret**, such as `GITHUB_TOKEN` in the project `github`.
2. **Add an MCP server** that uses it: the URL `https://api.githubcopilot.com/mcp/` and the header `Authorization: Bearer ${secrets.github.GITHUB_TOKEN}`. Servers with OAuth need only the URL and a click on Connect.
3. **Connect an agent** and grant it what it needs.

To share one server with a team, [host it](docs/hosting.md). The example for Neon deploys the database, the server and its schedule together.

## Connect an agent

### Over MCP

Add `<your server>/mcp` to any MCP client. The client opens the browser, where you sign in and choose which agent it is:

```bash
claude mcp add --transport http access-layer https://access.example.com/mcp
```

For agents without a browser, create a token on the page of the agent and send it as `Authorization: Bearer alt_…`.

An agent for one task can have an end, which you choose when you create or accept it. It loses all of its access then. The web app offers one hour to 30 days, and the API takes any number of minutes up to a year in `expiresInMinutes`. For an MCP client, create the agent first and choose it when you sign in.

| Tool             | What it does                                                                 |
| ---------------- | ---------------------------------------------------------------------------- |
| `search`         | Finds tools that this agent may call and returns their TypeScript types      |
| `execute`        | Runs JavaScript in a sandbox that can call those tools                       |
| `resume`         | Continues a program after a person approved a call                           |
| `request_access` | Asks an administrator for more access, with a reason and a duration          |
| `list_secrets`   | Names, notes, tags and expiry of the secrets, and the command that uses them |

An agent that wants to close stale issues runs this:

```js
const repo = { owner: "acme", repo: "api" };
const { issues } = await tools.github.list_issues({ ...repo, state: "OPEN" });
const stale = issues.filter((issue) => issue.updated_at < "2026-01-01");
for (const { number } of stale) {
  await tools.github.issue_write({
    ...repo,
    method: "update",
    issue_number: number,
    state: "closed",
  });
}
return stale.length;
```

When `issue_write` needs approval, `execute` answers with a link for the user and an execution ID. After the approval, `resume` continues the program without repeating the calls that finished.

### Over the CLI

Values of secrets are never part of an MCP answer. The CLI passes them to a program instead:

```bash
npm install --global access-layer
access-layer login https://access.example.com --request 'secrets.read.billing.*'

access-layer secrets list
access-layer run --secret billing/STRIPE_KEY -- node sync.js
openssl rand -hex 32 | access-layer secrets set billing/SESSION_KEY --note "Signs sessions" --expires 90d
access-layer request secrets.read.billing.STRIPE_KEY --reason "Test the webhook" --for 1h
```

`login` makes the machine an agent with its own key, and a person confirms it in the browser. `run` replaces the values in the output of the program with `***`, also when the program prints them as Base64, hex, in a URL, in a form, or in JSON. A value with several lines, such as a private key, is also replaced line by line. Values and lines with fewer than 6 characters stay, and so does a value that the program splits.

An agent sees the name, note, tags and expiry of its secrets. `--expires` takes a day (`2027-01-31`), a time with a time zone (`2027-01-31T09:00:00Z`), or a duration in minutes, hours, days or weeks (`90d`). `never` removes the expiry.

In CI, set a token of the agent instead of signing in:

```yaml
- run: npx access-layer run --project billing -- npm test
  env:
    ACCESS_LAYER_URL: https://access.example.com
    ACCESS_LAYER_TOKEN: ${{ secrets.ACCESS_LAYER_TOKEN }}
```

### From code

```ts
import { createAgentClient } from "access-layer/client";

const agent = createAgentClient({
  baseUrl: "https://access.example.com",
  token: process.env.ACCESS_LAYER_TOKEN ?? "",
});
const key = await agent.readSecret("billing/STRIPE_KEY");
const issue = await agent.callTool("github", "issue_read", {
  method: "get",
  owner: "acme",
  repo: "api",
  issue_number: 7,
});
```

Programs written with [Effect](https://effect.website) v4 use `AgentClient`, which has the same methods with typed errors. Secret values are `Redacted`, so logs and traces don't show them. It needs `effect` 4.2.2 or newer in the 4.x line.

```ts
import { Config, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { AgentClient } from "access-layer/client/effect";

const program = Effect.gen(function* () {
  const agent = yield* AgentClient;
  const key = yield* agent.readSecret("billing/STRIPE_KEY");
  const issue = yield* agent.callTool("github", "issue_read", {
    method: "get",
    owner: "acme",
    repo: "api",
    issue_number: 7,
  });
  return { key, issue };
}).pipe(Effect.catchTag("Forbidden", (error) => Effect.logWarning(error.message)));

const AgentClientLive = AgentClient.layerConfig({
  baseUrl: Config.String("ACCESS_LAYER_URL"),
  token: Config.Redacted("ACCESS_LAYER_TOKEN"),
}).pipe(Layer.provide(FetchHttpClient.layer));

await Effect.runPromise(program.pipe(Effect.provide(AgentClientLive)));
```

A call that needs approval fails with `ApprovalPending`, which has the `approvalUrl`. To wait for the answer instead, add `waitSeconds`. `onWaiting` runs once when the wait starts, so a program can show the link:

```ts
const AgentClientLive = AgentClient.layerConfig({
  baseUrl: Config.String("ACCESS_LAYER_URL"),
  token: Config.Redacted("ACCESS_LAYER_TOKEN"),
  waitSeconds: Config.succeed(60),
  onWaiting: Config.succeed((pending) => Effect.log(pending.approvalUrl)),
}).pipe(Layer.provide(FetchHttpClient.layer));
```

`AgentClient.make(options)` returns a client without a layer, for programs that act as several agents.

Both clients use the REST API, which `/api/v1/openapi.json` describes.

## Access

A grant is a capability, an optional expiry, and whether a person approves each call. An agent without grants can do nothing.

| Capability                        | Allows                              |
| --------------------------------- | ----------------------------------- |
| `secrets.read.billing.STRIPE_KEY` | Reading one secret                  |
| `secrets.write.billing.*`         | Creating and changing secrets there |
| `tools.github.issue_write`        | Calling one tool of one server      |
| `tools.github.*`                  | Calling every tool of one server    |

A tool call uses the secrets of its server without giving them to the agent. An agent that may call `tools.github.*` cannot read `GITHUB_TOKEN`, and access-layer removes the value when a server repeats it in an answer.

A grant for a tool can also limit the arguments. This one allows `issue_write` in two repositories:

```json
{ "owner": "acme", "repo": { "in": ["api", "web"] } }
```

The operators are `eq`, `in`, `not_in`, `min` and `max`. A call that breaks a limit is refused with the reason, such as `repo: one of "api", "web"`. An argument that the call leaves out breaks every limit on it.

The most specific grant decides a call. With `tools.github.*` and a second grant for `tools.github.issue_write` that needs approval, only `issue_write` waits for a person. Among equally specific grants, the newest one that allows the arguments decides.

A grant without an expiry replaces the earlier ones for the same capability, also when it answers a request of the agent. A grant with an expiry counts on top of them until it ends, and an agent gets the time that it asked for from the moment of the approval. When an agent changes what it asks for, that is a new request, and nobody can approve the earlier one anymore. The page of an agent shows the active grants, the open requests and the newest 500 of all grants and requests, with the reason and what became of each one.

People have one of three roles. Members connect their own agents and ask for access. Administrators also manage secrets, servers, grants and the team, and they answer requests and approvals. Owners can appoint other owners.

An agent that controls the browser of a person could approve its own requests. Whoever adds a passkey under Your account confirms each approval, grant, token, invitation and shown secret on their device. [Security](docs/security.md#passkeys) has the details.

## Embed it

`access-layer serve` is a small shell around one function that answers web requests, so it also runs in a serverless function or inside your own server:

```ts
import { createAccessLayer, optionsFromEnv } from "access-layer";
import { postgres } from "access-layer/storage/postgres";
import { ui } from "access-layer/ui";

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error("Set DATABASE_URL");

const { fetch } = createAccessLayer({
  ...optionsFromEnv(process.env), // reads ACCESS_LAYER_SECRET and the other settings
  baseUrl: "https://access.example.com",
  storage: postgres({ url: DATABASE_URL }),
  ui,
});

export default { fetch };
```

`access-layer migrate` creates and updates the tables, and a schedule has to send `POST /internal/maintain` every few minutes. [Hosting](docs/hosting.md) has the details.

Each part is an adapter:

| Option            | Default                                      | Replace it to                                          |
| ----------------- | -------------------------------------------- | ------------------------------------------------------ |
| `storage`         | `postgres({ url })` or `pglite({ dataDir })` | Choose where the data lives                            |
| `secretStore`     | AES-256-GCM in the database                  | Keep values in AWS Secrets Manager or similar          |
| `codeRuntime`     | `quickJsRuntime()`                           | Run agent code in another sandbox                      |
| `email`           | None. Administrators share the links.        | Send invitations, for example with `resend()`          |
| `confirmDecision` | The passkey of the person, if they have one  | Ask on their phone or in a chat before access is given |
| `audit`           | The log is in the database                   | Also send it to your logging service with `otlp()`     |
| `ui`              | None                                         | Serve the web app, or leave it to another host         |

An adapter is an object with plain async functions:

```ts
import type { SecretStore } from "access-layer";

const secretStore: SecretStore = {
  get: async ({ organizationId, key }) => …,
  put: async ({ organizationId, key, value }) => …,
  remove: async ({ organizationId, key }) => …,
};
```

`confirmDecision` is a function. The decision goes through only when it returns `true` within 50 seconds, and `signal` aborts after that:

```ts
import type { ConfirmDecision } from "access-layer";

const confirmDecision: ConfirmDecision = async ({ user, action, target, detail }, { signal }) =>
  askOnPhone(user.email, `${action}: ${target}`, detail, signal); // "approval.approve: tools.github.issue_write"
```

`audit.sinks` get a copy of every entry. `otlp()` sends to anything that takes OpenTelemetry logs as JSON, such as Grafana Loki or an OpenTelemetry Collector:

```ts
import { createAccessLayer, otlp } from "access-layer";

createAccessLayer({
  …,
  audit: {
    sinks: [otlp({ url: "https://collector.example.com/v1/logs", headers: { authorization } })],
  },
});
```

Without code, set `ACCESS_LAYER_AUDIT_OTLP_URL` and `ACCESS_LAYER_AUDIT_OTLP_HEADERS`. When the endpoint fails, the same entries come again until it takes them. An entry that it refuses for its content is logged as an error and skipped. [Audit log](docs/security.md#audit-log) has the fields.

## Documentation

- [Hosting](docs/hosting.md): Neon, containers, and the web app on Vercel, Netlify or Cloudflare
- [Configuration](docs/configuration.md): environment variables, email, social sign-in, key rotation
- [Security](docs/security.md): what is encrypted, how agents sign in, and the limits of the design
- [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
