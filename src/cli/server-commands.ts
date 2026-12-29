import { Config, Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

export const portConfig = Config.Int("PORT").pipe(Config.withDefault(3000));

/** Loading the server takes longer than most agent commands run, so only these commands do it. */
const operate = Effect.promise(() => import("./operate.ts"));

export const serve = Command.make(
  "serve",
  {
    port: Flag.Int("port").pipe(
      Flag.withAlias("p"),
      Flag.withDescription("Where to listen. Default: PORT, or 3000"),
      Flag.withFallbackConfig(portConfig),
    ),
    host: Flag.String("host").pipe(
      Flag.withDescription("Default: HOST, or 127.0.0.1. Use 0.0.0.0 in a container."),
      Flag.withFallbackConfig(Config.String("HOST").pipe(Config.withDefault("127.0.0.1"))),
    ),
  },
  (input) => Effect.flatMap(operate, (commands) => commands.serve(input)),
).pipe(
  Command.withDescription(
    "Run the server. It uses DATABASE_URL, or a database in ~/.access-layer without one.",
  ),
);

export const migrate = Command.make("migrate", {}, () =>
  Effect.flatMap(operate, (commands) => commands.migrate()),
).pipe(Command.withDescription("Create or update the tables"));

export const setupLink = Command.make("setup-link", {}, () =>
  Effect.flatMap(operate, (commands) => commands.printSetupLink()),
).pipe(Command.withDescription("Print the link that creates the first owner of a new server"));

export const generateKey = Command.make("generate-key", {}, () =>
  Effect.flatMap(operate, (commands) => commands.generateKey()),
).pipe(Command.withDescription("Print a new value for ACCESS_LAYER_SECRET"));

export const rotateKey = Command.make("rotate-key", {}, () =>
  Effect.flatMap(operate, (commands) => commands.rotateKey()),
).pipe(
  Command.withDescription(
    "Encrypt everything with a new key. A local server makes one. With DATABASE_URL, set ACCESS_LAYER_SECRET to the new value and ACCESS_LAYER_PREVIOUS_SECRETS to the current one first.",
  ),
);

export const resetPassword = Command.make(
  "reset-password",
  { email: Argument.String("email") },
  (input) => Effect.flatMap(operate, (commands) => commands.resetPassword(input)),
).pipe(Command.withDescription("Print a link that sets a new password for a user"));

export const removePasskeys = Command.make(
  "remove-passkeys",
  { email: Argument.String("email") },
  (input) => Effect.flatMap(operate, (commands) => commands.removePasskeys(input)),
).pipe(Command.withDescription("Remove the passkeys of a user who lost them"));

export const exportUi = Command.make(
  "export-ui",
  { directory: Argument.String("directory") },
  (input) => Effect.flatMap(operate, (commands) => commands.exportUi(input)),
).pipe(
  Command.withDescription(
    "Write the web app as static files, for a host that serves it and forwards the API",
  ),
);
