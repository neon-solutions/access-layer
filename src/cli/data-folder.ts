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

const keyFiles = Effect.fn("cli.key_files")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = Effect.fnUntraced(function* (file: string) {
    if (!(yield* fs.exists(file))) return undefined;
    return (yield* fs.readFileString(file)).trim();
  });
  const file = path.join(directory, "secret");
  /** The key before a rotation that has not finished. */
  const previousFile = path.join(directory, "secret.previous");
  return { file, previousFile, secret: yield* read(file), previous: yield* read(previousFile) };
});

/** Creates the key of a local server once. The database cannot be read without it. */
export const localSecret = Effect.fn("cli.local_secret")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { file, secret: stored, previous } = yield* keyFiles(directory);
  if (stored !== undefined) return { secret: stored, previous };
  if (yield* fs.exists(path.join(directory, "db"))) {
    return yield* new CliFailure({
      message: `${file} is missing, and the database in ${directory} needs it. Restore it or set ACCESS_LAYER_SECRET.`,
    });
  }
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const secret = randomToken();
  yield* fs.writeFileString(file, secret, { mode: 0o600, flag: "wx" });
  yield* Console.error(`Created the encryption key ${file}. Back it up with the database.`);
  return { secret, previous };
});

/** Refuses a key from outside for a folder that has its own, because the next start uses that. */
export const requireNoLocalSecret = Effect.fn("cli.require_no_local_secret")(function* (
  directory: string,
) {
  const { file, secret } = yield* keyFiles(directory);
  if (secret === undefined) return;
  return yield* new CliFailure({
    message: `This database has its key in ${file}. Run rotate-key without ACCESS_LAYER_SECRET, and it makes a new one there. If your server starts with ACCESS_LAYER_SECRET, move that file away first.`,
  });
});

/**
 * Runs `rotate` with a new key in the folder. The old key stays next to it until everything is
 * encrypted again, so the server and a second attempt work after a failure in between.
 */
export const withNewLocalSecret = Effect.fn("cli.with_new_local_secret")(function* <A, E, R>(
  directory: string,
  rotate: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* lockDirectory(directory);
  const { file, previousFile, secret, previous } = yield* keyFiles(directory);
  if (secret === undefined) {
    return yield* new CliFailure({ message: `There is no key in ${directory}` });
  }
  if (previous === undefined || previous === secret) {
    // A renamed file is complete, also when the process ends in between.
    const next = `${file}.next`;
    const replace = (target: string, key: string) =>
      Effect.andThen(fs.writeFileString(next, key, { mode: 0o600 }), fs.rename(next, target));
    yield* replace(previousFile, secret);
    yield* replace(file, randomToken());
  }
  const result = yield* rotate;
  yield* fs.remove(previousFile, { force: true });
  yield* Console.error(`The new key is in ${file}. Back it up with the database.`);
  return result;
}, Effect.scoped);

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
