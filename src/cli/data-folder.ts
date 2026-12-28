import { Config, Console, Effect, FileSystem, Path } from "effect";

import { randomToken } from "../core/keyring.ts";
import { CliFailure } from "./failure.ts";

/** The local folder with the database and the key, for servers without `DATABASE_URL`. */
export const dataDirectory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.orElse(() => Config.String("USERPROFILE")));
  return yield* Config.String("ACCESS_LAYER_DATA_DIR").pipe(
    Config.withDefault(path.join(home, ".access-layer")),
  );
});

/** Creates the key of a local server once. The database cannot be read without it. */
export const localSecret = Effect.fn("cli.local_secret")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, "secret");
  if (yield* fs.exists(file)) return (yield* fs.readFileString(file)).trim();
  if (yield* fs.exists(path.join(directory, "db"))) {
    return yield* new CliFailure({
      message: `${file} is missing, and the database in ${directory} needs it. Restore it or set ACCESS_LAYER_SECRET.`,
    });
  }
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const secret = randomToken();
  yield* fs.writeFileString(file, secret, { mode: 0o600, flag: "wx" });
  yield* Console.error(`Created the encryption key ${file}. Back it up with the database.`);
  return secret;
});

const isRunning = (pid: number) => {
  // A container starts with the same process ID every time.
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // The process exists and belongs to somebody else.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/** Two processes that open one PGlite database damage it, so the second one has to stop. */
export const lockDirectory = Effect.fn("cli.lock_directory")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, "server.lock");
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const create = fs.writeFileString(file, String(process.pid), { mode: 0o600, flag: "wx" });
  yield* Effect.acquireRelease(
    create.pipe(
      Effect.catchReason("PlatformError", "AlreadyExists", () =>
        Effect.gen(function* () {
          const pid = Number(yield* fs.readFileString(file));
          if (isRunning(pid)) {
            return yield* new CliFailure({
              message: `Another access-layer (process ${pid}) uses ${directory}. Stop it first. If that process is another program, delete ${file}.`,
            });
          }
          yield* fs.remove(file, { force: true });
          yield* create;
        }),
      ),
    ),
    () => fs.remove(file, { force: true }).pipe(Effect.ignore),
  );
});
