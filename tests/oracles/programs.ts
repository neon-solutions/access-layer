import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServer } from "effect/http";

import type { CodeRuntime } from "../../src/adapters/contracts.ts";
import { quickJsRuntime } from "../../src/adapters/quickjs.ts";
import { servicesLayer } from "../../src/app.ts";
import { resolveOptions } from "../../src/index.ts";
import type { AgentIdentity } from "../../src/services/agents.ts";
import { Approvals } from "../../src/services/approvals.ts";
import { Audit } from "../../src/services/audit.ts";
import { Executions } from "../../src/services/executions.ts";
import { Grants } from "../../src/services/grants.ts";
import { BASE_URL, SECRET, startApp } from "../support/app.ts";
import { emptyDatabase } from "../support/database.ts";
import { listen } from "../support/downstream.ts";

export interface Arrival {
  readonly tool: string;
  /** Which program sent it. */
  readonly run: string;
  readonly text: string;
  readonly ms: number;
}

const parameters = Schema.Struct({
  run: Schema.String,
  text: Schema.String,
  ms: Schema.Number,
});
const note = Tool.make("note", { parameters, success: Schema.String });
const publish = Tool.make("publish", { parameters, success: Schema.String });
const other = Tool.make("other", { parameters, success: Schema.String });

/** A real MCP server that answers each call with its number, after the time that the call names. */
const startNotebook = async () => {
  const arrivals: Array<Arrival> = [];
  const held = new Map<string, Promise<void>>();
  const take =
    (tool: string) =>
    ({ run, text, ms }: typeof parameters.Type) =>
      Effect.suspend(() => {
        const number = arrivals.filter((each) => each.run === run).length + 1;
        arrivals.push({ tool, run, text, ms });
        const release = held.get(run);
        if (ms > 0 && release) return Effect.promise(() => release).pipe(Effect.as(`#${number}`));
        return Effect.delay(Effect.succeed(`#${number}`), ms);
      });
  const toolkit = Toolkit.make(note, publish, other);
  const web = HttpRouter.toWebHandler(
    McpServer.layerHttp({
      name: "notebook",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
      registrations: McpServer.toolkit(toolkit).pipe(
        Layer.provide(
          toolkit.toLayer({
            note: take("note"),
            publish: take("publish"),
            other: take("other"),
          }),
        ),
      ),
    }).pipe(Layer.provide(HttpServer.layerServices)),
    { disableLogger: true },
  );
  const server = await listen(web.handler);
  return {
    arrivals,
    /** Keep delayed replies in flight until the driver has interrupted the program. */
    holdDelayed: (run: string) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held.set(run, promise);
      return () => {
        held.delete(run);
        resolve();
      };
    },
    url: `${server.url}/mcp`,
    close: async () => {
      await server.close();
      await web.dispose();
    },
  };
};

/** Everything that runs programs, with real QuickJS and a real MCP server. */
export const startPrograms = async () => {
  const database = await emptyDatabase();
  const notebook = await startNotebook();
  const { app, owner } = await startApp({
    storage: database.storage,
    baseUrl: BASE_URL,
  });
  const [person] = await database.query(`select u.id as user_id, o.id as organization_id
    from "user" u cross join organization o`);
  await owner("POST", "/api/v1/servers", {
    slug: "notebook",
    name: "Notebook",
    url: notebook.url,
    auth: "none",
  });
  const options = resolveOptions({
    baseUrl: BASE_URL,
    storage: database.storage,
    secret: SECRET,
    allowPrivateNetwork: true,
  });
  const runtime = ManagedRuntime.make(servicesLayer(options));
  const quickJs = quickJsRuntime();
  return {
    ...database,
    baseUrl: BASE_URL,
    Approvals,
    Audit,
    Executions,
    Grants,
    notebook,
    quickJs,
    organizationId: String(person.organization_id),
    userId: String(person.user_id),
    /** Builds the service again for each history, so that each one also covers how it starts. */
    run: <A, E>(
      program: Effect.Effect<
        A,
        E,
        ManagedRuntime.ManagedRuntime.Services<typeof runtime> | Executions
      >,
      code: CodeRuntime = quickJs,
    ) => runtime.runPromise(program.pipe(Effect.provide(Executions.layer(code), { local: true }))),
    createAgent: async (
      grants: ReadonlyArray<{
        readonly capability: string;
        readonly approval?: string;
      }>,
    ): Promise<AgentIdentity> => {
      const agent = await owner("POST", "/api/v1/agents", { name: "Claude" });
      const agentId = String(agent.body.id);
      await Promise.all(
        grants.map((grant) => owner("POST", `/api/v1/agents/${agentId}/grants`, grant)),
      );
      return {
        agentId,
        name: "Claude",
        organizationId: String(person.organization_id),
        organization: "Acme",
      };
    },
    close: async () => {
      await runtime.dispose();
      await app.close();
      await notebook.close();
    },
  };
};

export type TestPrograms = Awaited<ReturnType<typeof startPrograms>>;
