import { Clock, Effect, Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

import { CurrentAgent } from "../api/middleware.ts";
import { Capability, Minutes } from "../api/schema.ts";
import { Settings } from "../config.ts";
import { declareTool, matches } from "../core/declarations.ts";
import { agentActor } from "../services/agents.ts";
import { Executions, type ExecutionResult } from "../services/executions.ts";
import { Gateway } from "../services/gateway.ts";
import { Grants } from "../services/grants.ts";
import { describeSecret } from "./secret-text.ts";

const DEFAULT_RESULTS = 8;
/** Below the 60 seconds after which many MCP clients give up on a call. */
const APPROVAL_WAIT_MS = 20_000;

/** A failure whose message goes to the agent. */
class ToolError extends Schema.TaggedError<ToolError>()("ToolError", {
  message: Schema.String,
}) {}

const dependencies = [CurrentAgent];

const search = Tool.make("search", {
  description:
    "Find the MCP tools that you may call. Returns TypeScript declarations for use in `execute`. Without a query, it lists every server with its tool names.",
  parameters: Schema.Struct({
    query: Schema.optionalKey(
      Schema.String.annotate({ description: "What you want to do, such as `create github issue`" }),
    ),
    server: Schema.optionalKey(
      Schema.String.annotate({ description: "Only tools of this server" }),
    ),
    limit: Schema.optionalKey(
      Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 50 })),
    ),
  }),
  success: Schema.String,
  failure: ToolError,
  dependencies,
})
  .annotate(Tool.Title, "Search tools")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false);

const execute = Tool.make("execute", {
  description: `Run JavaScript that calls MCP tools. The code is the body of an async function: call \`await tools.<server>.<tool>(args)\`, combine and filter the results, and \`return\` what you need. Find tools with \`search\` first. A failed tool call throws an Error. The sandbox has no network, no files and no imports.

When a call needs approval, the answer has the status \`awaiting_approval\` with a link. Give the link to the user, and call \`resume\` after they answered. Calls that finished are not repeated.`,
  parameters: Schema.Struct({
    code: Schema.NonEmptyString.check(Schema.isMaxLength(100_000)).annotate({
      description:
        "Such as `const { issues } = await tools.github.list_issues({ owner: 'acme', repo: 'api' }); return issues.length;`",
    }),
  }),
  success: Schema.String,
  failure: ToolError,
  dependencies,
}).annotate(Tool.Title, "Run code");

const resume = Tool.make("resume", {
  description: "Continue an execution that waits for approval.",
  parameters: Schema.Struct({ executionId: Schema.String }),
  success: Schema.String,
  failure: ToolError,
  dependencies,
}).annotate(Tool.Title, "Resume an execution");

const requestAccess = Tool.make("request_access", {
  description:
    "Ask an administrator for more access. Capabilities look like `tools.github.create_issue`, `tools.github.*`, `secrets.read.billing.STRIPE_KEY` or `secrets.write.billing.STRIPE_KEY`.",
  parameters: Schema.Struct({
    capabilities: Schema.NonEmptyArray(Capability).check(Schema.isMaxLength(20)),
    reason: Schema.NonEmptyString.check(Schema.isMaxLength(1000)).annotate({
      description: "What you need it for. The administrator reads this.",
    }),
    expiresInMinutes: Schema.optionalKey(Minutes).annotate({
      description: "How long you need it. Leave it out only for access that you need permanently.",
    }),
  }),
  success: Schema.String,
  failure: ToolError,
  dependencies,
}).annotate(Tool.Title, "Request access");

const listSecrets = Tool.make("list_secrets", {
  description:
    "List the secrets that you may use, with their notes, tags and expiry. Values are never part of the answer. The answer has the shell command that passes a secret to a program.",
  parameters: Schema.Struct({
    project: Schema.optionalKey(Schema.String),
    tag: Schema.optionalKey(Schema.String),
  }),
  success: Schema.String,
  failure: ToolError,
  dependencies,
})
  .annotate(Tool.Title, "List secrets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false);

export const accessToolkit = Toolkit.make(search, execute, resume, requestAccess, listSecrets);

const show = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "undefined");

const describeExecution = (result: ExecutionResult) => {
  if (result.status === "awaiting_approval") {
    const links = result.approvals.map(({ capability, url }) => `- ${capability}: ${url}`);
    return Effect.succeed(
      `status: awaiting_approval\nexecutionId: ${result.executionId}\n\nThese calls need the approval of a person:\n${links.join("\n")}\n\nGive the user the link, and call resume with the executionId after they answered.`,
    );
  }
  const logs = result.logs.length > 0 ? `\n\nlogs:\n${result.logs.join("\n")}` : "";
  return result.status === "completed"
    ? Effect.succeed(`${show(result.result)}${logs}`)
    : Effect.fail(new ToolError({ message: `${result.error}${logs}` }));
};

const asToolError = Effect.mapError(
  ({ message }: { readonly message: string }) => new ToolError({ message }),
);

export const accessToolkitLayer = accessToolkit.toLayer(
  Effect.gen(function* () {
    const settings = yield* Settings;
    const gateway = yield* Gateway;
    const executions = yield* Executions;
    const grants = yield* Grants;
    return accessToolkit.of({
      search: Effect.fn("mcp.search")(function* ({ query, server, limit }) {
        const agent = yield* CurrentAgent;
        const callable = yield* gateway.tools({ agent }).pipe(asToolError);
        if (callable.length === 0) {
          return "You may not call any tool yet. Ask for access with request_access, or ask the user to grant it.";
        }
        const all = callable.filter(
          (entry) => server === undefined || entry.server.slug === server,
        );
        if (all.length === 0) {
          const slugs = [...new Set(callable.map((entry) => entry.server.slug))];
          return `You may not call any tool of ${server}. Your servers: ${slugs.join(", ")}.`;
        }
        if (!query && server === undefined) {
          const names = Map.groupBy(all, (entry) => entry.server);
          return [...names]
            .map(
              ([{ slug, name }, tools]) =>
                `${slug} (${name}): ${tools.map(({ tool }) => tool.name).join(", ")}`,
            )
            .join("\n");
        }
        const ranked = all
          .map((entry) => ({
            ...entry,
            score: matches(
              query ?? "",
              `${entry.server.slug} ${entry.tool.name}`,
              `${entry.server.name} ${entry.tool.description ?? ""}`,
            ),
          }))
          .filter(({ score }) => !query || score > 0)
          .toSorted((a, b) => b.score - a.score);
        if (ranked.length === 0) {
          return `No tool matches. Call search without a query to list all ${all.length} tools.`;
        }
        const shown = ranked.slice(0, limit ?? DEFAULT_RESULTS);
        const more =
          ranked.length > shown.length
            ? `\n\n${ranked.length - shown.length} more match. Use a narrower query or a higher limit.`
            : "";
        return `${shown
          .map((entry) =>
            declareTool({
              server: entry.server.slug,
              name: entry.tool.name,
              description: entry.tool.description,
              inputSchema: entry.tool.inputSchema,
              outputSchema: entry.tool.outputSchema,
              needsApproval: entry.approval === "required",
            }),
          )
          .join("\n\n")}${more}`;
      }),
      execute: Effect.fn("mcp.execute")(function* ({ code }) {
        const agent = yield* CurrentAgent;
        const result = yield* executions
          .run({ agent, code, waitMs: APPROVAL_WAIT_MS })
          .pipe(asToolError);
        return yield* describeExecution(result);
      }),
      resume: Effect.fn("mcp.resume")(function* ({ executionId }) {
        const agent = yield* CurrentAgent;
        const result = yield* executions
          .resume({ agent, executionId, waitMs: APPROVAL_WAIT_MS })
          .pipe(asToolError);
        return yield* describeExecution(result);
      }),
      request_access: Effect.fn("mcp.request_access")(function* ({
        capabilities,
        reason,
        expiresInMinutes,
      }) {
        const agent = yield* CurrentAgent;
        const created = yield* grants
          .request({
            organizationId: agent.organizationId,
            agentId: agent.agentId,
            capabilities,
            reason,
            expiresInMinutes,
            actor: agentActor(agent),
          })
          .pipe(asToolError);
        return `Asked for ${created.map(({ capability }) => capability).join(", ")}. An administrator can answer at ${settings.baseUrl}/requests`;
      }),
      list_secrets: Effect.fn("mcp.list_secrets")(function* ({ project, tag }) {
        const agent = yield* CurrentAgent;
        const now = yield* Clock.currentTimeMillis;
        const secrets = yield* gateway.secrets({ agent }).pipe(asToolError);
        const found = secrets.filter(
          (secret) =>
            (project === undefined || secret.project === project) &&
            (tag === undefined || secret.tags.includes(tag)),
        );
        if (found.length === 0) {
          return secrets.length === 0
            ? "You may not use any secret yet. Ask for access with request_access."
            : `No secret matches. You may use ${secrets.length} in these projects: ${[...new Set(secrets.map((secret) => secret.project))].join(", ")}.`;
        }
        const example = found.find(({ read, expired }) => read !== null && !expired);
        const usage = example
          ? `\n\nRun a program with a secret in its environment. The value stays out of this conversation:\nnpx access-layer run --secret ${example.project}/${example.name} -- <command>\nThe command line is an agent with its own access. A person confirms it once:\nnpx access-layer login ${settings.baseUrl} --request 'secrets.read.${example.project}.${example.name}'`
          : "";
        return `${found.map((secret) => describeSecret(secret, now)).join("\n")}${usage}`;
      }),
    });
  }),
);
