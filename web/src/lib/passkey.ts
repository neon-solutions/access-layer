import type { NewPasskey, PasskeyProof, PasskeyRequest, PasskeySetup } from "@server/api/schema.ts";

const base64url = (data: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(data)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const isKnownTransport = (value: string): value is AuthenticatorTransport =>
  ["ble", "hybrid", "internal", "nfc", "usb"].includes(value);

const readable = (error: unknown) =>
  error instanceof DOMException && error.name === "NotAllowedError"
    ? new Error("You did not confirm this with your passkey")
    : error instanceof DOMException && error.name === "InvalidStateError"
      ? new Error("This device has a passkey for your account already")
      : error;

const references = (passkeys: PasskeyRequest["allowCredentials"]) =>
  passkeys.map(({ type, id, transports }) => ({
    type,
    id: bytes(id),
    transports: transports.filter(isKnownTransport),
  }));

const bytes = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );

/** Asks for the passkey. Returns what the server needs to check it, as the value of a header. */
export const confirmWithPasskey = async ({
  challenge,
  rpId,
  userVerification,
  allowCredentials,
}: PasskeyRequest) => {
  const credential = await navigator.credentials
    .get({
      publicKey: {
        challenge: bytes(challenge),
        rpId,
        userVerification,
        allowCredentials: references(allowCredentials),
      },
    })
    .catch((error: unknown) => {
      throw readable(error);
    });
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAssertionResponse)
  ) {
    throw new Error("This browser gave no answer from a passkey");
  }
  const { clientDataJSON, authenticatorData, signature } = credential.response;
  const proof: PasskeyProof = {
    id: credential.id,
    clientDataJSON: base64url(clientDataJSON),
    authenticatorData: base64url(authenticatorData),
    signature: base64url(signature),
  };
  return JSON.stringify(proof);
};

/** Creates a passkey on a device that the person chooses. */
export const createPasskey = async (setup: PasskeySetup): Promise<Omit<NewPasskey, "name">> => {
  const credential = await navigator.credentials
    .create({
      publicKey: {
        challenge: bytes(setup.challenge),
        rp: setup.rp,
        user: { ...setup.user, id: bytes(setup.user.id) },
        pubKeyCredParams: [...setup.pubKeyCredParams],
        excludeCredentials: references(setup.excludeCredentials),
        authenticatorSelection: setup.authenticatorSelection,
      },
    })
    .catch((error: unknown) => {
      throw readable(error);
    });
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAttestationResponse)
  ) {
    throw new Error("This browser cannot create a passkey");
  }
  const { clientDataJSON, attestationObject } = credential.response;
  return {
    id: credential.id,
    clientDataJSON: base64url(clientDataJSON),
    attestationObject: base64url(attestationObject),
    transports: credential.response.getTransports(),
  };
};
