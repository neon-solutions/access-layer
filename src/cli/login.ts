import { hostname } from "node:os";

import { Clock, Console, Effect, Option, Schedule } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { agentStatus, registerAgent } from "./agent-key.ts";
import { Connection } from "./connection.ts";
import { Credentials, parseServerUrl } from "./credentials.ts";
import { parseMinutes } from "./expiry.ts";
import { CliFailure } from "./failure.ts";
import { checkCapabilities } from "./names.ts";

const asCliFailure = Effect.mapError(
  ({ message }: { readonly message: string }) => new CliFailure({ message }),
);

const count = (items: ReadonlyArray<unknown>, one: string) =>
  `${items.length} ${one}${items.length === 1 ? "" : "s"}`;

export const login = Command.make(
  "login",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription("The server, such as https://access.example.com"),
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("What people call this agent"),
      Flag.withDefault(`CLI on ${hostname()}`),
    ),
    request: Flag.String("request").pipe(
      Flag.withDescription("Access to ask for, such as secrets.read.billing.* Repeat it."),
      Flag.atLeast(0),
    ),
  },
  Effect.fn("cli.login")(function* ({ url, name, request }) {
    const credentials = yield* Credentials;
    const baseUrl = yield* parseServerUrl(url);
    yield* checkCapabilities(request);
    const registered = yield* registerAgent({
      baseUrl,
      name,
      hostName: hostname(),
      capabilities: request,
    }).pipe(asCliFailure);
    const { key, expiresInSeconds, pollSeconds } = registered;
    yield* Console.error(
      `Open this link and confirm that it shows the same code:\n${registered.url}\nCode: ${registered.code}`,
    );
    const deadline = (yield* Clock.currentTimeMillis) + expiresInSeconds * 1000;
    const status = yield* agentStatus({ baseUrl, key }).pipe(
      asCliFailure,
      Effect.repeat({
        schedule: Schedule.spaced(pollSeconds * 1000),
        while: (current) =>
          current === "pending" && Effect.map(Clock.currentTimeMillis, (now) => now <= deadline),
      }),
    );
    if (status === "pending") {
      return yield* new CliFailure({ message: "The link expired. Run the command again." });
    }
    if (status !== "active") {
      return yield* new CliFailure({ message: "The sign-in was denied" });
    }
    yield* credentials.save({ baseUrl, key });
    yield* Console.log(`Signed in to ${baseUrl} as ${name}`);
  }),
).pipe(
  Command.withDescription("Connect this machine. A person confirms it in the browser."),
  Command.withExamples([
    { command: "access-layer login https://access.example.com --request 'secrets.read.billing.*'" },
  ]),
);

export const logout = Command.make(
  "logout",
  {},
  Effect.fn("cli.logout")(function* () {
    const removed = yield* (yield* Credentials).remove;
    yield* Console.log(
      Option.match(removed, {
        onNone: () => "Not signed in",
        onSome: (url) =>
          `Deleted the key for ${url}. An administrator can remove the agent under ${url}/agents`,
      }),
    );
  }),
).pipe(Command.withDescription("Delete the key of the current server from this machine"));

export const whoami = Command.make(
  "whoami",
  { json: Flag.Boolean("json").pipe(Flag.withDescription("Print JSON"), Flag.withDefault(false)) },
  Effect.fn("cli.whoami")(function* ({ json }) {
    const { baseUrl, call } = yield* Connection;
    const { agent, secrets, tools } = yield* call((api) => api.access());
    yield* Console.log(
      json
        ? JSON.stringify({ server: baseUrl, ...agent }, null, 2)
        : `${agent.name} in ${agent.organization} on ${baseUrl}\n${count(secrets, "secret")}, ${count(tools, "tool")}`,
    );
  }),
).pipe(Command.withDescription("Show which agent this machine is"));

const capabilities = Argument.String("capability").pipe(
  Argument.withDescription(
    "secrets.read.<project>.<NAME>, secrets.write.<project>.<NAME> or tools.<server>.<tool>. The end can be *, in quotes.",
  ),
  Argument.atLeast(1),
);

export const request = Command.make(
  "request",
  {
    capability: capabilities,
    reason: Flag.String("reason").pipe(
      Flag.withDescription("What you need it for. The administrator reads this. Required."),
    ),
    for: Flag.String("for").pipe(
      Flag.withDescription(
        "How long you need it, such as 1h or 7d. Without it, access stays until revoked.",
      ),
      Flag.optional,
    ),
  },
  Effect.fn("cli.request")(function* ({ capability, reason, for: duration }) {
    yield* checkCapabilities(capability);
    const { baseUrl, call } = yield* Connection;
    const [first = "", ...others] = capability;
    const minutes = Option.isSome(duration) ? yield* parseMinutes(duration.value) : undefined;
    const created = yield* call((api) =>
      api.request({
        payload: {
          capabilities: [first, ...others],
          reason,
          ...(minutes === undefined ? {} : { expiresInMinutes: minutes }),
        },
      }),
    );
    yield* Console.log(
      `Asked for ${created.map((item) => item.capability).join(", ")}. An administrator can answer at ${baseUrl}/requests`,
    );
  }),
).pipe(
  Command.withDescription("Ask an administrator for more access"),
  Command.withExamples([
    {
      command:
        'access-layer request secrets.read.billing.STRIPE_KEY --reason "Test the webhook" --for 1h',
    },
  ]),
);

export const grant = Command.make(
  "grant",
  {
    agent: Argument.String("agent").pipe(Argument.withDescription("The name of the other agent")),
    capability: capabilities,
    reason: Flag.String("reason").pipe(
      Flag.withDescription("What the agent needs it for. People read this. Required."),
    ),
    for: Flag.String("for").pipe(
      Flag.withDescription(
        "How long the agent gets it, such as 1h or 7d. Without it, as long as you have it yourself, or until somebody revokes it.",
      ),
      Flag.optional,
    ),
  },
  Effect.fn("cli.grant")(function* ({ agent, capability, reason, for: duration }) {
    yield* checkCapabilities(capability);
    const { callWithApproval } = yield* Connection;
    const [first = "", ...others] = capability;
    const minutes = Option.isSome(duration) ? yield* parseMinutes(duration.value) : undefined;
    const created = yield* callWithApproval((api, query) =>
      api.grant({
        query,
        payload: {
          agent,
          capabilities: [first, ...others],
          reason,
          ...(minutes === undefined ? {} : { expiresInMinutes: minutes }),
        },
      }),
    );
    yield* Console.log(
      created
        .map(
          (item) =>
            `${agent} may use ${item.capability} ${item.expiresAt ? `until ${item.expiresAt}` : "until somebody revokes it"}`,
        )
        .join("\n"),
    );
  }),
).pipe(
  Command.withDescription("Give another agent access that you have yourself"),
  Command.withExamples([
    {
      command:
        'access-layer grant reports secrets.read.billing.STRIPE_KEY --reason "Monthly report" --for 8h',
    },
  ]),
);
