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
  Redacted,
  Schedule,
  Schema,
} from "effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";

import { pglite } from "../adapters/pglite.ts";
import { postgres } from "../adapters/postgres.ts";
import type { Storage } from "../adapters/storage.ts";
import { httpLayer, isLocal, type ResolvedOptions, routerConfig, servicesLayer } from "../app.ts";
import { Auth } from "../auth/service.ts";
import { randomToken, setupTokenFor } from "../core/keyring.ts";
import { optionsFromEnv } from "../env.ts";
import { migrateAll, resolveOptions } from "../index.ts";
import { Audit, operatorActor } from "../services/audit.ts";
import { AuditDelivery } from "../services/audit-delivery.ts";
import { Confirmations } from "../services/confirmations.ts";
import { Maintenance } from "../services/maintenance.ts";
import { reencryptValues } from "../services/secret-values.ts";
import { ui, uiFiles } from "../ui.ts";
import {
  dataDirectory,
  localSecret,
  lockDirectory,
  requireNoLocalSecret,
  withNewLocalSecret,
} from "./data-folder.ts";
import { CliFailure } from "./failure.ts";
import { portConfig } from "./server-commands.ts";

const fail = (cause: unknown) =>
  cause instanceof CliFailure
    ? cause
    : new CliFailure({ message: cause instanceof Error ? cause.message : String(cause) });

const variable = Schema.optionalKey(Schema.String);
const OperatorEnvironment = Schema.Struct({
  DATABASE_URL: variable,
  ACCESS_LAYER_URL: variable,
  ACCESS_LAYER_SECRET: variable,
  ACCESS_LAYER_PREVIOUS_SECRETS: variable,
  ACCESS_LAYER_SIGNUPS: variable,
  ACCESS_LAYER_ALLOW_PRIVATE_NETWORK: variable,
  ACCESS_LAYER_REDACT_ARGUMENTS: variable,
  ACCESS_LAYER_AUDIT_OTLP_URL: variable,
  ACCESS_LAYER_AUDIT_OTLP_HEADERS: variable,
  ACCESS_LAYER_EMAIL_FROM: variable,
  RESEND_API_KEY: variable,
  GITHUB_CLIENT_ID: variable,
  GITHUB_CLIENT_SECRET: variable,
  GOOGLE_CLIENT_ID: variable,
  GOOGLE_CLIENT_SECRET: variable,
});
const operatorEnvironment = Config.schema(Schema.Redacted(OperatorEnvironment)).pipe(
  Config.withDefault(Redacted.make(OperatorEnvironment.make({}))),
);

/** The options that every operator command shares, and the folder of a local database. */
const loadOptions = Effect.fn("cli.load_options")(function* (port: number) {
  const env = Redacted.value(yield* operatorEnvironment);
  const databaseUrl = env["DATABASE_URL"];
  const baseUrl = env["ACCESS_LAYER_URL"] || `http://localhost:${port}`;
  const read = (keys: Record<string, string>, storage: Storage) =>
    Effect.try({
      try: () =>
        resolveOptions({
          ...optionsFromEnv({ ...env, ...keys }),
          baseUrl,
          storage,
          ui,
        }),
      catch: fail,
    });
  if (databaseUrl) {
    return {
      options: yield* read({}, postgres({ url: databaseUrl })),
      lock: Effect.void,
      isRotating: false,
    };
  }
  const path = yield* Path.Path;
  const directory = yield* dataDirectory;
  const keys: Record<string, string> = {};
  if (!env["ACCESS_LAYER_SECRET"]) {
    const { secret, previous } = yield* localSecret(directory);
    keys["ACCESS_LAYER_SECRET"] = secret;
    if (previous !== undefined) keys["ACCESS_LAYER_PREVIOUS_SECRETS"] = previous;
  }
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  return {
    options: yield* read(keys, pglite({ dataDir: path.join(directory, "db") })),
    lock: lockDirectory(directory),
    /** A rotation of the local key ended in between. */
    isRotating: "ACCESS_LAYER_PREVIOUS_SECRETS" in keys,
  };
}, Effect.mapError(fail));

/** Runs an operator command against the configured database. */
const withServices = Effect.fn("cli.with_services")(function* <A, E>(
  use: Effect.Effect<A, E, Layer.Success<ReturnType<typeof servicesLayer>>>,
) {
  const { options, lock } = yield* loadOptions(yield* portConfig);
  return yield* Effect.andThen(lock, use.pipe(Effect.provide(servicesLayer(options)))).pipe(
    Effect.scoped,
  );
}, Effect.mapError(fail));

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** What a proxy in front does on other hosts: the client address, and only our own host name. */
const guard =
  (options: { readonly local: boolean; readonly trustProxy: boolean }) =>
  <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // A website whose name points to 127.0.0.1 must not reach a local server.
      const host = `http://${request.headers["host"] ?? ""}`;
      if (options.local && !(URL.canParse(host) && LOOPBACK.has(new URL(host).hostname))) {
        return HttpServerResponse.text(
          "Unknown host name. Set ACCESS_LAYER_URL to the address that you opened, and start the server again.",
          { status: 421 },
        );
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

export const serve = Effect.fn("cli.serve")(function* ({
  port,
  host,
}: {
  readonly port: number;
  readonly host: string;
}) {
  const { options: loaded, lock, isRotating } = yield* loadOptions(port);
  // Other machines can reach the setup page when the server listens for them.
  const options = { ...loaded, exposed: loaded.exposed || !LOOPBACK.has(host) };
  const local = isLocal(options.baseUrl);
  const trustProxy = yield* Config.Boolean("ACCESS_LAYER_TRUST_PROXY").pipe(
    Config.withDefault(false),
  );
  const server = HttpRouter.serve(httpLayer(options.ui), {
    routerConfig,
    disableLogger: true,
    disableListenLog: true,
    middleware: guard({ local, trustProxy }),
  }).pipe(
    Layer.provide(
      NodeHttpServer.layer(createServer, { port, host, gracefulShutdownTimeout: "10 seconds" }),
    ),
  );
  const start = Effect.gen(function* () {
    yield* migrateAll;
    // The maintenance skips a server that restarts within a minute.
    yield* Effect.flatMap(AuditDelivery, ({ wake }) => wake);
    const maintenance = yield* Maintenance;
    yield* maintenance.run.pipe(
      Effect.catchCause((cause) => Effect.logError("Maintenance failed", cause)),
      Effect.repeat(Schedule.spaced(Duration.minutes(5))),
      Effect.forkScoped,
    );
    yield* Layer.build(server).pipe(
      Effect.catchTag("ServeError", ({ cause }) => Effect.fail(listenFailure(cause, port))),
    );
    yield* Console.log(`access-layer is ready: ${options.baseUrl}`);
    if (isRotating) {
      yield* Console.error(
        "A key rotation has not finished, and nobody can sign in. Stop the server and run access-layer rotate-key again.",
      );
    }
    const { needsSetup } = yield* Auth;
    if (yield* needsSetup) yield* Console.log(`Set it up: ${yield* setupLink(options)}`);
    return yield* Effect.never;
    // The server finishes its requests before the database closes.
  }).pipe(Effect.scoped, Effect.provide(servicesLayer(options)));
  return yield* Effect.andThen(lock, start).pipe(Effect.scoped, Effect.mapError(fail));
});

const listenFailure = (cause: unknown, port: number) =>
  cause instanceof Error && "code" in cause && cause.code === "EADDRINUSE"
    ? new CliFailure({ message: `Port ${port} is in use. Choose another one with --port.` })
    : fail(cause);

const setupLink = ({ baseUrl, secret, exposed }: ResolvedOptions) =>
  exposed
    ? Effect.map(
        Effect.promise(() => setupTokenFor(secret)),
        (token) => `${baseUrl}/setup?token=${token}`,
      )
    : Effect.succeed(`${baseUrl}/setup`);

export const migrate = Effect.fn("cli.migrate")(function* () {
  yield* withServices(migrateAll);
  yield* Console.log("The tables are up to date");
});

export const printSetupLink = Effect.fn("cli.setup_link")(function* () {
  const { options } = yield* loadOptions(yield* portConfig);
  const needsSetup = yield* withServices(Effect.flatMap(Auth, (auth) => auth.needsSetup));
  yield* Console.log(
    needsSetup
      ? // The server can listen on another address than this command knows.
        yield* setupLink({ ...options, exposed: true })
      : `The first owner exists. Sign in on ${options.baseUrl}`,
  );
});

export const generateKey = Effect.fn("cli.generate_key")(function* () {
  yield* Console.log(randomToken());
});

export const rotateKey = Effect.fn("cli.rotate_key")(function* () {
  const env = Redacted.value(yield* operatorEnvironment);
  const rotate = withServices(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const audit = yield* Audit;
      const count = yield* reencryptValues();
      // Encrypted with the earlier secret and created again on demand.
      yield* sql`delete from jwks`;
      yield* sql`delete from al_oauth_flow`;
      yield* sql`delete from al_execution`;
      const organizations = yield* sql<{ id: string }>`select id from organization`;
      yield* Effect.forEach(
        organizations,
        ({ id }) =>
          audit.record({
            organizationId: id,
            actor: operatorActor,
            action: "key.rotate",
            target: "ACCESS_LAYER_SECRET",
          }),
        { discard: true },
      );
      return count;
    }),
  );
  if (env["DATABASE_URL"] || env["ACCESS_LAYER_SECRET"]) {
    if (!env["DATABASE_URL"]) yield* requireNoLocalSecret(yield* dataDirectory);
    const { ACCESS_LAYER_PREVIOUS_SECRETS: previous } = env;
    if (!previous) {
      return yield* new CliFailure({
        message:
          "Set the new key as ACCESS_LAYER_SECRET and the current one as ACCESS_LAYER_PREVIOUS_SECRETS first.",
      });
    }
    const changed = yield* rotate;
    return yield* Console.log(
      `Encrypted ${changed} values with the new key. Remove ACCESS_LAYER_PREVIOUS_SECRETS now, and keep ACCESS_LAYER_SECRET for every start.`,
    );
  }
  const changed = yield* withNewLocalSecret(yield* dataDirectory, rotate);
  return yield* Console.log(`Encrypted ${changed} values with the new key`);
}, Effect.mapError(fail));

export const resetPassword = Effect.fn("cli.reset_password")(function* ({
  email,
}: {
  readonly email: string;
}) {
  const link = yield* withServices(Effect.flatMap(Auth, (auth) => auth.resetLink({ email })));
  yield* Console.log(`Valid for one hour:\n${link}`);
});

export const removePasskeys = Effect.fn("cli.remove_passkeys")(function* ({
  email,
}: {
  readonly email: string;
}) {
  const count = yield* withServices(
    Effect.flatMap(Confirmations, (confirmations) => confirmations.removeAll({ email })),
  );
  yield* Console.log(
    `Removed ${count} ${count === 1 ? "passkey" : "passkeys"} of ${email}. They can add a new one after their next sign-in.`,
  );
});

export const exportUi = Effect.fn("cli.export_ui")(function* ({
  directory,
}: {
  readonly directory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = uiFiles();
  if (files.size === 0) {
    return yield* new CliFailure({ message: "This build has no web app. Run: pnpm run build" });
  }
  yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* ([name, content]) {
      const file = path.join(directory, name);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFile(file, content);
    }),
    { concurrency: 8, discard: true },
  );
  return yield* Console.log(`Wrote ${files.size} files to ${directory}`);
}, Effect.mapError(fail));
