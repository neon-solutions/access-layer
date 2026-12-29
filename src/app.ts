import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import type { BetterAuthOptions } from "better-auth";

import type {
  AuditSink,
  CodeRuntime,
  ConfirmDecision,
  EmailSender,
  SecretStore,
  Ui,
} from "./adapters/contracts.ts";
import type { Storage } from "./adapters/storage.ts";
import { AccessLayerApi } from "./api/api.ts";
import { MAX_CAPABILITY } from "./api/schema.ts";
import { Auth } from "./auth/service.ts";
import { Features, Settings } from "./config.ts";
import { authSecret, Keyring, setupTokenFor } from "./core/keyring.ts";
import { Connections } from "./downstream/connections.ts";
import { DownstreamHttp } from "./downstream/http.ts";
import { ServerOAuth } from "./downstream/oauth.ts";
import { accessHandlers } from "./http/access.ts";
import { accountHandlers, teamHandlers } from "./http/account.ts";
import { agentHandlers } from "./http/agent.ts";
import { agentsHandlers } from "./http/agents.ts";
import { auditHandlers } from "./http/audit.ts";
import { middlewareLayer } from "./http/middleware.ts";
import { bodyLimit, routesLayer } from "./http/routes.ts";
import { serversHandlers } from "./http/servers.ts";
import { setupHandlers } from "./http/setup.ts";
import { vaultHandlers } from "./http/vault.ts";
import { mcpLayer } from "./mcp/server.ts";
import { Agents } from "./services/agents.ts";
import { Approvals } from "./services/approvals.ts";
import { Audit } from "./services/audit.ts";
import { Confirmations } from "./services/confirmations.ts";
import { Executions } from "./services/executions.ts";
import { Gateway } from "./services/gateway.ts";
import { Grants } from "./services/grants.ts";
import { Maintenance } from "./services/maintenance.ts";
import { Secrets } from "./services/secrets.ts";
import { SecretValues } from "./services/secret-values.ts";
import { Servers } from "./services/servers.ts";
import { Team } from "./services/team.ts";

export interface ResolvedOptions {
  readonly baseUrl: string;
  readonly storage: Storage;
  readonly secret: string;
  readonly previousSecrets: ReadonlyArray<string>;
  readonly secretStore: SecretStore | undefined;
  readonly codeRuntime: CodeRuntime;
  readonly email: EmailSender | undefined;
  readonly confirmDecision: ConfirmDecision | undefined;
  readonly auditSinks: ReadonlyArray<AuditSink>;
  readonly ui: Ui | undefined;
  readonly signups: "invited" | "open";
  readonly socialProviders: BetterAuthOptions["socialProviders"];
  readonly allowPrivateNetwork: boolean;
  readonly logArguments: boolean;
  /** Whether other machines may reach the server before its setup. */
  readonly exposed: boolean;
}

/** Whether only this machine reaches the server. */
export const isLocal = (baseUrl: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname);

/** Everything below the HTTP layer. */
export const servicesLayer = (options: ResolvedOptions) => {
  const foundation = Layer.mergeAll(
    options.storage.layer,
    Keyring.layer({ secret: options.secret, previousSecrets: options.previousSecrets }),
    DownstreamHttp.layer({ allowPrivateNetwork: options.allowPrivateNetwork }),
    // oxlint-disable-next-line anti-slop-effect/require-service-make-layer -- Settings are the options with their defaults.
    Layer.effect(
      Settings,
      Effect.map(
        Effect.promise(() => setupTokenFor(options.secret)),
        (setupToken) => ({
          baseUrl: options.baseUrl,
          signups: options.signups,
          setupToken: options.exposed ? setupToken : undefined,
          logArguments: options.logArguments,
        }),
      ),
    ),
    Layer.succeed(Features, {
      emailDelivery: options.email !== undefined,
      passkeys: options.confirmDecision === undefined,
      socialProviders: Object.keys(options.socialProviders ?? {}),
    }),
  );
  const values = options.secretStore
    ? SecretValues.layerAdapter(options.secretStore)
    : SecretValues.layerDatabase;
  const auth = Layer.unwrap(
    Effect.map(
      Effect.promise(() => authSecret(options.secret)),
      (secret) =>
        Auth.layer({ secret, email: options.email, socialProviders: options.socialProviders }),
    ),
  );
  return Layer.mergeAll(auth, Executions.layer(options.codeRuntime), Maintenance.layer).pipe(
    Layer.provideMerge(Gateway.layer),
    Layer.provideMerge(Servers.layer),
    Layer.provideMerge(Connections.layer),
    Layer.provideMerge(ServerOAuth.layer),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(Layer.mergeAll(Agents.layer, Grants.layer, Approvals.layer, Team.layer)),
    Layer.provideMerge(Confirmations.layer({ confirmDecision: options.confirmDecision })),
    Layer.provideMerge(Layer.mergeAll(values, Audit.layer({ sinks: options.auditSinks }))),
    Layer.provideMerge(foundation),
  );
};

const apiLayer = HttpApiBuilder.layer(AccessLayerApi, { openapiPath: "/api/v1/openapi.json" }).pipe(
  Layer.provide([
    setupHandlers,
    accountHandlers,
    vaultHandlers,
    serversHandlers,
    agentsHandlers,
    accessHandlers,
    teamHandlers,
    auditHandlers,
    agentHandlers,
  ]),
  Layer.provide(middlewareLayer),
);

/** The router allows 100 characters for a part of a path, and names of secrets and tools can be longer. */
export const routerConfig = { maxParamLength: MAX_CAPABILITY };

export const httpLayer = (ui: Ui | undefined) =>
  Layer.mergeAll(apiLayer, mcpLayer, routesLayer(ui), bodyLimit).pipe(
    Layer.provide(HttpServer.layerServices),
  );
