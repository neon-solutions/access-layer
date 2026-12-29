import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { InvalidRequest, NotFound, type Unavailable, UpstreamError } from "../api/errors.ts";
import { Settings } from "../config.ts";
import { hash, Keyring, randomToken } from "../core/keyring.ts";
import { redactor } from "../core/references.ts";
import { orUnavailable } from "../db/helpers.ts";
import { Secrets } from "../services/secrets.ts";
import { SecretValues, serverTokensKey } from "../services/secret-values.ts";
import { DownstreamHttp } from "./http.ts";
import { discoverOAuth } from "./oauth-discovery.ts";
import type { ServerRow } from "./server-row.ts";

const FLOW_MINUTES = 15;
/** A refresh starts this long before the token expires. */
const REFRESH_MARGIN_MS = 60_000;
const REFRESH_LOCK_MS = 30_000;
const REFRESH_POLL_MS = 500;

export const CLIENT_METADATA_PATH = "/oauth/client-metadata.json";
export const CALLBACK_PATH = "/api/oauth/callback";

/** Describes access-layer to authorization servers. */
export const clientMetadata = (baseUrl: string) => ({
  client_name: "access-layer",
  client_uri: baseUrl,
  redirect_uris: [`${baseUrl}${CALLBACK_PATH}`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
});

const ClientAuth = Schema.Literals(["none", "client_secret_basic", "client_secret_post"]);
type ClientAuth = typeof ClientAuth.Type;

const Flow = Schema.Struct({
  serverUrl: Schema.String,
  verifier: Schema.String,
  tokenEndpoint: Schema.String,
  issuer: Schema.String,
  requireIssuer: Schema.Boolean,
  clientId: Schema.String,
  clientAuth: ClientAuth,
  clientSecret: Schema.optionalKey(Schema.String),
  resource: Schema.String,
  scope: Schema.optionalKey(Schema.String),
});

const Registration = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.optionalKey(Schema.String),
  token_endpoint_auth_method: Schema.optionalKey(Schema.String),
});

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Union([Schema.Number, Schema.NumberFromString])),
  scope: Schema.optionalKey(Schema.String),
});

const TokenError = Schema.Struct({
  error: Schema.String,
  error_description: Schema.optionalKey(Schema.String),
});

/** The errors that RFC 6749 defines for a token request. */
const TOKEN_ERRORS = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
]);

const Tokens = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.optionalKey(Schema.String),
  clientSecret: Schema.optionalKey(Schema.String),
});
type Tokens = typeof Tokens.Type;

interface OAuthRow {
  readonly server_id: string;
  readonly org_id: string;
  readonly token_endpoint: string;
  readonly client_id: string;
  readonly client_auth: ClientAuth;
  readonly resource: string;
  readonly expires_at: Date | null;
  readonly refreshable: boolean;
}

/** Nobody has signed in, or the server no longer accepts the sign-in. */
export class SignInRequired extends Schema.TaggedError<SignInRequired>()("SignInRequired", {
  message: Schema.String,
}) {}

const decodeJson = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text);

const clientAuthFor = (
  secret: string | undefined,
  supported: ReadonlyArray<string> | undefined,
): ClientAuth => {
  if (secret === undefined) return "none";
  return supported &&
    !supported.includes("client_secret_basic") &&
    supported.includes("client_secret_post")
    ? "client_secret_post"
    : "client_secret_basic";
};

/** Signs in to downstream servers and keeps their tokens fresh. */
export class ServerOAuth extends Context.Service<
  ServerOAuth,
  {
    /** Starts a sign-in and returns the address that the user opens. */
    readonly start: (input: {
      readonly server: ServerRow;
      readonly userId: string;
    }) => Effect.Effect<string, InvalidRequest | UpstreamError | Unavailable>;
    /** Handles the redirect back and returns the ID of the server. */
    readonly finish: (input: {
      readonly userId: string;
      readonly state: string;
      readonly code: string;
      readonly issuer: string | undefined;
    }) => Effect.Effect<
      { readonly serverId: string; readonly organizationId: string },
      InvalidRequest | NotFound | UpstreamError | Unavailable
    >;
    /** A valid access token, refreshed first when it is about to expire. */
    readonly accessToken: (input: {
      readonly server: Pick<ServerRow, "id" | "org_id" | "name">;
      /** A token that the server just refused. */
      readonly refused?: string | undefined;
    }) => Effect.Effect<string, SignInRequired | UpstreamError | Unavailable>;
    readonly disconnect: (
      server: Pick<ServerRow, "id" | "org_id">,
    ) => Effect.Effect<void, Unavailable>;
  }
>()("access-layer/ServerOAuth") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const http = yield* DownstreamHttp;
    const keyring = yield* Keyring;
    const secrets = yield* Secrets;
    const values = yield* SecretValues;
    const settings = yield* Settings;
    const redirectUri = `${settings.baseUrl}${CALLBACK_PATH}`;

    const tokenRequest = Effect.fn("oauth.token_request")(function* (input: {
      readonly endpoint: string;
      readonly clientId: string;
      readonly clientAuth: ClientAuth;
      readonly clientSecret: string | undefined;
      readonly params: Readonly<Record<string, string>>;
    }) {
      const body = new URLSearchParams(input.params);
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      };
      if (input.clientAuth === "client_secret_basic") {
        const pair = [input.clientId, input.clientSecret ?? ""].map(encodeURIComponent).join(":");
        headers["authorization"] = `Basic ${Buffer.from(pair).toString("base64")}`;
      } else {
        body.set("client_id", input.clientId);
        if (input.clientAuth === "client_secret_post") {
          body.set("client_secret", input.clientSecret ?? "");
        }
      }
      const host = new URL(input.endpoint).host;
      const response = yield* http
        .send(input.endpoint, { method: "POST", headers, body: body.toString() })
        .pipe(Effect.mapError((error) => new UpstreamError({ message: error.message })));
      if (response.status !== 200) {
        const error = Option.getOrUndefined(
          yield* decodeJson(TokenError, response.body).pipe(Effect.option),
        );
        const code =
          error && TOKEN_ERRORS.has(error.error) ? error.error : `status ${response.status}`;
        // A refresh happens during a call, so its error gets into the log and to every agent. The
        // service can repeat a secret there that nobody here knows about, and only a code is safe.
        const reason =
          error && input.params["grant_type"] !== "refresh_token"
            ? redactor([
                ...["code", "code_verifier"].flatMap((name) => input.params[name] ?? []),
                ...(input.clientSecret === undefined ? [] : [input.clientSecret]),
              ])(error.error_description ?? error.error)
            : code;
        if (error?.error === "invalid_grant") {
          return yield* new SignInRequired({ message: `${host} ended the sign-in: ${reason}` });
        }
        return yield* new UpstreamError({ message: `${host} gave no token: ${reason}` });
      }
      return yield* decodeJson(TokenResponse, response.body).pipe(
        Effect.mapError(
          () => new UpstreamError({ message: `${host} answered without an access token` }),
        ),
      );
    });

    const expiry = (now: number, seconds: number | undefined) =>
      seconds === undefined ? null : new Date(now + seconds * 1000);

    const register = Effect.fn("oauth.register")(function* (endpoint: string) {
      const host = new URL(endpoint).host;
      const response = yield* http
        .send(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(clientMetadata(settings.baseUrl)),
        })
        .pipe(Effect.mapError((error) => new UpstreamError({ message: error.message })));
      if (response.status !== 200 && response.status !== 201) {
        const reason = yield* decodeJson(TokenError, response.body).pipe(
          Effect.map(({ error, error_description }) => `: ${error_description ?? error}`),
          Effect.orElseSucceed(() => ""),
        );
        return yield* new UpstreamError({
          message: `${host} refused to register access-layer (status ${response.status}${reason}). Create an OAuth client there and enter its ID.`,
        });
      }
      return yield* decodeJson(Registration, response.body).pipe(
        Effect.mapError(
          () => new UpstreamError({ message: `${host} answered without a client ID` }),
        ),
      );
    });

    const load = Effect.fn("oauth.load")(function* (server: { id: string; org_id: string }) {
      const [row] = yield* sql<OAuthRow>`select * from al_server_oauth
        where server_id = ${server.id}`.pipe(orUnavailable("Reading the sign-in"));
      const stored = yield* values.get({
        organizationId: server.org_id,
        key: serverTokensKey(server.id),
      });
      if (!row || stored === undefined) {
        return yield* new SignInRequired({ message: "Nobody has signed in to this server yet" });
      }
      const tokens = yield* decodeJson(Tokens, stored).pipe(
        orUnavailable("Reading the stored tokens"),
      );
      return { row, tokens };
    });

    const save = (server: { id: string; org_id: string }, tokens: Tokens) =>
      values.put({
        organizationId: server.org_id,
        key: serverTokensKey(server.id),
        value: JSON.stringify(tokens),
      });

    const refresh = Effect.fn("oauth.refresh")(function* (
      server: { id: string; org_id: string },
      stale: string,
    ) {
      const unlock = sql`update al_server_oauth set refresh_lock_until = null
        where server_id = ${server.id}`.pipe(Effect.ignore);
      // Refresh tokens often work once, so only one instance may use one at a time.
      const attempt = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const locked = yield* sql`update al_server_oauth
          set refresh_lock_until = ${new Date(now + REFRESH_LOCK_MS)}
          where server_id = ${server.id}
            and (refresh_lock_until is null or refresh_lock_until < ${new Date(now)})
          returning server_id`.pipe(orUnavailable("Locking the sign-in"));
        const exchange = Effect.gen(function* () {
          const { row, tokens } = yield* load(server);
          if (tokens.accessToken !== stale) return tokens.accessToken;
          if (locked.length === 0) return undefined;
          if (tokens.refreshToken === undefined) {
            return yield* new SignInRequired({
              message: "The sign-in expired, and the server gave no refresh token",
            });
          }
          const response = yield* tokenRequest({
            endpoint: row.token_endpoint,
            clientId: row.client_id,
            clientAuth: row.client_auth,
            clientSecret: tokens.clientSecret,
            params: {
              grant_type: "refresh_token",
              refresh_token: tokens.refreshToken,
              resource: row.resource,
            },
          });
          yield* save(server, {
            ...tokens,
            accessToken: response.access_token,
            ...(response.refresh_token === undefined
              ? {}
              : { refreshToken: response.refresh_token }),
          });
          yield* sql`update al_server_oauth
            set expires_at = ${expiry(now, response.expires_in)}, updated_at = now()
            where server_id = ${server.id}`.pipe(orUnavailable("Saving the sign-in"));
          return response.access_token;
        });
        return yield* locked.length === 0 ? exchange : Effect.ensuring(exchange, unlock);
        // Finishing the exchange matters more than a caller that went away.
      }).pipe(Effect.uninterruptible);
      // A crashed instance leaves its lock behind, so waiting has to take longer than the lock.
      for (let waited = 0; waited <= REFRESH_LOCK_MS + REFRESH_POLL_MS; waited += REFRESH_POLL_MS) {
        const token = yield* attempt;
        if (token !== undefined) return token;
        yield* Effect.sleep(REFRESH_POLL_MS);
      }
      return yield* new UpstreamError({
        message: "Another refresh of this sign-in takes too long",
      });
    });

    return ServerOAuth.of({
      start: Effect.fn("oauth.start")(function* ({ server, userId }) {
        const secretPath = server.oauth.clientSecret;
        const { values: available, problems } = yield* secrets.values({
          organizationId: server.org_id,
          paths: secretPath === undefined ? [] : [secretPath],
        });
        if (problems.length > 0) return yield* new InvalidRequest({ message: problems.join(". ") });
        const configuredSecret = secretPath === undefined ? undefined : available.get(secretPath);
        const found = yield* discoverOAuth({
          serverUrl: server.url,
          send: http.send,
        });
        const methods = found.server.token_endpoint_auth_methods_supported;
        const client = yield* Effect.gen(function* () {
          if (server.oauth.clientId) {
            return { id: server.oauth.clientId, secret: configuredSecret };
          }
          if (
            found.server.client_id_metadata_document_supported &&
            settings.baseUrl.startsWith("https://")
          ) {
            return { id: `${settings.baseUrl}${CLIENT_METADATA_PATH}`, secret: undefined };
          }
          if (found.server.registration_endpoint) {
            const registered = yield* register(found.server.registration_endpoint);
            return {
              id: registered.client_id,
              secret:
                registered.token_endpoint_auth_method === "none"
                  ? undefined
                  : registered.client_secret,
            };
          }
          return yield* new InvalidRequest({
            message: `${new URL(server.url).host} does not let access-layer register itself. Create an OAuth client there with the redirect address ${redirectUri} and enter its ID.`,
          });
        });
        const state = randomToken();
        const verifier = randomToken(48);
        const scope = server.oauth.scope ?? found.scope;
        const flow: typeof Flow.Type = {
          serverUrl: server.url,
          verifier,
          tokenEndpoint: found.server.token_endpoint,
          issuer: found.server.issuer,
          requireIssuer: found.server.authorization_response_iss_parameter_supported ?? false,
          clientId: client.id,
          clientAuth: clientAuthFor(client.secret, methods),
          ...(client.secret === undefined ? {} : { clientSecret: client.secret }),
          resource: found.resource,
          ...(scope === undefined ? {} : { scope }),
        };
        const stateHash = yield* hash(state);
        const details = yield* keyring.encrypt({
          value: JSON.stringify(flow),
          context: `oauth-flow/${stateHash}`,
        });
        const now = yield* Clock.currentTimeMillis;
        yield* sql`insert into al_oauth_flow
          (state_hash, org_id, server_id, user_id, details, expires_at)
          values (${stateHash}, ${server.org_id}, ${server.id}, ${userId}, ${details},
            ${new Date(now + FLOW_MINUTES * 60_000)})`.pipe(orUnavailable("Starting the sign-in"));

        const address = new URL(found.server.authorization_endpoint);
        for (const [name, value] of Object.entries({
          response_type: "code",
          client_id: client.id,
          redirect_uri: redirectUri,
          state,
          code_challenge: yield* hash(verifier),
          code_challenge_method: "S256",
          resource: found.resource,
          ...(scope === undefined ? {} : { scope }),
        })) {
          address.searchParams.set(name, value);
        }
        return address.href;
      }),
      finish: Effect.fn("oauth.finish")(function* (input) {
        const stateHash = yield* hash(input.state);
        // Deleting the row first means that a state works once.
        const [row] = yield* sql<{
          org_id: string;
          server_id: string;
          user_id: string;
          details: string;
          expires_at: Date;
        }>`delete from al_oauth_flow where state_hash = ${stateHash} returning *`.pipe(
          orUnavailable("Finishing the sign-in"),
        );
        const now = yield* Clock.currentTimeMillis;
        if (!row || row.user_id !== input.userId || row.expires_at.getTime() < now) {
          return yield* new InvalidRequest({
            message: "This sign-in is not valid any more. Start it again from the server's page.",
          });
        }
        const flow = yield* keyring
          .decrypt({ value: row.details, context: `oauth-flow/${stateHash}` })
          .pipe(
            Effect.flatMap((text) => decodeJson(Flow, text)),
            orUnavailable("Reading the sign-in"),
          );
        if (input.issuer === undefined ? flow.requireIssuer : input.issuer !== flow.issuer) {
          return yield* new InvalidRequest({
            message: "The answer came from another authorization server than the one asked",
          });
        }
        const response = yield* tokenRequest({
          endpoint: flow.tokenEndpoint,
          clientId: flow.clientId,
          clientAuth: flow.clientAuth,
          clientSecret: flow.clientSecret,
          params: {
            grant_type: "authorization_code",
            code: input.code,
            redirect_uri: redirectUri,
            code_verifier: flow.verifier,
            resource: flow.resource,
          },
        }).pipe(
          Effect.catchTag("SignInRequired", (error) =>
            Effect.fail(new UpstreamError({ message: error.message })),
          ),
        );
        const server = { id: row.server_id, org_id: row.org_id };
        const saveSignIn = Effect.gen(function* () {
          // The lock keeps the URL as it is until the tokens for it are saved.
          const [current] = yield* sql<{
            url: string;
            auth: string;
          }>`select url, auth from al_server
          where id = ${server.id} for update`;
          if (current?.url !== flow.serverUrl || current.auth !== "oauth") return false;
          yield* save(server, {
            accessToken: response.access_token,
            ...(response.refresh_token === undefined
              ? {}
              : { refreshToken: response.refresh_token }),
            ...(flow.clientSecret === undefined ? {} : { clientSecret: flow.clientSecret }),
          });
          yield* sql`insert into al_server_oauth
          (server_id, org_id, token_endpoint, client_id, client_auth, resource, scope, expires_at,
            refreshable, connected_by)
          values (${server.id}, ${server.org_id}, ${flow.tokenEndpoint}, ${flow.clientId},
            ${flow.clientAuth}, ${flow.resource}, ${response.scope ?? flow.scope ?? null},
            ${expiry(now, response.expires_in)}, ${response.refresh_token !== undefined},
            ${input.userId})
          on conflict (server_id) do update set
            token_endpoint = excluded.token_endpoint, client_id = excluded.client_id,
            client_auth = excluded.client_auth, resource = excluded.resource,
            scope = excluded.scope, expires_at = excluded.expires_at,
            refreshable = excluded.refreshable, connected_by = excluded.connected_by,
            refresh_lock_until = null, updated_at = now()`;
          return true;
        });
        const saved = yield* saveSignIn.pipe(
          sql.withTransaction,
          orUnavailable("Saving the sign-in"),
        );
        if (!saved) {
          return yield* new InvalidRequest({
            message: "Somebody changed this server during the sign-in. Start the sign-in again.",
          });
        }
        return { serverId: server.id, organizationId: server.org_id };
      }),
      accessToken: Effect.fn("oauth.access_token")(function* ({ server, refused }) {
        const { row, tokens } = yield* load(server);
        const now = yield* Clock.currentTimeMillis;
        const current = tokens.accessToken;
        if (current === refused) return yield* refresh(server, current);
        const remaining = row.expires_at === null ? Infinity : row.expires_at.getTime() - now;
        if (remaining > REFRESH_MARGIN_MS) return current;
        const refreshed = refresh(server, current);
        // The old token works until it expires, whatever happens to the refresh.
        return yield* remaining > 0
          ? refreshed.pipe(
              Effect.tapError((error) => Effect.logWarning("Could not refresh a token", error)),
              Effect.orElseSucceed(() => current),
            )
          : refreshed;
      }),
      disconnect: Effect.fn("oauth.disconnect")(function* (server) {
        yield* values.remove({ organizationId: server.org_id, key: serverTokensKey(server.id) });
        yield* sql`delete from al_server_oauth where server_id = ${server.id}`.pipe(
          orUnavailable("Removing the sign-in"),
        );
      }),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
