import { Clock, Console, Effect, FileSystem, Option, Redacted, Stdio, Stream } from "effect";
import { Argument, Command, Flag, Prompt } from "effect/cli";

import { describeSecret } from "../mcp/secret-text.ts";
import { Connection } from "./connection.ts";
import { parseExpiry } from "./expiry.ts";
import { CliFailure } from "./failure.ts";
import { secretArgument } from "./names.ts";

const path = Argument.String("name").pipe(
  Argument.withDescription("project/NAME, or NAME in the project `default`"),
);
const wait = Flag.Int("wait").pipe(
  Flag.withDescription("Seconds to wait when a person has to approve"),
  Flag.withDefault(600),
);

const list = Command.make(
  "list",
  {
    project: Flag.String("project").pipe(
      Flag.withDescription("Only secrets of this project"),
      Flag.optional,
    ),
    tag: Flag.String("tag").pipe(Flag.withDescription("Only secrets with this tag"), Flag.optional),
    json: Flag.Boolean("json").pipe(Flag.withDescription("Print JSON"), Flag.withDefault(false)),
  },
  Effect.fn("cli.secrets.list")(function* ({ project, tag, json }) {
    const { call } = yield* Connection;
    const { secrets } = yield* call((api) => api.access());
    const found = secrets.filter(
      (secret) =>
        Option.getOrElse(project, () => secret.project) === secret.project &&
        (Option.isNone(tag) || secret.tags.includes(tag.value)),
    );
    if (json) return yield* Console.log(JSON.stringify(found, null, 2));
    if (found.length === 0)
      return yield* Console.error(
        secrets.length === 0
          ? "You may not use any secret yet. Ask for one with: access-layer request 'secrets.read.<project>.<NAME>' --reason '<why>'"
          : `No secret matches. You may use ${secrets.length} others.`,
      );
    const now = yield* Clock.currentTimeMillis;
    yield* Console.log(found.map((secret) => describeSecret(secret, now)).join("\n"));
  }),
).pipe(Command.withDescription("List the secrets you may use, without their values"));

const readValue = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) {
    return Redacted.value(yield* Prompt.run(Prompt.Hidden({ message: "Value" })));
  }
  const text = yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString);
  return text.replace(/\r?\n$/u, "");
});

const set = Command.make(
  "set",
  {
    path,
    note: Flag.String("note").pipe(
      Flag.withDescription("What it is for and how to renew it"),
      Flag.optional,
    ),
    tag: Flag.String("tag").pipe(
      Flag.withDescription("Replaces the tags. Repeat it for several."),
      Flag.atLeast(0),
    ),
    expires: Flag.String("expires").pipe(
      Flag.withDescription("When it stops working: 2027-01-31, 30d, 12h or never"),
      Flag.optional,
    ),
    detailsOnly: Flag.Boolean("details-only").pipe(
      Flag.withDescription("Keep the value and change only the note, tags or expiry"),
      Flag.withDefault(false),
    ),
    wait,
  },
  Effect.fn("cli.secrets.set")(function* (input) {
    const { callWithApproval } = yield* Connection;
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = Option.isSome(input.expires)
      ? { expiresAt: yield* parseExpiry(input.expires.value, now) }
      : {};
    const params = yield* secretArgument(input.path);
    const value = input.detailsOnly ? undefined : yield* readValue;
    if (value === "") return yield* new CliFailure({ message: "The value is empty" });
    const secret = yield* callWithApproval(
      (api, query) =>
        api.writeSecret({
          params,
          query,
          payload: {
            ...(value === undefined ? {} : { value }),
            ...(Option.isSome(input.note) ? { note: input.note.value } : {}),
            ...(input.tag.length > 0 ? { tags: input.tag } : {}),
            ...expiresAt,
          },
        }),
      { waitSeconds: input.wait },
    );
    yield* Console.log(`Saved ${secret.project}/${secret.name}, version ${secret.version}`);
  }),
).pipe(
  Command.withDescription("Create or change a secret. The value comes from stdin or a prompt."),
  Command.withExamples([
    { command: "openssl rand -hex 32 | access-layer secrets set billing/SESSION_KEY" },
    {
      command:
        'access-layer secrets set billing/STRIPE_KEY --note "Restricted key, rotate in Stripe" --expires 90d',
    },
  ]),
);

const get = Command.make(
  "get",
  {
    path,
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription("Write the value to a new file that only you can read"),
      Flag.optional,
    ),
    reveal: Flag.Boolean("reveal").pipe(
      Flag.withDescription("Print the value"),
      Flag.withDefault(false),
    ),
    wait,
  },
  Effect.fn("cli.secrets.get")(function* ({ path: name, output, reveal, wait: waitSeconds }) {
    if (Option.isSome(output) === reveal) {
      return yield* new CliFailure({
        message: `Use --output <file> or --reveal. To pass the value to a program instead, run: access-layer run --secret ${name} -- <command>`,
      });
    }
    const fs = yield* FileSystem.FileSystem;
    if (Option.isSome(output) && (yield* fs.exists(output.value))) {
      return yield* new CliFailure({ message: `${output.value} exists already` });
    }
    const params = yield* secretArgument(name);
    const { callWithApproval } = yield* Connection;
    const { value } = yield* callWithApproval((api, query) => api.readSecret({ params, query }), {
      waitSeconds,
    });
    if (Option.isNone(output)) return yield* Console.log(value);
    // `wx` refuses a file that appeared in the meantime.
    yield* fs.writeFileString(output.value, value, { mode: 0o600, flag: "wx" });
    yield* Console.error(`Wrote ${name} to ${output.value}`);
  }),
).pipe(Command.withDescription("Read the value of one secret"));

export const secrets = Command.make("secrets").pipe(
  Command.withDescription("Work with the secrets that you may use"),
  Command.withSubcommands([list, set, get]),
);
