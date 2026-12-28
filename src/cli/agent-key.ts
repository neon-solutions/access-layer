import { Effect, Option, Schema } from "effect";
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  importJWK,
  type JWK,
  SignJWT,
} from "jose";

/** A sign-in with a key pair (Agent Auth). The private keys stay on this machine. */
export const AgentKey = Schema.Struct({
  agentId: Schema.String,
  hostId: Schema.String,
  hostKey: Schema.Record(Schema.String, Schema.String),
  agentKey: Schema.Record(Schema.String, Schema.String),
});
export type AgentKey = typeof AgentKey.Type;

export class LoginFailed extends Schema.TaggedError<LoginFailed>()("LoginFailed", {
  message: Schema.String,
}) {}

const Registration = Schema.Struct({
  agent_id: Schema.String,
  host_id: Schema.String,
  approval: Schema.Struct({
    verification_uri_complete: Schema.String,
    user_code: Schema.String,
    expires_in: Schema.optionalKey(Schema.Number),
    interval: Schema.optionalKey(Schema.Number),
  }),
});

const Status = Schema.Struct({ status: Schema.String });

const decodeRefusal = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);

type Key = Readonly<Record<string, string>>;

const publicPart = ({ kty, crv, x, kid }: Key): JWK => ({ kty, crv, x, kid });

const newKey = async (): Promise<Key> => {
  const { privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const { kty = "", crv = "", x = "", d = "" } = await exportJWK(privateKey);
  return { kty, crv, x, d, kid: await calculateJwkThumbprint({ kty, crv, x }) };
};

const sign = async (input: {
  readonly key: Key;
  readonly type: "host+jwt" | "agent+jwt";
  readonly baseUrl: string;
  /** The ID that the server gave this machine, or the ID of its key before it has one. */
  readonly issuer: string | undefined;
  readonly subject?: string | undefined;
  readonly claims?: Record<string, unknown> | undefined;
}) => {
  const token = new SignJWT(input.claims ?? {})
    .setProtectedHeader({ alg: "EdDSA", typ: input.type })
    .setIssuer(input.issuer ?? "")
    .setAudience(`${input.baseUrl}/api/auth`)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime("60s");
  if (input.subject !== undefined) token.setSubject(input.subject);
  return token.sign(await importJWK({ ...input.key }, "EdDSA"));
};

const failed = (cause: unknown) =>
  new LoginFailed({ message: cause instanceof Error ? cause.message : String(cause) });

const request = Effect.fn("agent_key.request")(function* <
  S extends Schema.ConstraintDecoder<unknown>,
>(url: string, init: RequestInit, schema: S) {
  const response = yield* Effect.tryPromise({
    try: async () => {
      const answer = await fetch(url, init);
      return { ok: answer.ok, status: answer.status, body: await answer.text() };
    },
    catch: () => new LoginFailed({ message: `${new URL(url).origin} does not answer` }),
  });
  if (!response.ok) {
    const reason = Option.match(decodeRefusal(response.body), {
      onNone: () => "Check that access-layer runs there.",
      onSome: ({ message }) => message,
    });
    return yield* new LoginFailed({
      message: `${new URL(url).origin} answered with the status ${response.status}. ${reason}`,
    });
  }
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(response.body).pipe(
    Effect.mapError(
      () => new LoginFailed({ message: `${new URL(url).origin} is no access-layer` }),
    ),
  );
});

/** Registers this machine as a new agent and returns the link that a person has to open. */
export const registerAgent = Effect.fn("agent_key.register")(function* (input: {
  readonly baseUrl: string;
  readonly name: string;
  readonly hostName: string;
  readonly capabilities: ReadonlyArray<string>;
}) {
  const [hostKey, agentKey] = yield* Effect.tryPromise({
    try: () => Promise.all([newKey(), newKey()]),
    catch: failed,
  });
  const token = yield* Effect.tryPromise({
    try: () =>
      sign({
        key: hostKey,
        issuer: hostKey["kid"],
        type: "host+jwt",
        baseUrl: input.baseUrl,
        claims: { host_public_key: publicPart(hostKey), agent_public_key: publicPart(agentKey) },
      }),
    catch: failed,
  });
  const {
    agent_id: agentId,
    host_id: hostId,
    approval,
  } = yield* request(
    `${input.baseUrl}/api/auth/agent/register`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: input.name,
        host_name: input.hostName,
        mode: "delegated",
        capabilities: input.capabilities,
      }),
    },
    Registration,
  );
  return {
    key: { agentId, hostId, hostKey, agentKey } satisfies AgentKey,
    url: approval.verification_uri_complete,
    code: approval.user_code,
    expiresInSeconds: approval.expires_in ?? 300,
    pollSeconds: approval.interval ?? 5,
  };
});

/** `pending` until a person answers, then `active` or `rejected`. */
export const agentStatus = Effect.fn("agent_key.status")(function* (input: {
  readonly baseUrl: string;
  readonly key: AgentKey;
}) {
  const { key, baseUrl } = input;
  const token = yield* Effect.tryPromise({
    try: () => sign({ key: key.hostKey, issuer: key.hostId, type: "host+jwt", baseUrl }),
    catch: failed,
  });
  const { status } = yield* request(
    `${baseUrl}/api/auth/agent/status?agent_id=${encodeURIComponent(key.agentId)}`,
    { headers: { authorization: `Bearer ${token}` } },
    Status,
  );
  return status;
});

/** A bearer token for one request. */
export const signRequest = (input: { readonly baseUrl: string; readonly key: AgentKey }) =>
  Effect.tryPromise({
    try: () =>
      sign({
        key: input.key.agentKey,
        issuer: input.key.hostId,
        type: "agent+jwt",
        baseUrl: input.baseUrl,
        subject: input.key.agentId,
      }),
    catch: failed,
  });
