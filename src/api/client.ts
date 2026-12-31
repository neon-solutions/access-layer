import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";

import { agentCalls } from "./agent-api.ts";
import type { AccessRequest, AgentAccess, Grant, Secret, UpdateSecret } from "./schema.ts";

export { agentApi, waitForApproval } from "./agent-api.ts";

export interface AgentClientOptions {
  /** Such as `https://access.example.com`. */
  readonly baseUrl: string;
  /** An agent token that starts with `alt_`. */
  readonly token: string;
  /** How long a call waits for a person when it needs approval. Default 0 seconds. */
  readonly waitSeconds?: number | undefined;
}

export interface AgentClient {
  /** The secrets and tools that this agent may use, without secret values. */
  readonly access: () => Promise<AgentAccess>;
  /** Reads `billing/STRIPE_KEY`, or `STRIPE_KEY` from the default project. */
  readonly readSecret: (path: string) => Promise<string>;
  readonly writeSecret: (path: string, changes: UpdateSecret) => Promise<Secret>;
  readonly callTool: (
    server: string,
    tool: string,
    args?: Readonly<Record<string, unknown>>,
  ) => Promise<unknown>;
  readonly requestAccess: (input: {
    readonly capabilities: readonly [string, ...Array<string>];
    readonly reason: string;
    /** Leave it out to ask for access until somebody revokes it. */
    readonly expiresInMinutes?: number;
  }) => Promise<ReadonlyArray<AccessRequest>>;
  /**
   * Gives another agent access that this agent may use itself without approval and without limits.
   * This agent needs the grant `agents.grant`.
   */
  readonly grantAccess: (input: {
    /** The name of the other agent. */
    readonly agent: string;
    readonly capabilities: readonly [string, ...Array<string>];
    readonly reason: string;
    /** `required` asks a person before each use. Default `auto`. */
    readonly approval?: "auto" | "required";
    /** Without it, the access lasts as long as your own, or until somebody revokes it. */
    readonly expiresInMinutes?: number;
  }) => Promise<ReadonlyArray<Grant>>;
}

/** Lets a program read its own secrets at runtime. */
export const createAgentClient = (options: AgentClientOptions): AgentClient => {
  const calls = agentCalls({
    baseUrl: options.baseUrl,
    token: Redacted.make(options.token),
    waitSeconds: options.waitSeconds,
  }).pipe(Effect.provide(FetchHttpClient.layer));
  type Calls = Effect.Success<typeof calls>;
  const run = <A, E>(use: (agent: Calls) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(calls, use));
  return {
    access: () => run((agent) => agent.access()),
    readSecret: (path) => run((agent) => agent.readSecret(path)),
    writeSecret: (path, changes) => run((agent) => agent.writeSecret(path, changes)),
    callTool: (server, tool, args = {}) =>
      run((agent) => agent.callTool(server, tool, JSON.parse(JSON.stringify(args)))),
    requestAccess: (input) => run((agent) => agent.requestAccess(input)),
    grantAccess: (input) => run((agent) => agent.grantAccess(input)),
  };
};
