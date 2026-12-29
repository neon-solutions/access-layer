import { Context, Effect, Layer, RcMap, Ref, Schema } from "effect";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { HttpClient, HttpClientRequest } from "effect/http";
import { SqlClient } from "effect/sql";

import { type Unavailable, UpstreamError } from "../api/errors.ts";
import { VERSION } from "../version.ts";
import { mapStrings } from "../core/json.ts";
import { sha256 } from "../core/keyring.ts";
import { fillReferences, redactor, secretReferences } from "../core/references.ts";
import { orUnavailable } from "../db/helpers.ts";
import { Secrets } from "../services/secrets.ts";
import { describeNetworkError, DownstreamHttp } from "./http.ts";
import { ServerOAuth, SignInRequired } from "./oauth.ts";
import type { ServerTarget, StoredTool } from "./server-row.ts";

const protocols = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
];

const CONNECT_TIMEOUT = "20 seconds";
const CALL_TIMEOUT = "2 minutes";
const MAX_TOOL_PAGES = 10;
const MAX_MESSAGE_BYTES = 2_000_000;
/** The rest is for the message around them. */
const MAX_ARGUMENT_BYTES = MAX_MESSAGE_BYTES - 10_000;

/** Keys that somebody put into a header or the URL instead of a reference to the vault. */
const pastedKeys = (server: Pick<ServerTarget, "headers" | "url">) =>
  [...Object.entries(server.headers), ...new URL(server.url).searchParams].flatMap(
    ([name, value]) =>
      /auth|cookie|key|password|secret|token/iu.test(name) && secretReferences([value]).length === 0
        ? [value.replace(/^(?:Basic|Bearer|Token)\s+/iu, "")]
        : [],
  );

/** The server ran the tool, and the tool reported a failure. */
export class ToolFailed extends Schema.TaggedError<ToolFailed>()("ToolFailed", {
  message: Schema.String,
}) {}

interface Credentials {
  readonly headers: Readonly<Record<string, string>>;
  readonly url: string;
  /** Values that must not show up in an answer or an error message. */
  readonly sensitive: ReadonlyArray<string>;
  readonly accessToken: string | undefined;
}

interface Connection {
  readonly client: McpClient.McpClient;
  readonly credentials: Ref.Ref<Credentials>;
}

const decodeTool = Schema.decodeUnknownEffect(McpSchema.Tool);
const encodeTool = Schema.encodeUnknownEffect(McpSchema.Tool);

/** What a program gets back: the structured result, or else the text, parsed when it is JSON. */
export const toolValue = (result: McpSchema.CallToolResult): unknown => {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const texts = result.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  if (texts.length !== result.content.length) return { content: result.content };
  const text = texts.join("\n");
  if (/^\s*[[{]/u.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
};

const toolErrorText = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n") ||
  "The tool failed without a message";

/** Open MCP connections to downstream servers, with credentials injected into every request. */
export class Connections extends Context.Service<
  Connections,
  {
    readonly listTools: (
      server: ServerTarget,
    ) => Effect.Effect<
      { readonly protocol: string; readonly tools: ReadonlyArray<StoredTool> },
      SignInRequired | UpstreamError | Unavailable
    >;
    readonly callTool: (input: {
      readonly server: ServerTarget;
      readonly tool: StoredTool;
      readonly arguments: Readonly<Record<string, unknown>>;
      /** Other secrets that an error must not contain, because errors are logged. */
      readonly hiddenInErrors: ReadonlyArray<string>;
    }) => Effect.Effect<unknown, ToolFailed | SignInRequired | UpstreamError | Unavailable>;
  }
>()("access-layer/Connections") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const http = yield* DownstreamHttp;
    const secrets = yield* Secrets;
    const oauth = yield* ServerOAuth;

    const resolve = Effect.fn("connections.credentials")(function* (
      server: ServerTarget,
      refused?: string,
    ) {
      const paths = secretReferences([server.url, ...Object.values(server.headers)]);
      const { values: available, problems } = yield* secrets.values({
        organizationId: server.org_id,
        paths,
      });
      if (problems.length > 0) {
        return yield* new UpstreamError({ message: `${server.name}: ${problems.join(". ")}` });
      }
      const accessToken =
        server.auth === "oauth" ? yield* oauth.accessToken({ server, refused }) : undefined;
      const headers: Record<string, string> = Object.fromEntries(
        Object.entries(server.headers).map(([name, value]) => [
          name,
          fillReferences(value, available),
        ]),
      );
      if (accessToken !== undefined) headers["authorization"] = `Bearer ${accessToken}`;
      return {
        headers,
        url: fillReferences(server.url, available),
        sensitive: [
          ...available.values(),
          ...pastedKeys(server),
          ...(accessToken === undefined ? [] : [accessToken]),
        ],
        accessToken,
      } satisfies Credentials;
    });

    const open = Effect.fn("connections.open")(function* (server: ServerTarget) {
      const credentials = yield* Ref.make<Credentials>(yield* resolve(server));
      const authorized = http.client.pipe(
        HttpClient.mapRequestEffect((request) =>
          Effect.map(Ref.get(credentials), ({ headers }) =>
            HttpClientRequest.setHeaders(request, headers),
          ),
        ),
      );
      const { url } = yield* Ref.get(credentials);
      const connect = (protocol: (typeof protocols)[number]) =>
        Effect.gen(function* () {
          const transport = yield* McpClient.http({
            url,
            protocol,
            maxMessageBytes: MAX_MESSAGE_BYTES,
          }).pipe(Effect.provideService(HttpClient.HttpClient, authorized));
          const client = yield* McpClient.make({
            name: "access-layer",
            version: VERSION,
            timeout: CONNECT_TIMEOUT,
          }).pipe(Effect.provideService(McpClient.Transport, transport));
          return { client, credentials } satisfies Connection;
        });
      // The revision that worked last time goes first.
      const order = protocols.toSorted(
        (a, b) =>
          Number(b.protocolVersion === server.protocol) -
          Number(a.protocolVersion === server.protocol),
      );
      let failure: McpClientError.McpClientError | undefined;
      for (const protocol of order) {
        const attempt = yield* Effect.result(connect(protocol));
        if (attempt._tag === "Success") return attempt.success;
        failure = attempt.failure;
        // Another revision only helps when the server answered but did not understand.
        const { reason } = failure;
        const understood =
          (reason._tag === "HttpError" &&
            (reason.status === 401 || reason.status === 403 || reason.status >= 500)) ||
          reason._tag === "TransportError" ||
          reason._tag === "TimeoutError";
        if (understood) break;
      }
      return yield* failure ?? Effect.die("There is no MCP protocol to try");
    });

    const pool = yield* RcMap.make({
      lookup: (key: string) =>
        Effect.gen(function* () {
          const [id = "", revision = ""] = key.split(":");
          // The credentials of the caller belong to this revision and must not reach another URL.
          const [server] = yield* sql<ServerTarget>`select * from al_server
            where id = ${id} and revision = ${Number(revision)}`.pipe(
            orUnavailable("Reading the server"),
          );
          if (!server) {
            return yield* new UpstreamError({
              message: "Somebody changed this server in the meantime. Try again.",
            });
          }
          return yield* open(server);
        }),
      idleTimeToLive: "1 minute",
    });

    const explain = (
      server: ServerTarget,
      error: McpClientError.McpClientError,
      sensitive: ReadonlyArray<string>,
    ): ToolFailed | SignInRequired | UpstreamError => {
      const { reason } = error;
      const message = redactor(sensitive)(
        reason._tag === "TransportError" ? describeNetworkError(reason) : reason.message,
      );
      if (reason.message.includes("exceeds maxMessageBytes")) {
        return new UpstreamError({
          message: `${server.name}: The answer is larger than 2 MB. Ask for less.`,
        });
      }
      if (reason._tag === "InputRequiredError") {
        return new ToolFailed({
          message: `${server.slug} asks for more input during the call, which access-layer does not pass on`,
        });
      }
      if (reason._tag === "HttpError" && reason.status === 401) {
        return server.auth === "oauth"
          ? new SignInRequired({ message: `${server.name} no longer accepts the sign-in` })
          : new UpstreamError({
              message: `${server.name} refused the credentials (401). Check its headers.`,
            });
      }
      if (reason._tag === "HttpError" && reason.status >= 300 && reason.status < 400) {
        return new UpstreamError({
          message: `${server.name} redirects to another address. Enter that address as its URL.`,
        });
      }
      return new UpstreamError({ message: `${server.name}: ${message}` });
    };

    /**
     * Runs one operation. A 401 means that nothing ran, so a refreshed token gets a second try. The
     * same goes for a session that the server dropped. `sent` has the credentials that were sent,
     * because servers repeat them in answers. One secret can be a part of another one, so all that
     * have to be hidden in a text go to the same `redactor`.
     */
    const using = <A>(
      server: ServerTarget,
      use: (client: McpClient.McpClient) => Effect.Effect<A, McpClientError.McpClientError>,
      hiddenInErrors: ReadonlyArray<string> = [],
    ) => {
      const sent: Array<string> = [];
      const attempt = (fresh: Credentials) =>
        Effect.gen(function* () {
          sent.push(...fresh.sensitive);
          // The URL can contain a secret, and a connection keeps the URL that it started with.
          const urlHash = yield* Effect.promise(() => sha256(fresh.url));
          const key = `${server.id}:${server.revision}:${urlHash}`;
          return yield* Effect.gen(function* () {
            const { client, credentials } = yield* RcMap.get(pool, key);
            yield* Ref.set(credentials, fresh);
            return yield* use(client);
          }).pipe(
            // The next call starts with a new connection, whatever went wrong with this one.
            Effect.tapError(() => RcMap.invalidate(pool, key)),
          );
        }).pipe(Effect.scoped);
      const isRetryable = (error: McpClientError.McpClientError) =>
        (error.reason._tag === "HttpError" &&
          error.reason.status === 401 &&
          server.auth === "oauth") ||
        (error.reason._tag === "ClosedError" && error.reason.sessionExpired === true);
      return Effect.gen(function* () {
        const before = yield* resolve(server);
        const result = yield* attempt(before).pipe(
          Effect.catchTag("McpClientError", (error) =>
            isRetryable(error)
              ? resolve(
                  server,
                  error.reason._tag === "HttpError" ? before.accessToken : undefined,
                ).pipe(Effect.flatMap(attempt))
              : Effect.fail(error),
          ),
          Effect.catchTag("McpClientError", (error) =>
            Effect.fail(explain(server, error, [...sent, ...hiddenInErrors])),
          ),
        );
        return { result, sent };
      });
    };

    return Connections.of({
      listTools: Effect.fn("connections.list_tools")(function* (server) {
        const { result: found, sent } = yield* using(server, (client) =>
          Effect.map(client.listTools({ limits: { maxPages: MAX_TOOL_PAGES } }), (tools) => ({
            protocol: client.protocolVersion,
            tools,
          })),
        ).pipe(
          Effect.catchTag("ToolFailed", ({ message }) =>
            Effect.fail(new UpstreamError({ message })),
          ),
        );
        const tools = yield* Effect.forEach(found.tools, (tool) => encodeTool(tool)).pipe(
          Effect.mapError(
            () => new UpstreamError({ message: `${server.name} describes its tools incorrectly` }),
          ),
        );
        const redact = redactor(sent);
        return {
          protocol: found.protocol,
          tools: tools.map((tool) => ({
            ...tool,
            ...(tool.description === undefined ? {} : { description: redact(tool.description) }),
            inputSchema: mapStrings(tool.inputSchema, redact),
            ...(tool.outputSchema === undefined
              ? {}
              : { outputSchema: mapStrings(tool.outputSchema, redact) }),
          })),
        };
      }),
      callTool: Effect.fn("connections.call_tool")(function* (input) {
        const { server } = input;
        const tool = yield* decodeTool(input.tool).pipe(orUnavailable("Reading the stored tool"));
        if (Buffer.byteLength(JSON.stringify(input.arguments)) > MAX_ARGUMENT_BYTES) {
          return yield* new UpstreamError({
            message: `${server.name}: The arguments are larger than 2 MB, so the tool was not called.`,
          });
        }
        const { result, sent } = yield* using(
          server,
          (client) =>
            client.callTool({ tool, arguments: input.arguments }, { timeout: CALL_TIMEOUT }),
          input.hiddenInErrors,
        );
        if (result.isError) {
          const redact = redactor([...sent, ...input.hiddenInErrors]);
          return yield* new ToolFailed({ message: redact(toolErrorText(result)) });
        }
        return mapStrings(toolValue(result), redactor(sent));
      }),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
