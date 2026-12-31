import { Effect, Layer, ManagedRuntime, Schedule } from "effect";
import { HttpRouter } from "effect/http";
import { SqlClient } from "effect/sql";
import type { BetterAuthOptions } from "better-auth";

import type {
  AuditSink,
  CodeRuntime,
  ConfirmDecision,
  EmailSender,
  SecretStore,
  Ui,
} from "./adapters/contracts.ts";
import { quickJsRuntime } from "./adapters/quickjs.ts";
import type { Storage } from "./adapters/storage.ts";
import { httpLayer, isLocal, type ResolvedOptions, routerConfig, servicesLayer } from "./app.ts";
import { Auth } from "./auth/service.ts";
import { runMigrations } from "./db/migrations.ts";
import { Maintenance, type MaintenanceReport } from "./services/maintenance.ts";

export type {
  AuditEvent,
  AuditRejection,
  AuditSink,
  CodeResult,
  CodeRun,
  CodeRuntime,
  CodeTool,
  ConfirmDecision,
  DecisionToConfirm,
  Email,
  EmailSender,
  SecretStore,
  SecretStoreKey,
  ToolOutcome,
  Ui,
} from "./adapters/contracts.ts";
export type { Storage } from "./adapters/storage.ts";
export type { MaintenanceReport } from "./services/maintenance.ts";
export { quickJsRuntime } from "./adapters/quickjs.ts";
export { otlp, type OtlpOptions } from "./adapters/otlp.ts";
export { resend } from "./adapters/resend.ts";
export { optionsFromEnv } from "./env.ts";

export interface AuditOptions {
  readonly sinks: ReadonlyArray<AuditSink>;
}

export interface AccessLayerOptions {
  /** The public address, such as `https://access.example.com`. */
  readonly baseUrl: string;
  /** `postgres({ url })` or `pglite({ dataDir })`. */
  readonly storage: Storage;
  /**
   * At least 32 random characters. They encrypt the secrets and sign the sessions. Without this
   * value, nobody can read the stored secrets again.
   */
  readonly secret: string;
  /** Earlier values of `secret`, until `access-layer rotate-key` ran. */
  readonly previousSecrets?: ReadonlyArray<string> | undefined;
  /** The web app from `access-layer/ui`. Leave it out when another host serves it. */
  readonly ui?: Ui | undefined;
  /** Where secret values live. Default: encrypted in the database. */
  readonly secretStore?: SecretStore | undefined;
  /** What runs the code of agents. Default: QuickJS in WebAssembly. */
  readonly codeRuntime?: CodeRuntime | undefined;
  /** Sends invitations and password resets. Without it, administrators share the links. */
  readonly email?: EmailSender | undefined;
  /**
   * Asks the person before access is given or a secret is shown, on a device that no agent
   * controls. Default: with their passkey, for people who added one.
   */
  readonly confirmDecision?: ConfirmDecision | undefined;
  /** The audit log is in the database. Each sink also gets a copy, for example `otlp({ url })`. */
  readonly audit?: AuditOptions | undefined;
  /** `invited` is the default. With `open`, anybody can create an account and an organization. */
  readonly signups?: "invited" | "open" | undefined;
  /** Sign-in with GitHub, Google and others, in the format of Better Auth. */
  readonly socialProviders?: BetterAuthOptions["socialProviders"];
  /** Allows MCP servers on private addresses and over http. Default false. */
  readonly allowPrivateNetwork?: boolean | undefined;
  /** Whether the audit log keeps the arguments of tool calls. Default true. */
  readonly logArguments?: boolean | undefined;
}

export interface AccessLayer {
  /** Answers the web app, the REST API, the MCP endpoint and sign-in. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Creates or updates the tables. Run it before the first request of a new version. */
  readonly migrate: () => Promise<void>;
  /**
   * Refreshes sign-ins, checks servers, deletes expired data and sends audit entries that a sink
   * does not have yet. Run it every few minutes.
   */
  readonly maintain: () => Promise<MaintenanceReport>;
  readonly close: () => Promise<void>;
}

/** Checks the options that a typo in the environment would break. */
export const resolveOptions = (options: AccessLayerOptions): ResolvedOptions => {
  if (!URL.canParse(options.baseUrl) || !/^https?:/u.test(options.baseUrl)) {
    throw new Error(`baseUrl has to be an http(s) address, and it is "${options.baseUrl}"`);
  }
  const url = new URL(options.baseUrl);
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("baseUrl must not have a path. access-layer needs an origin of its own.");
  }
  for (const secret of [options.secret, ...(options.previousSecrets ?? [])]) {
    if (secret.length < 32) {
      throw new Error(
        "secret needs at least 32 characters. `access-layer generate-key` makes one.",
      );
    }
  }
  const sinks = options.audit?.sinks ?? [];
  // The database cannot tell some other names apart, such as `1` and `"1"` from JavaScript.
  const names = new Set(
    sinks
      .map(({ name }) => name)
      .filter((name) => typeof name === "string" && /^[\w.-]{1,100}$/u.test(name)),
  );
  if (names.size < sinks.length) {
    throw new Error(
      "Every audit sink needs a name of its own, with letters, digits, `.`, `_` and `-`",
    );
  }
  return {
    baseUrl: url.origin,
    storage: options.storage,
    secret: options.secret,
    previousSecrets: options.previousSecrets ?? [],
    secretStore: options.secretStore,
    codeRuntime: options.codeRuntime ?? quickJsRuntime(),
    email: options.email,
    confirmDecision: options.confirmDecision,
    audit: { sinks },
    ui: options.ui,
    signups: options.signups ?? "invited",
    socialProviders: options.socialProviders,
    allowPrivateNetwork: options.allowPrivateNetwork ?? false,
    logArguments: options.logArguments ?? true,
    exposed: !isLocal(url.origin),
  };
};

export const migrateAll = Effect.gen(function* () {
  yield* runMigrations;
  const auth = yield* Auth;
  const sql = yield* SqlClient.SqlClient;
  // Better Auth creates its tables without a lock, and two instances can start at once.
  yield* sql`insert into al_claim (id, claimed_at) values ('migrate', now())
    on conflict (id) do update set claimed_at = excluded.claimed_at
      where al_claim.claimed_at < now() - interval '1 minute' returning id`.pipe(
    Effect.repeat({ until: (rows) => rows.length > 0, schedule: Schedule.spaced("500 millis") }),
    Effect.andThen(
      auth.migrate.pipe(
        Effect.ensuring(sql`delete from al_claim where id = 'migrate'`.pipe(Effect.ignore)),
      ),
    ),
  );
});

export const createAccessLayer = (options: AccessLayerOptions): AccessLayer => {
  const resolved = resolveOptions(options);
  const memoMap = Layer.makeMemoMapUnsafe();
  const services = servicesLayer(resolved);
  const runtime = ManagedRuntime.make(services, { memoMap });
  const web = HttpRouter.toWebHandler(httpLayer(resolved.ui).pipe(Layer.provide(services)), {
    memoMap,
    disableLogger: true,
    routerConfig,
  });
  return {
    fetch: (request) => web.handler(request),
    migrate: () => runtime.runPromise(migrateAll),
    maintain: () => runtime.runPromise(Effect.flatMap(Maintenance, ({ run }) => run)),
    close: async () => {
      await web.dispose();
      await runtime.dispose();
    },
  };
};
