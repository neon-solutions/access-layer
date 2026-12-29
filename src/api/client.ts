import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";

import { AgentClient as EffectAgentClient, type AgentClientOperations } from "./effect-client.ts";
import type { AccessRequest, AgentAccess, Secret, UpdateSecret } from "./schema.ts";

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
}

/** Lets a program read its own secrets at runtime. */
export const createAgentClient = (options: AgentClientOptions): AgentClient => {
  const client = EffectAgentClient.make({
    ...options,
    token: Redacted.make(options.token),
  }).pipe(Effect.provide(FetchHttpClient.layer));
  const run = <A, E>(use: (agent: AgentClientOperations) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(client, use));
  return {
    access: () => run((agent) => agent.access()),
    readSecret: (path) => run((agent) => Effect.map(agent.readSecret(path), Redacted.value)),
    writeSecret: (path, { value, ...details }) =>
      run((agent) =>
        agent.writeSecret(path, {
          ...details,
          value: value === undefined ? undefined : Redacted.make(value),
        }),
      ),
    callTool: (server, tool, args) => run((agent) => agent.callTool(server, tool, args)),
    requestAccess: (input) => run((agent) => agent.requestAccess(input)),
  };
};
