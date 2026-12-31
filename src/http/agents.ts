import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";

import { AccessLayerApi } from "../api/api.ts";
import { InvalidRequest, NotFound } from "../api/errors.ts";
import { CurrentViewer } from "../api/middleware.ts";
import { EVERYTHING } from "../api/schema.ts";
import { oauthRequestOf } from "../auth/plugin.ts";
import { covers } from "../core/capability.ts";
import { orUnavailable } from "../db/helpers.ts";
import { Agents } from "../services/agents.ts";
import { Audit } from "../services/audit.ts";
import { Confirmations } from "../services/confirmations.ts";
import { Grants } from "../services/grants.ts";
import { admin, member, type MemberContext } from "./session.ts";

export const agentsHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "agents",
  Effect.fn(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const agents = yield* Agents;
    const grants = yield* Grants;
    const audit = yield* Audit;
    const confirmations = yield* Confirmations;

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
        const { id: agentId, name } = yield* reachable(params.id, context);
        const { organizationId, userId, actor } = context;
        yield* confirmations.confirm({
          by: context,
          action: "token.create",
          target: name,
          detail: payload,
          request: { ...params, ...payload },
        });
        return yield* agents.createToken({ ...payload, organizationId, agentId, userId, actor });
      }),
      revokeToken: Effect.fn("http.revoke_token")(function* ({ params }) {
        const context = yield* member;
        const { id: agentId } = yield* reachable(params.id, context);
        const { organizationId, actor } = context;
        yield* agents.revokeToken({ organizationId, agentId, tokenId: params.tokenId, actor });
      }),
      grant: Effect.fn("http.grant")(function* ({ params, payload }) {
        const by = yield* admin;
        const { organizationId, userId, actor } = by;
        const agent = yield* agents.get({ organizationId, agentId: params.id });
        yield* confirmations.confirm({
          by,
          action: "grant.create",
          target: payload.capability,
          detail: { agent: agent.name, ...payload },
          request: { ...params, ...payload },
        });
        return yield* grants.add({
          organizationId,
          agentId: agent.id,
          agentName: agent.name,
          grant: payload,
          userId,
          actor,
        });
      }),
      grantMany: Effect.fn("http.grant_many")(function* ({ params, payload }) {
        const by = yield* admin;
        const { organizationId, userId, actor } = by;
        const agent = yield* agents.get({ organizationId, agentId: params.id });
        const { capabilities, ...options } = payload;
        const wanted = [...new Set(capabilities)];
        yield* confirmations.confirm({
          by,
          action: "grant.create",
          target: wanted.join(", "),
          detail: { agent: agent.name, ...options, capabilities: wanted },
          request: { ...params, ...payload },
        });
        return yield* audit.together(
          Effect.forEach(wanted, (capability) =>
            grants.add({
              organizationId,
              agentId: agent.id,
              agentName: agent.name,
              grant: { ...options, capability },
              userId,
              actor,
            }),
          ),
        );
      }),
      grantEverything: Effect.fn("http.grant_everything")(function* ({ params, payload }) {
        const by = yield* admin;
        const { organizationId, userId, actor } = by;
        const agent = yield* agents.get({ organizationId, agentId: params.id });
        const target = { organizationId, agentId: agent.id };
        yield* confirmations.confirm({
          by,
          action: "grant.everything",
          target: EVERYTHING.join(", "),
          detail: { agent: agent.name, ...payload, capabilities: EVERYTHING },
          request: { ...params, ...payload, capabilities: EVERYTHING },
        });
        return yield* Effect.gen(function* () {
          yield* grants.lock([agent.id]);
          // Somebody can have deleted it since the first check.
          yield* agents.get(target);
          const current = (yield* grants.list(target)).filter(
            ({ status, capability }) =>
              (status === "active" || status === "pending") &&
              EVERYTHING.some((each) => covers(each, capability)),
          );
          yield* Effect.forEach(
            current,
            ({ id }) =>
              grants.revoke({ ...target, grantId: id, actor }).pipe(
                // It ended between the two statements.
                Effect.catchTag("NotFound", () => Effect.void),
              ),
            { discard: true },
          );
          return yield* Effect.forEach(EVERYTHING, (capability) =>
            grants.add({
              ...target,
              agentName: agent.name,
              grant: { ...payload, capability },
              userId,
              actor,
            }),
          );
        }).pipe(audit.together);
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
        const { id: agentId, name } = yield* reachable(payload.agentId, context);
        const oauthRequest = oauthRequestOf(payload.oauthQuery);
        if (oauthRequest === undefined) {
          return yield* new InvalidRequest({
            message: "Start the sign-in in your MCP client again",
          });
        }
        yield* confirmations.confirm({
          by: context,
          action: "agent.connect_client",
          target: name,
          detail: { client: oauthRequest.client, redirectUri: oauthRequest.redirectUri },
          request: { agentId, oauthRequest: oauthRequest.id },
        });
        const { sessionId } = yield* CurrentViewer;
        yield* sql`update session set "oauthAgentId" = ${agentId}, "oauthRequest" = ${oauthRequest.id}
          where id = ${sessionId}`.pipe(orUnavailable("Saving the choice"));
      }),
    });
  }),
);
