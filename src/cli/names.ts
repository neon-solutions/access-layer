import { Effect, Schema } from "effect";

import { Capability, SecretPath } from "../api/schema.ts";
import { parseSecretPath, secretPath } from "../core/references.ts";
import { CliFailure } from "./failure.ts";

const isSecretPath = Schema.is(SecretPath);
const isCapability = Schema.is(Capability);

/** `billing/STRIPE_KEY`, or only `STRIPE_KEY` for the default project. */
export const secretArgument = (text: string) => {
  const secret = parseSecretPath(text);
  return isSecretPath(secretPath(secret.project, secret.name))
    ? Effect.succeed(secret)
    : Effect.fail(
        new CliFailure({
          message: `Not the name of a secret: ${text}. Use <project>/<NAME>, such as billing/STRIPE_KEY, or <NAME> for the project default. A name has up to 128 letters, digits and underscores.`,
        }),
      );
};

export const checkCapabilities = (capabilities: ReadonlyArray<string>) => {
  const wrong = capabilities.find((capability): boolean => !isCapability(capability));
  return wrong === undefined
    ? Effect.void
    : Effect.fail(
        new CliFailure({
          message: `Not a capability: ${wrong}. Use secrets.read.<project>.<NAME>, secrets.write.<project>.<NAME> or tools.<server>.<tool>. The end can be *, such as secrets.read.billing.* or tools.*`,
        }),
      );
};
