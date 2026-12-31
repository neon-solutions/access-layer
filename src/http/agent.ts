import { Effect, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { UpstreamError } from "../api/errors.ts";
import { CurrentAgent } from "../api/middleware.ts";
import { agentActor } from "../services/agents.ts";
import { Approvals } from "../services/approvals.ts";
import { Gateway } from "../services/gateway.ts";
import { Grants } from "../services/grants.ts";

const waitMs = (query: { readonly waitSeconds?: number | undefined }) =>
  (query.waitSeconds ?? 0) * 1000;

export const agentHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "agent",
  Effect.fn(function* (handlers) {
    const gateway = yield* Gateway;
    const grants = yield* Grants;
    const approvals = yield* Approvals;
    return handlers.handleAll({
      access: () => Effect.flatMap(CurrentAgent, (agent) => gateway.access({ agent })),
      readSecret: ({ params, query }) =>
        CurrentAgent.pipe(
          Effect.flatMap((agent) =>
            gateway.readSecret({ agent, ...params, waitMs: waitMs(query) }),
          ),
          Effect.map(({ secret, value }) => ({ ...secret, value })),
        ),
      writeSecret: ({ params, query, payload }) =>
        Effect.flatMap(CurrentAgent, (agent) =>
          gateway.writeSecret({ agent, ...params, changes: payload, waitMs: waitMs(query) }),
        ),
      callTool: ({ params, query, payload }) =>
        CurrentAgent.pipe(
          Effect.flatMap((agent) =>
            gateway.callTool({
              agent,
              server: params.server,
              tool: params.tool,
              arguments: payload.arguments ?? {},
              waitMs: waitMs(query),
            }),
          ),
          Effect.catchTag("ToolFailed", ({ message }) =>
            Effect.fail(new UpstreamError({ message })),
          ),
          Effect.flatMap((result) =>
            Schema.decodeUnknownEffect(Schema.Json)(result ?? null).pipe(
              Effect.mapError(
                () => new UpstreamError({ message: "The tool returned something other than JSON" }),
              ),
            ),
          ),
          Effect.map((result) => ({ result })),
        ),
      request: ({ payload }) =>
        Effect.flatMap(CurrentAgent, (agent) =>
          grants.request({
            organizationId: agent.organizationId,
            agentId: agent.agentId,
            capabilities: payload.capabilities,
            reason: payload.reason,
            expiresInMinutes: payload.expiresInMinutes,
            actor: agentActor(agent),
          }),
        ),
      grant: ({ query, payload }) =>
        Effect.flatMap(CurrentAgent, (agent) =>
          gateway.passOn({ agent, access: payload, waitMs: waitMs(query) }),
        ),
      approval: ({ params }) =>
        CurrentAgent.pipe(
          Effect.flatMap(({ agentId }) => approvals.status({ approvalId: params.id, agentId })),
          Effect.map((status) => ({ status })),
        ),
    });
  }),
);
