import { createServer } from "node:http";
import { inspect } from "node:util";

import { Config, ConfigProvider, Effect, Fiber, Layer, Logger, Redacted, Tracer } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AgentClient, type AgentClientOptions } from "../src/api/effect-client.ts";
import { startApp, type TestApp } from "./support/app.ts";
import { listen, startTracker } from "./support/downstream.ts";

let app: TestApp;
let server: Awaited<ReturnType<typeof listen>>;
let tracker: Awaited<ReturnType<typeof startTracker>>;

beforeAll(async () => {
  let handle: (request: Request) => Promise<Response> = async () => new Response(null);
  server = await listen((request) => handle(request));
  app = await startApp({ baseUrl: server.url });
  handle = app.fetch;
  tracker = await startTracker();
  tracker.state.apiKey = "";
  await app.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "none",
  });
  await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "first-value" });
});
afterAll(async () => {
  await app.close();
  await server.close();
  await tracker.close();
});

const layer = (options: Omit<AgentClientOptions, "baseUrl"> & { readonly baseUrl?: string }) =>
  AgentClient.layer({ baseUrl: server.url, ...options }).pipe(
    Layer.provideMerge(FetchHttpClient.layer),
  );

const answer = async (id: string, decision: "approve" | "deny") => {
  let pending: { id: string } | undefined;
  while (!pending) {
    const list = await app.owner("GET", "/api/v1/approvals?status=pending");
    pending = list.body.find((entry: { agentId: string }) => entry.agentId === id);
  }
  await app.owner("POST", `/api/v1/approvals/${pending.id}`, { decision });
};

describe("the client for Effect programs", () => {
  it("works with secrets, tools and requests", async () => {
    const { token } = await app.createAgent([
      { capability: "secrets.read.default.KEY" },
      { capability: "secrets.write.default.KEY" },
      { capability: "tools.tracker.create_issue" },
    ]);
    const program = Effect.gen(function* () {
      const agent = yield* AgentClient;
      expect(yield* agent.access()).toMatchObject({
        secrets: [{ name: "KEY" }],
        tools: [{ name: "create_issue" }],
      });
      const first = yield* agent.readSecret("KEY");
      expect(inspect(first)).toContain("<redacted>");
      expect(Redacted.value(first)).toBe("first-value");

      const written = yield* agent.writeSecret("default/KEY", {
        value: Redacted.make("second-value"),
      });
      expect(written.version).toBe(2);
      const described = yield* agent.writeSecret("KEY", { note: "For the tracker" });
      expect(described).toMatchObject({ note: "For the tracker", version: 2 });
      expect(Redacted.value(yield* agent.readSecret("default/KEY"))).toBe("second-value");

      // Programs pass optional fields that are not set.
      const issue = { repo: "a/b", title: "From a program", label: undefined };
      expect(yield* agent.callTool("tracker", "create_issue", issue)).toEqual({
        number: expect.any(Number),
      });
      const requests = yield* agent.requestAccess({
        capabilities: ["tools.tracker.delete_repo"],
        reason: "Clean up",
      });
      expect(requests).toMatchObject([{ capability: "tools.tracker.delete_repo" }]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer({ token: Redacted.make(token) }))));
  });

  it("reads its options from the config, and says which one is missing", async () => {
    const { token } = await app.createAgent([]);
    const access = (env: Record<string, string>) =>
      AgentClient.pipe(
        Effect.flatMap((agent) => agent.access()),
        Effect.provide(
          AgentClient.layerConfig({
            baseUrl: Config.String("ACCESS_LAYER_URL"),
            token: Config.Redacted("ACCESS_LAYER_TOKEN"),
          }).pipe(Layer.provide(FetchHttpClient.layer)),
        ),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
      );
    const env = { ACCESS_LAYER_URL: server.url };
    expect(await Effect.runPromise(access({ ...env, ACCESS_LAYER_TOKEN: token }))).toMatchObject({
      secrets: [],
      tools: [],
    });
    const error = await Effect.runPromise(Effect.flip(access(env)));
    expect(error._tag).toBe("ConfigError");
    expect(String(error)).toContain("ACCESS_LAYER_TOKEN");
  });

  it("fails with an error for every reason", async () => {
    const { token } = await app.createAgent([
      { capability: "secrets.read.default.*" },
      { capability: "tools.tracker.create_issue" },
      { capability: "tools.tracker.delete_repo", approval: "required" },
    ]);
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const tags = await Effect.runPromise(
      Effect.gen(function* () {
        const agent = yield* AgentClient;
        const stranger = yield* AgentClient.make({
          baseUrl: server.url,
          token: Redacted.make("alt_unknown"),
        });
        const nobody = yield* AgentClient.make({
          baseUrl: "http://127.0.0.1:1",
          token: Redacted.make(token),
        });
        const tagOf = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>) =>
          call.pipe(
            Effect.flip,
            Effect.map((error) => error._tag),
          );
        return {
          denied: yield* tagOf(agent.writeSecret("KEY", { note: "No" })),
          missing: yield* tagOf(agent.readSecret("MISSING")),
          waiting: yield* tagOf(agent.callTool("tracker", "delete_repo", { repo: "a/b" })),
          failed: yield* tagOf(agent.callTool("tracker", "create_issue", { repo: 1 })),
          circular: yield* tagOf(agent.callTool("tracker", "create_issue", circular)),
          dots: yield* tagOf(agent.readSecret("..")),
          dotsInWrite: yield* tagOf(agent.writeSecret("../KEY", { note: "No" })),
          dotsInTool: yield* tagOf(agent.callTool("tracker", "..")),
          empty: yield* tagOf(agent.readSecret("default/")),
          unicode: yield* tagOf(agent.readSecret("\uD83D")),
          stranger: yield* tagOf(stranger.access()),
          nobody: yield* tagOf(nobody.access()),
        };
      }).pipe(Effect.provide(layer({ token: Redacted.make(token) }))),
    );
    expect(tags).toEqual({
      denied: "Forbidden",
      missing: "NotFound",
      waiting: "ApprovalPending",
      failed: "UpstreamError",
      circular: "InvalidRequest",
      dots: "InvalidRequest",
      dotsInWrite: "InvalidRequest",
      dotsInTool: "InvalidRequest",
      empty: "InvalidRequest",
      unicode: "InvalidRequest",
      stranger: "Unauthorized",
      nobody: "HttpClientError",
    });
  });

  it("tells once that it waits for a person, and continues with their answer", async () => {
    const { token, id } = await app.createAgent([
      { capability: "tools.tracker.delete_repo", approval: "required" },
    ]);
    const links: Array<string> = [];
    const call = (repo: string) =>
      Effect.runPromise(
        AgentClient.pipe(
          Effect.flatMap((agent) => agent.callTool("tracker", "delete_repo", { repo })),
          Effect.catchTag("Forbidden", (error) => Effect.succeed(error.message)),
          Effect.provide(
            layer({
              token: Redacted.make(token),
              waitSeconds: 10,
              onWaiting: ({ approvalUrl }) => Effect.sync(() => links.push(approvalUrl)),
            }),
          ),
        ),
      );
    const [approved] = await Promise.all([call("c/d"), answer(id, "approve")]);
    expect(approved).toBe("Deleted c/d");
    const [denied] = await Promise.all([call("e/f"), answer(id, "deny")]);
    expect(denied).toContain("denied");
    expect(links).toHaveLength(2);
    expect(links[0]).toContain(server.url);
  });

  it("aborts the request when it is interrupted", async () => {
    const arrived = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const silent = createServer((request) => {
      request.socket.on("close", () => aborted.resolve());
      arrived.resolve();
    });
    await new Promise<void>((resolve) => {
      silent.listen(0, "127.0.0.1", resolve);
    });
    const address = silent.address();
    if (!address || typeof address === "string") throw new Error("The server has no port");
    const fiber = Effect.runFork(
      AgentClient.pipe(
        Effect.flatMap((agent) => agent.access()),
        Effect.provide(
          layer({ baseUrl: `http://127.0.0.1:${address.port}`, token: Redacted.make("alt_x") }),
        ),
      ),
    );
    await arrived.promise;
    await Effect.runPromise(Fiber.interrupt(fiber));
    await expect(aborted.promise).resolves.toBeUndefined();
    silent.close();
  });

  it("keeps the token and secret values out of errors, logs and traces", async () => {
    // Another version of the server, whose answers do not fit.
    const other = await listen(async (request) =>
      request.method === "GET"
        ? Response.json({ value: "secret-in-answer", name: 1 })
        : new Response("no", { status: 500 }),
    );
    const tags: Array<string> = [];
    const seen: Array<string> = [];
    const spans: Array<Tracer.Span> = [];
    const show = (value: unknown) => seen.push(inspect(value, { depth: 20 }), String(value));
    const program = Effect.gen(function* () {
      const agent = yield* AgentClient;
      const errors = yield* Effect.all([
        Effect.flip(agent.readSecret("KEY")),
        Effect.flip(agent.writeSecret("KEY", { value: Redacted.make("secret-in-request") })),
        // Longer than the server accepts, so the client refuses it.
        Effect.flip(
          agent.writeSecret("KEY", { value: Redacted.make("secret-in-request".repeat(5000)) }),
        ),
      ]);
      for (const error of errors) {
        tags.push(error._tag);
        show(error);
        seen.push(JSON.stringify(error) ?? "");
        yield* Effect.logError("failed", error);
      }
    });
    await Effect.runPromise(
      program.pipe(
        Effect.provide([
          layer({ baseUrl: other.url, token: Redacted.make("alt_secret-token") }),
          Logger.layer([Logger.make(({ message }) => void show(message))]),
        ]),
        Effect.withTracer(
          Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          }),
        ),
      ),
    );
    await other.close();
    expect(tags).toEqual(["SchemaError", "HttpClientError", "SchemaError"]);
    for (const span of spans) show([...span.attributes]);
    expect(spans.map(({ name }) => name)).toContain("agent_client.read_secret");
    expect(seen.join("\n")).not.toMatch(/secret-in-answer|secret-in-request|secret-token/u);
  });
});
