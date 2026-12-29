import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";

import { AccessLayerApi } from "../api/api.ts";
import { NotFound } from "../api/errors.ts";
import { CurrentViewer } from "../api/middleware.ts";
import { orUnavailable } from "../db/helpers.ts";
import { Agents } from "../services/agents.ts";
import { Grants } from "../services/grants.ts";
import { admin, member, type MemberContext } from "./session.ts";

export const agentsHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "agents",
  Effect.fn(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const agents = yield* Agents;
    const grants = yield* Grants;

    /** Members see and manage their own agents, admins every agent. */
    const reachable = Effect.fn("http.reachable_agent")(function* (
      agentId: string,
      context: MemberContext,
    ) {
      const { organizationId } = context;
      const agent = yield* agents.get({ organizationId, agentId });
      if (!context.isAdmin && agent.ownerId !== context.userId) {
        return yield* new NotFound({ message: "There is no such agent" });
      }
      return agent;
    });

    return handlers.handleAll({
      list: () =>
        Effect.flatMap(member, ({ organizationId, isAdmin, userId }) =>
          agents.list({ organizationId, userId: isAdmin ? undefined : userId }),
        ),
      create: ({ payload }) =>
        Effect.flatMap(member, ({ organizationId, userId, actor }) =>
          agents.create({
            organizationId,
            name: payload.name,
            description: payload.description ?? "",
            expiresInMinutes: payload.expiresInMinutes,
            userId,
            actor,
          }),
        ),
      get: Effect.fn("http.get_agent")(function* ({ params }) {
        const context = yield* member;
        const agent = yield* reachable(params.id, context);
        const target = { organizationId: context.organizationId, agentId: agent.id };
        return {
          ...agent,
          grants: yield* grants.list(target),
          tokens: yield* agents.tokens(target),
        };
      }),
      update: Effect.fn("http.update_agent")(function* ({ params, payload }) {
        const context = yield* member;
        const { id: agentId } = yield* reachable(params.id, context);
        const { organizationId, actor } = context;
        return yield* agents.update({ ...payload, organizationId, agentId, actor });
      }),
      remove: Effect.fn("http.remove_agent")(function* ({ params }) {
        const context = yield* member;
        const { id: agentId } = yield* reachable(params.id, context);
        const { organizationId, actor } = context;
        yield* agents.remove({ organizationId, agentId, actor });
      }),
      createToken: Effect.fn("http.create_token")(function* ({ params, payload }) {
        const context = yield* member;
        const { id: agentId } = yield* reachable(params.id, context);
        const { organizationId, userId, actor } = context;
        return yield* agents.createToken({ ...payload, organizationId, agentId, userId, actor });
      }),
      revokeToken: Effect.fn("http.revoke_token")(function* ({ params }) {
        const context = yield* member;
        const { id: agentId } = yield* reachable(params.id, context);
        const { organizationId, actor } = context;
        yield* agents.revokeToken({ organizationId, agentId, tokenId: params.tokenId, actor });
      }),
      grant: Effect.fn("http.grant")(function* ({ params, payload }) {
        const { organizationId, userId, actor } = yield* admin;
        const agent = yield* agents.get({ organizationId, agentId: params.id });
        return yield* grants.add({
          organizationId,
          agentId: agent.id,
          agentName: agent.name,
          grant: payload,
          userId,
          actor,
        });
      }),
      revokeGrant: Effect.fn("http.revoke_grant")(function* ({ params }) {
        const { organizationId, actor } = yield* admin;
        return yield* grants.revoke({
          organizationId,
          agentId: params.id,
          grantId: params.grantId,
          actor,
        });
      }),
      claim: ({ params, query }) =>
        Effect.andThen(member, agents.claim({ agentId: params.agentId, code: query.code })),
      decideClaim: Effect.fn("http.decide_claim")(function* ({ params, payload }) {
        const { organizationId, userId, actor } = yield* member;
        const claim = { agentId: params.agentId, code: payload.code };
        if (payload.decision === "deny") {
          return yield* agents.rejectClaim({ ...claim, organizationId, actor });
        }
        const { name, expiresInMinutes } = payload;
        yield* agents.acceptClaim({
          ...claim,
          name,
          expiresInMinutes,
          organizationId,
          userId,
          actor,
        });
      }),
      chooseForClient: Effect.fn("http.choose_agent")(function* ({ payload }) {
        const context = yield* member;
        const { id: agentId } = yield* reachable(payload.agentId, context);
        const { sessionId } = yield* CurrentViewer;
        yield* sql`update session set "oauthAgentId" = ${agentId} where id = ${sessionId}`.pipe(
          orUnavailable("Saving the choice"),
        );
      }),
    });
  }),
);
