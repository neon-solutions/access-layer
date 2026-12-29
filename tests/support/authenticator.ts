import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

import { CONFIRMATION_HEADER } from "../../src/api/schema.ts";
import { type Answer, BASE_URL, type Browser } from "./app.ts";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** The longest ID that WebAuthn allows. */
export const LONGEST_ID = 1023;

/** CBOR of 24 to 65535 bytes, with their length in the shortest form. */
const cborBytes = (value: Buffer) =>
  Buffer.concat([
    Buffer.from(
      value.length < 256 ? [0x58, value.length] : [0x59, value.length >> 8, value.length & 0xff],
    ),
    value,
  ]);
const cborText = (value: string) =>
  Buffer.concat([Buffer.from([0x60 + value.length]), Buffer.from(value)]);

interface Prompt {
  readonly challenge: string;
  /** Whether the person used their finger, face or PIN. */
  readonly verified?: boolean;
  readonly origin?: string;
  readonly counter?: number;
}

/** A device with one passkey (ES256), which signs what a browser would send to it. */
export const createAuthenticator = (baseUrl = BASE_URL, idLength = 32) => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const id = randomBytes(idLength);
  let uses = 0;

  const authenticatorData = (flags: number, counter: number, rest = Buffer.alloc(0)) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([sha256(new URL(baseUrl).hostname), Buffer.from([flags]), count, rest]);
  };
  const clientData = (type: string, { challenge, origin = baseUrl }: Prompt) =>
    JSON.stringify({ type, challenge, origin, crossOrigin: false });

  return {
    id: base64url(id),
    /** The answer to `navigator.credentials.create`. */
    create: (prompt: Prompt) => {
      const { x = "", y = "" } = publicKey.export({ format: "jwk" });
      const key = Buffer.concat([
        // A map with type EC2, algorithm ES256, curve P-256, x and y.
        Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]),
        cborBytes(Buffer.from(x, "base64url")),
        Buffer.from([0x22]),
        cborBytes(Buffer.from(y, "base64url")),
      ]);
      const credential = Buffer.concat([
        Buffer.alloc(16),
        Buffer.from([id.length >> 8, id.length & 0xff]),
        id,
        key,
      ]);
      const attestation = Buffer.concat([
        Buffer.from([0xa3]),
        cborText("fmt"),
        cborText("none"),
        cborText("attStmt"),
        Buffer.from([0xa0]),
        cborText("authData"),
        cborBytes(authenticatorData(prompt.verified === false ? 0x41 : 0x45, 0, credential)),
      ]);
      return {
        id: base64url(id),
        clientDataJSON: base64url(clientData("webauthn.create", prompt)),
        attestationObject: base64url(attestation),
        transports: ["internal"],
      };
    },
    /** The answer to `navigator.credentials.get`, as the value of the header. */
    confirm: (prompt: Prompt) => {
      uses += 1;
      const client = clientData("webauthn.get", prompt);
      const flags = prompt.verified === false ? 0x01 : 0x05;
      const data = authenticatorData(flags, prompt.counter ?? uses);
      const signed = Buffer.concat([data, sha256(client)]);
      return JSON.stringify({
        id: base64url(id),
        clientDataJSON: base64url(client),
        authenticatorData: base64url(data),
        signature: base64url(sign("sha256", signed, privateKey)),
      });
    },
  };
};

export type Authenticator = ReturnType<typeof createAuthenticator>;

/** A browser whose user confirms every prompt with this device, like the web app does it. */
export const confirming =
  (user: Browser, device: Authenticator) =>
  async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const asked = await user(method, path, body);
    if (asked.body?._tag !== "ConfirmationRequired") return asked;
    const { challenge } = asked.body.passkey;
    return user(method, path, body, { [CONFIRMATION_HEADER]: device.confirm({ challenge }) });
  };

export const addPasskey = async (user: Browser, device: Authenticator, name = "Laptop") => {
  const { body } = await user("POST", "/api/v1/passkeys/setup");
  return user("POST", "/api/v1/passkeys", {
    name,
    ...device.create({ challenge: body.challenge }),
  });
};
