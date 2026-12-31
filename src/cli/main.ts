#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { VERSION } from "../version.ts";
import { Connection } from "./connection.ts";
import { Credentials } from "./credentials.ts";
import { ExitWith } from "./exit.ts";
import { grant, login, logout, request, whoami } from "./login.ts";
import {
  exportUi,
  generateKey,
  migrate,
  removePasskeys,
  resetPassword,
  rotateKey,
  serve,
  setupLink,
} from "./server-commands.ts";
import { run } from "./run.ts";
import { secrets } from "./secrets.ts";

const accessLayer = Command.make("access-layer").pipe(
  Command.withDescription("A vault for secrets and a gateway for MCP servers"),
  Command.withSubcommands([
    {
      group: "Agents",
      commands: [
        login.pipe(Command.provide(Credentials.layer)),
        logout.pipe(Command.provide(Credentials.layer)),
        whoami.pipe(Command.provide(Connection.layer)),
        secrets.pipe(Command.provide(Connection.layer)),
        run.pipe(Command.provide(Connection.layer)),
        request.pipe(Command.provide(Connection.layer)),
        grant.pipe(Command.provide(Connection.layer)),
      ],
    },
    {
      group: "Server",
      commands: [
        serve,
        migrate,
        setupLink,
        resetPassword,
        removePasskeys,
        generateKey,
        rotateKey,
        exportUi,
      ],
    },
  ]),
);

Command.run(accessLayer, { version: VERSION }).pipe(
  Effect.catchTag("CliFailure", ({ message }) =>
    Effect.andThen(Console.error(message), Effect.fail(new ExitWith({ code: 1 }))),
  ),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
