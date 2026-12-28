import { Context } from "effect";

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
>()("access-layer/Settings") {}

/** What the sign-in pages offer. */
export class Features extends Context.Service<
  Features,
  {
    readonly emailDelivery: boolean;
    readonly socialProviders: ReadonlyArray<string>;
  }
>()("access-layer/Features") {}

export const VERSION = "0.1.0";
