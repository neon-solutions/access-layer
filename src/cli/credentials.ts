import { Config, Context, Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect";

import { AgentKey } from "./agent-key.ts";
import { CliFailure } from "./failure.ts";

const Stored = Schema.fromJsonString(
  Schema.Struct({
    /** The server that commands use without `--server`. */
    current: Schema.optionalKey(Schema.String),
    servers: Schema.Record(Schema.String, AgentKey),
  }),
);
type Stored = typeof Stored.Type;

export type Credential =
  | { readonly type: "token"; readonly baseUrl: string; readonly token: Redacted.Redacted }
  | { readonly type: "key"; readonly baseUrl: string; readonly key: AgentKey };

/** `https://access.example.com` from whatever address of the server somebody pasted. */
export const parseServerUrl = (value: string) =>
  URL.canParse(value) && /^https?:/u.test(value)
    ? Effect.succeed(new URL(value).origin)
    : Effect.fail(new CliFailure({ message: `Not an http(s) address: ${value}` }));

/** The sign-ins of this machine, in a file that only its user can read. */
export class Credentials extends Context.Service<
  Credentials,
  {
    readonly find: Effect.Effect<Credential, CliFailure>;
    readonly save: (input: {
      readonly baseUrl: string;
      readonly key: AgentKey;
    }) => Effect.Effect<void, CliFailure>;
    readonly remove: Effect.Effect<Option.Option<string>, CliFailure>;
  }
>()("access-layer/cli/Credentials") {
  static readonly make = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const url = yield* Config.option(Config.String("ACCESS_LAYER_URL"));
    const token = yield* Config.option(Config.Redacted("ACCESS_LAYER_TOKEN"));
    const home = yield* Config.String("HOME").pipe(
      Config.orElse(() => Config.String("USERPROFILE")),
    );
    const configHome = yield* Config.String("XDG_CONFIG_HOME").pipe(
      Config.withDefault(path.join(home, ".config")),
    );
    const directory = path.join(configHome, "access-layer");
    const file = path.join(directory, "config.json");

    const failed = (cause: { readonly message: string }) =>
      new CliFailure({ message: `${file}: ${cause.message}` });

    const read: Effect.Effect<Stored, CliFailure> = fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeEffect(Stored)),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed({ servers: {} } satisfies Stored),
      ),
      Effect.mapError(failed),
    );

    const write = Effect.fn("credentials.write")(function* (stored: Stored) {
      const text = yield* Schema.encodeEffect(Stored)(stored);
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      // A rename never leaves a half-written file, and the mode holds from the first byte.
      const temporary = `${file}.${crypto.randomUUID()}`;
      yield* fs.writeFileString(temporary, text, { mode: 0o600 });
      yield* fs.rename(temporary, file);
    }, Effect.mapError(failed));

    return Credentials.of({
      find: Effect.gen(function* () {
        if (Option.isSome(token)) {
          if (Option.isNone(url)) {
            return yield* new CliFailure({
              message: "ACCESS_LAYER_TOKEN needs ACCESS_LAYER_URL as well",
            });
          }
          return {
            type: "token",
            baseUrl: yield* parseServerUrl(url.value),
            token: token.value,
          } satisfies Credential;
        }
        const { current, servers } = yield* read;
        const baseUrl = Option.isSome(url) ? yield* parseServerUrl(url.value) : current;
        const key = baseUrl === undefined ? undefined : servers[baseUrl];
        if (!baseUrl || !key) {
          return yield* new CliFailure({
            message: `Not signed in${baseUrl ? ` to ${baseUrl}` : ""}. Run: access-layer login ${baseUrl ?? "<url>"}`,
          });
        }
        return { type: "key", baseUrl, key } satisfies Credential;
      }).pipe(Effect.withSpan("credentials.find")),
      save: Effect.fn("credentials.save")(function* ({ baseUrl, key }) {
        const stored = yield* read;
        yield* write({ current: baseUrl, servers: { ...stored.servers, [baseUrl]: key } });
      }),
      remove: Effect.gen(function* () {
        const { current, servers } = yield* read;
        if (current === undefined) return Option.none();
        const { [current]: _, ...others } = servers;
        const [next] = Object.keys(others);
        yield* write({ ...(next === undefined ? {} : { current: next }), servers: others });
        return Option.some(current);
      }).pipe(Effect.withSpan("credentials.remove")),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
