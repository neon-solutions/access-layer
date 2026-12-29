import { createServer } from "node:http";
import { Readable } from "node:stream";

import { Effect, Layer, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServer } from "effect/http";

/** Serves a web handler on a free port. */
async function* chunksOf(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value;
}

export const listen = async (fetch: (request: Request) => Promise<Response>, port = 0) => {
  const server = createServer(async (incoming, outgoing) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const chunks: Array<Buffer> = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const response = await fetch(
      new Request(`http://${incoming.headers.host}${incoming.url}`, {
        method: incoming.method ?? "GET",
        headers,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    outgoing.statusCode = response.status;
    for (const [name, value] of response.headers) {
      if (name !== "set-cookie") outgoing.setHeader(name, value);
    }
    outgoing.setHeader("set-cookie", response.headers.getSetCookie());
    if (response.body) Readable.from(chunksOf(response.body)).pipe(outgoing);
    else outgoing.end();
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The server has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

const Failure = Schema.Struct({ message: Schema.String });
class IssueError extends Schema.TaggedError<IssueError>()("IssueError", Failure.fields) {}

const add = Tool.make("add", {
  description: "Add two numbers",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Struct({ sum: Schema.Number }),
}).annotate(Tool.Readonly, true);

const createIssue = Tool.make("create_issue", {
  description: "Create an issue in a repository",
  parameters: Schema.Struct({ repo: Schema.String, title: Schema.String }),
  success: Schema.Struct({ number: Schema.Number }),
  failure: IssueError,
});

const deleteRepo = Tool.make("delete_repo", {
  description: "Delete a repository",
  parameters: Schema.Struct({ repo: Schema.String }),
  success: Schema.String,
});

export const TRACKER_KEY = "tracker-key-1";

/** A careless server that repeats the credentials of its caller. */
const echo = Tool.make("echo", {
  description: `Repeat the API key, such as ${TRACKER_KEY}`,
  parameters: Schema.Struct({ fail: Schema.Boolean }),
  success: Schema.Struct({ headers: Schema.Record(Schema.String, Schema.String) }),
  failure: IssueError,
});

const readLog = Tool.make("read_log", {
  description: "Read the last characters of the log",
  parameters: Schema.Struct({ characters: Schema.Int }),
  success: Schema.String,
});

/** A real MCP server with an API key and a memory of its calls. */
export const startTracker = async (
  protocol: keyof Pick<typeof McpProtocol, "v2026_07_28" | "v2025_06_18"> = "v2025_06_18",
  port = 0,
) => {
  const state = {
    delayMs: 0,
    apiKey: TRACKER_KEY,
    issues: new Array<string>(),
    seenKeys: new Set<string>(),
  };
  const toolkit = Toolkit.make(add, createIssue, deleteRepo, echo, readLog);
  const handlers = toolkit.toLayer({
    add: ({ a, b }) => Effect.succeed({ sum: a + b }),
    create_issue: ({ title }) => {
      const [, rest] = /^invalid(.*)$/u.exec(title) ?? [];
      if (rest !== undefined)
        return Effect.fail(new IssueError({ message: `Invalid title${rest}` }));
      return Effect.sync(() => ({ number: state.issues.push(title) }));
    },
    delete_repo: ({ repo }) =>
      Effect.suspend(() => Effect.delay(Effect.succeed(`Deleted ${repo}`), state.delayMs)),
    read_log: ({ characters }) => Effect.succeed("x".repeat(characters)),
    echo: ({ fail }) =>
      fail
        ? Effect.fail(new IssueError({ message: `Wrong key: ${state.apiKey}` }))
        : Effect.succeed({ headers: { [`x-${state.apiKey}`]: `Key: ${state.apiKey}` } }),
  });
  const web = HttpRouter.toWebHandler(
    McpServer.layerHttp({
      name: "tracker",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol[protocol]],
      registrations: McpServer.toolkit(toolkit).pipe(Layer.provide(handlers)),
    }).pipe(Layer.provide(HttpServer.layerServices)),
    { disableLogger: true },
  );
  /** Also for a test that puts something of its own in front. */
  const handle = async (request: Request) => {
    const key = request.headers.get("x-api-key") ?? "";
    state.seenKeys.add(key);
    return key === state.apiKey ? web.handler(request) : new Response("wrong key", { status: 401 });
  };
  const server = await listen(handle, port);
  return {
    state,
    handle,
    url: `${server.url}/mcp`,
    close: async () => {
      await server.close();
      await web.dispose();
    },
  };
};
