import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import {
  Config,
  Console,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schedule,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";

import { pglite } from "../adapters/pglite.ts";
import { postgres } from "../adapters/postgres.ts";
import type { Storage } from "../adapters/storage.ts";
import { httpLayer, isLocal, servicesLayer } from "../app.ts";
import { Auth } from "../auth/service.ts";
import { randomToken, setupTokenFor } from "../core/keyring.ts";
import { optionsFromEnv } from "../env.ts";
import { migrateAll, resolveOptions } from "../index.ts";
import { Maintenance } from "../services/maintenance.ts";
import { reencryptValues } from "../services/secret-values.ts";
import { ui } from "../ui.ts";
import { CliFailure } from "./failure.ts";

const DEFAULT_PORT = 3000;

const fail = (cause: unknown) =>
  new CliFailure({ message: cause instanceof Error ? cause.message : String(cause) });

/** The local folder with the database and the key, for servers without `DATABASE_URL`. */
const dataDirectory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.orElse(() => Config.String("USERPROFILE")));
  return yield* Config.String("ACCESS_LAYER_DATA_DIR").pipe(
    Config.withDefault(path.join(home, ".access-layer")),
  );
});

/** Creates the key of a local server once. The database cannot be read without it. */
const localSecret = Effect.fn("cli.local_secret")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, "secret");
  if (yield* fs.exists(file)) return (yield* fs.readFileString(file)).trim();
  if (yield* fs.exists(path.join(directory, "db"))) {
    return yield* new CliFailure({
      message: `${file} is missing, and the database in ${directory} needs it. Restore it or set ACCESS_LAYER_SECRET.`,
    });
  }
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const secret = randomToken();
  yield* fs.writeFileString(file, secret, { mode: 0o600, flag: "wx" });
  yield* Console.error(`Created the encryption key ${file}. Back it up with the database.`);
  return secret;
});

/** The options that every operator command shares, from the environment. */
const loadOptions = Effect.fn("cli.load_options")(function* (port: number) {
  const env = process.env;
  const databaseUrl = env["DATABASE_URL"];
  const baseUrl = env["ACCESS_LAYER_URL"] || `http://localhost:${port}`;
  const read = (secret: string | undefined, storage: Storage) =>
    Effect.try({
      try: () =>
        resolveOptions({
          ...optionsFromEnv(secret ? { ...env, ACCESS_LAYER_SECRET: secret } : env),
          baseUrl,
          storage,
          ui,
        }),
      catch: fail,
    });
  if (databaseUrl) return yield* read(undefined, postgres({ url: databaseUrl }));
  const path = yield* Path.Path;
  const directory = yield* dataDirectory;
  const secret = env["ACCESS_LAYER_SECRET"] || (yield* localSecret(directory));
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  return yield* read(secret, pglite({ dataDir: path.join(directory, "db") }));
}, Effect.mapError(fail));

const portConfig = Config.Int("PORT").pipe(Config.withDefault(DEFAULT_PORT));

/** Runs an operator command against the configured database. */
const withServices = Effect.fn("cli.with_services")(function* <A, E>(
  use: Effect.Effect<A, E, Layer.Success<ReturnType<typeof servicesLayer>>>,
) {
  const options = yield* loadOptions(yield* portConfig);
  return yield* use.pipe(Effect.provide(servicesLayer(options)));
}, Effect.mapError(fail));

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** What a proxy in front does on other hosts: the client address, and only our own host name. */
const guard = (options: { readonly local: boolean; readonly trustProxy: boolean }) =>
  <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // A website whose name points to 127.0.0.1 must not reach a local server.
      const host = `http://${request.headers["host"] ?? ""}`;
      if (options.local && !(URL.canParse(host) && LOOPBACK.has(new URL(host).hostname))) {
        return HttpServerResponse.text("Unknown host name", { status: 421 });
      }
      if (options.trustProxy) return yield* app;
      const address = Option.getOrElse(request.remoteAddress, () => "unknown");
      return yield* app.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          request.modify({ headers: Headers.set(request.headers, "x-forwarded-for", address) }),
        ),
      );
    });

export const serve = Command.make(
  "serve",
  {
    port: Flag.Int("port").pipe(Flag.withAlias("p"), Flag.withFallbackConfig(portConfig)),
    host: Flag.String("host").pipe(
      Flag.withDescription("Use 0.0.0.0 in a container"),
      Flag.withFallbackConfig(Config.String("HOST").pipe(Config.withDefault("127.0.0.1"))),
    ),
  },
  Effect.fn("cli.serve")(function* ({ port, host }) {
    const options = yield* loadOptions(port);
    const local = isLocal(options.baseUrl);
    const trustProxy = yield* Config.Boolean("ACCESS_LAYER_TRUST_PROXY").pipe(
      Config.withDefault(false),
    );
    const server = HttpRouter.serve(httpLayer(options.ui), {
      disableLogger: true,
      disableListenLog: true,
      middleware: guard({ local, trustProxy }),
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(createServer, { port, host, gracefulShutdownTimeout: "10 seconds" }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* migrateAll;
      const maintenance = yield* Maintenance;
      yield* maintenance.run.pipe(
        Effect.catch((error) => Effect.logError("Maintenance failed", error)),
        Effect.repeat(Schedule.spaced(Duration.minutes(5))),
        Effect.forkScoped,
      );
      yield* Layer.build(server);
      yield* Console.log(`access-layer is ready: ${options.baseUrl}`);
      const { needsSetup } = yield* Auth;
      if (yield* needsSetup) yield* Console.log(`Set it up: ${yield* setupLink(options)}`);
      yield* Effect.never;
    }).pipe(Effect.provide(servicesLayer(options)), Effect.scoped, Effect.mapError(fail));
  }),
).pipe(
  Command.withDescription(
    "Run the server. It uses DATABASE_URL, or a database in ~/.access-layer without one.",
  ),
);

const setupLink = ({ baseUrl, secret }: { readonly baseUrl: string; readonly secret: string }) =>
  isLocal(baseUrl)
    ? Effect.succeed(`${baseUrl}/setup`)
    : Effect.map(
        Effect.promise(() => setupTokenFor(secret)),
        (token) => `${baseUrl}/setup?token=${token}`,
      );

export const migrate = Command.make(
  "migrate",
  {},
  Effect.fn("cli.migrate")(function* () {
    yield* withServices(migrateAll);
    yield* Console.log("The tables are up to date");
  }),
).pipe(Command.withDescription("Create or update the tables"));

export const setupLinkCommand = Command.make(
  "setup-link",
  {},
  Effect.fn("cli.setup_link")(function* () {
    const env = process.env;
    const baseUrl = env["ACCESS_LAYER_URL"];
    const secret = env["ACCESS_LAYER_SECRET"];
    if (!baseUrl || !secret) {
      return yield* new CliFailure({ message: "Set ACCESS_LAYER_URL and ACCESS_LAYER_SECRET" });
    }
    yield* Console.log(yield* setupLink({ baseUrl: new URL(baseUrl).origin, secret }));
  }),
).pipe(Command.withDescription("Print the link that creates the first owner"));

export const generateKey = Command.make(
  "generate-key",
  {},
  Effect.fn("cli.generate_key")(function* () {
    yield* Console.log(randomToken());
  }),
).pipe(Command.withDescription("Print a new value for ACCESS_LAYER_SECRET"));

export const rotateKey = Command.make(
  "rotate-key",
  {},
  Effect.fn("cli.rotate_key")(function* () {
    const changed = yield* withServices(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const count = yield* reencryptValues();
        // Encrypted with the earlier secret and created again on demand.
        yield* sql`delete from jwks`;
        yield* sql`delete from al_oauth_flow`;
        yield* sql`delete from al_execution`;
        return count;
      }),
    );
    yield* Console.log(
      `Encrypted ${changed} values with the new key. Remove ACCESS_LAYER_PREVIOUS_SECRETS now.`,
    );
  }),
).pipe(
  Command.withDescription(
    "Encrypt everything with the new ACCESS_LAYER_SECRET. Put the earlier value in ACCESS_LAYER_PREVIOUS_SECRETS first.",
  ),
);

export const resetPassword = Command.make(
  "reset-password",
  { email: Argument.String("email") },
  Effect.fn("cli.reset_password")(function* ({ email }) {
    const link = yield* withServices(Effect.flatMap(Auth, (auth) => auth.resetLink({ email })));
    yield* Console.log(`Valid for one hour:\n${link}`);
  }),
).pipe(Command.withDescription("Print a link that sets a new password for a user"));
