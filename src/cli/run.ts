import { constants } from "node:os";

import { Effect, Match, Stdio, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";

import { Connection } from "./connection.ts";
import { ExitWith } from "./exit.ts";
import { CliFailure } from "./failure.ts";
import { maskStream } from "./mask.ts";
import { secretArgument } from "./names.ts";

/** `billing/STRIPE_KEY=STRIPE_API_KEY` sets another variable than the name of the secret. */
const parseSecretFlag = (flag: string) => {
  const [path = "", variable] = flag.split("=");
  return Effect.map(secretArgument(path), ({ project, name }) => ({
    project,
    name,
    variable: variable || name,
  }));
};

const signalNumber = (name: string) => new Map(Object.entries(constants.signals)).get(name) ?? 0;

export const run = Command.make(
  "run",
  {
    secret: Flag.String("secret").pipe(
      Flag.withAlias("s"),
      Flag.withDescription("project/NAME or project/NAME=VARIABLE. Repeat it for several."),
      Flag.atLeast(0),
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription(
        "Every secret of this project that you may read. Repeat it for several.",
      ),
      Flag.atLeast(0),
    ),
    noMask: Flag.Boolean("no-mask").pipe(
      Flag.withDescription("Attach the terminal and print the output unchanged"),
      Flag.withDefault(false),
    ),
    wait: Flag.Int("wait").pipe(
      Flag.withDescription("Seconds to wait when a person has to approve"),
      Flag.withDefault(600),
    ),
    command: Argument.String("command").pipe(
      Argument.withDescription("The program and its arguments, after --"),
      Argument.atLeast(1),
    ),
  },
  Effect.fn("cli.run")(function* (input) {
    const { call, callWithApproval } = yield* Connection;
    const wanted = yield* Effect.forEach(input.secret, parseSecretFlag);
    if (input.project.length > 0) {
      const { secrets } = yield* call((api) => api.access());
      for (const project of input.project) {
        const readable = secrets.filter(
          (secret) => secret.project === project && secret.read !== null && !secret.expired,
        );
        if (readable.length === 0) {
          return yield* new CliFailure({ message: `You may not read any secret of ${project}` });
        }
        wanted.push(...readable.map(({ name }) => ({ project, name, variable: name })));
      }
    }
    if (wanted.length === 0) {
      return yield* new CliFailure({ message: "Name at least one --secret or --project" });
    }
    const values = yield* Effect.forEach(
      wanted,
      ({ project, name, variable }) =>
        callWithApproval((api, query) => api.readSecret({ params: { project, name }, query }), {
          waitSeconds: input.wait,
        }).pipe(Effect.map(({ value }) => [variable, value] as const)),
      { concurrency: 5 },
    );

    const [program = "", ...args] = input.command;
    const output = input.noMask ? "inherit" : "pipe";
    const child = yield* ChildProcess.make(program, args, {
      // The token of the agent is for access-layer alone.
      env: { ...Object.fromEntries(values), ACCESS_LAYER_TOKEN: undefined },
      extendEnv: true,
      stdin: "inherit",
      stdout: output,
      stderr: output,
      // In the same process group, so that Ctrl+C and reads from the terminal reach the program.
      detached: false,
      forceKillAfter: "10 seconds",
    }).pipe(
      Effect.mapError(
        ({ message }) => new CliFailure({ message: `Cannot start ${program}: ${message}` }),
      ),
    );
    if (!input.noMask) {
      const stdio = yield* Stdio.Stdio;
      const mask = maskStream(values.map(([, value]) => value));
      yield* Effect.all(
        [
          Stream.run(mask(child.stdout), stdio.stdout({ endOnDone: false })),
          Stream.run(mask(child.stderr), stdio.stderr({ endOnDone: false })),
        ],
        { concurrency: 2 },
      );
    }
    const status = yield* child.exitStatus;
    // Shells report a program that a signal ended in the same way.
    const code = Match.value(status).pipe(
      Match.tagsExhaustive({
        Signaled: ({ signal }) => 128 + signalNumber(signal),
        Exited: (exit) => Number(exit.code),
      }),
    );
    if (code !== 0) return yield* new ExitWith({ code });
  }, Effect.scoped),
).pipe(
  Command.withDescription(
    "Run a program with secrets in its environment. Write -- before the program. In its output, *** replaces every value of 6 or more characters.",
  ),
  Command.withExamples([
    { command: "access-layer run --secret billing/STRIPE_KEY -- node sync.js" },
    { command: "access-layer run --project billing -- npm test" },
  ]),
);
