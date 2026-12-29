import { Context, Effect, Layer } from "effect";

import type { ResolvedOptions } from "./app.ts";
import { setupTokenFor } from "./core/keyring.ts";

type SettingsOptions = Pick<
  ResolvedOptions,
  "baseUrl" | "signups" | "logArguments" | "exposed" | "secret"
>;

/** The options of `createAccessLayer` with their defaults filled in. */
export class Settings extends Context.Service<
  Settings,
  {
    /** The public origin, such as `https://access.example.com`. */
    readonly baseUrl: string;
    readonly signups: "invited" | "open";
    /** Asked for when the first account is created, unless the server is on localhost. */
    readonly setupToken: string | undefined;
    readonly logArguments: boolean;
  }
>()("access-layer/Settings") {
  static readonly make = ({ baseUrl, signups, logArguments, exposed, secret }: SettingsOptions) =>
    Effect.gen(function* () {
      const setupToken = exposed ? yield* Effect.promise(() => setupTokenFor(secret)) : undefined;
      return Settings.of({ baseUrl, signups, logArguments, setupToken });
    });

  static readonly layer = (options: SettingsOptions) => Layer.effect(this, this.make(options));
}

/** What the sign-in pages offer. */
export class Features extends Context.Service<
  Features,
  {
    readonly emailDelivery: boolean;
    readonly passkeys: boolean;
    readonly socialProviders: ReadonlyArray<string>;
  }
>()("access-layer/Features") {}
