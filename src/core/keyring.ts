import { Context, Effect, Layer, Schema } from "effect";

export class DecryptionFailed extends Schema.TaggedError<DecryptionFailed>()("DecryptionFailed", {
  message: Schema.String,
}) {}

const text = new TextEncoder();

const deriveKey = async (secret: string, purpose: string) => {
  const material = await crypto.subtle.importKey("raw", text.encode(secret), "HKDF", false, [
    "deriveBits",
  ]);
  return crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: text.encode("access-layer"),
      info: text.encode(purpose),
    },
    material,
    256,
  );
};

export const sha256 = async (value: string) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", text.encode(value))).toString("base64url");

export const hash = (value: string) => Effect.promise(() => sha256(value));

export const randomToken = (bytes = 32) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

/** The key that signs sessions, derived so that it differs from the encryption key. */
export const authSecret = async (secret: string) =>
  Buffer.from(await deriveKey(secret, "auth")).toString("base64url");

/** Proves that whoever sets the server up also operates it. */
export const setupTokenFor = async (secret: string) =>
  Buffer.from(await deriveKey(secret, "setup"))
    .subarray(0, 18)
    .toString("base64url");

const loadKey = async (secret: string) => {
  const id = Buffer.from(await deriveKey(secret, "encryption key id"))
    .subarray(0, 6)
    .toString("base64url");
  const key = await crypto.subtle.importKey(
    "raw",
    await deriveKey(secret, "encryption"),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  return { id, key };
};

export interface KeyringOptions {
  readonly secret: string;
  readonly previousSecrets?: ReadonlyArray<string> | undefined;
}

/**
 * AES-256-GCM encryption for everything confidential in the database. `context` names the place a
 * value belongs to, so a ciphertext copied to another row does not decrypt.
 */
export class Keyring extends Context.Service<
  Keyring,
  {
    readonly currentKeyId: string;
    readonly encrypt: (input: {
      readonly value: string;
      readonly context: string;
    }) => Effect.Effect<string>;
    readonly decrypt: (input: {
      readonly value: string;
      readonly context: string;
    }) => Effect.Effect<string, DecryptionFailed>;
  }
>()("access-layer/Keyring") {
  static readonly make = (options: KeyringOptions) =>
    Effect.gen(function* () {
      const current = yield* Effect.promise(() => loadKey(options.secret));
      const previous = yield* Effect.promise(() =>
        Promise.all((options.previousSecrets ?? []).map(loadKey)),
      );
      const keys = new Map([...previous, current].map(({ id, key }) => [id, key]));
      return Keyring.of({
        currentKeyId: current.id,
        encrypt: Effect.fn("keyring.encrypt")(function* ({ value, context }) {
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const encrypted = yield* Effect.promise(() =>
            crypto.subtle.encrypt(
              { name: "AES-GCM", iv, additionalData: text.encode(context) },
              current.key,
              text.encode(value),
            ),
          );
          return [
            "v1",
            current.id,
            Buffer.from(iv).toString("base64url"),
            Buffer.from(encrypted).toString("base64url"),
          ].join(".");
        }),
        decrypt: Effect.fn("keyring.decrypt")(function* ({ value, context }) {
          const [version, keyId = "", iv = "", encrypted = ""] = value.split(".");
          const key = keys.get(keyId);
          if (version !== "v1" || !key) {
            return yield* new DecryptionFailed({
              message: `No key with the ID ${keyId}. Add the earlier value of ACCESS_LAYER_SECRET to ACCESS_LAYER_PREVIOUS_SECRETS.`,
            });
          }
          const plain = yield* Effect.tryPromise({
            try: () =>
              crypto.subtle.decrypt(
                {
                  name: "AES-GCM",
                  iv: Buffer.from(iv, "base64url"),
                  additionalData: text.encode(context),
                },
                key,
                Buffer.from(encrypted, "base64url"),
              ),
            catch: () =>
              new DecryptionFailed({ message: `The stored value for ${context} was changed` }),
          });
          return Buffer.from(plain).toString("utf8");
        }),
      });
    });

  static readonly layer = (options: KeyringOptions) => Layer.effect(this, this.make(options));
}
