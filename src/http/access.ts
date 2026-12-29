import { Clock, Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { NotFound } from "../api/errors.ts";
import { mapStrings } from "../core/json.ts";
import { redactor } from "../core/references.ts";
import { firstOr } from "../db/helpers.ts";
import { Approvals } from "../services/approvals.ts";
import { Confirmations } from "../services/confirmations.ts";
import { Grants } from "../services/grants.ts";
import { Secrets } from "../services/secrets.ts";
import { admin } from "./session.ts";

export const accessHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "access",
  Effect.fn(function* (handlers) {
    const grants = yield* Grants;
    const approvals = yield* Approvals;
    const confirmations = yield* Confirmations;
    const secrets = yield* Secrets;
    return handlers.handleAll({
      requests: () => Effect.flatMap(admin, grants.requests),
      decideRequest: Effect.fn("http.decide_request")(function* ({ params, payload }) {
        const by = yield* admin;
        const { organizationId, userId, actor } = by;
        const { decision, ...options } = payload;
        if (decision === "approve") {
          const { capability, agentName, constraints, expiresInMinutes, reason } = yield* firstOr(
            (yield* grants.requests({ organizationId })).filter(({ id }) => id === params.id),
            new NotFound({
              message:
                "Somebody answered this request, or the agent changed it. Load the list again.",
            }),
          );
          yield* confirmations.confirm({
            by,
            action: "request.approve",
            target: capability,
            detail: { agent: agentName, reason, constraints, expiresInMinutes, ...options },
            request: { ...params, ...payload },
          });
        }
        yield* grants.decide({
          organizationId,
          requestId: params.id,
          decision,
          options,
          userId,
          actor,
        });
      }),
      approvals: ({ query }) =>
        Effect.flatMap(admin, ({ organizationId }) =>
          approvals.list({ organizationId, pending: query.status !== "all" }),
        ),
      approval: Effect.fn("http.get_approval")(function* ({ params }) {
        const { organizationId } = yield* admin;
        const { grantId: _, ...approval } = yield* approvals.get({
          organizationId,
          approvalId: params.id,
        });
        return approval;
      }),
      decideApproval: Effect.fn("http.decide_approval")(function* ({ params, payload }) {
        const by = yield* admin;
        const { organizationId, userId, actor } = by;
        const target = { organizationId, approvalId: params.id };
        const open = yield* approvals.get(target);
        const { agentId, agentName, capability, grantId } = open;
        if (payload.decision === "approve") {
          if (open.status !== "pending") {
            return yield* new NotFound({
              message: "This request was answered already or expired",
            });
          }
          const redact = redactor(yield* secrets.seenBy({ organizationId, agentId }));
          yield* confirmations.confirm({
            by,
            action: "approval.approve",
            target: capability,
            detail: {
              agent: agentName,
              arguments: mapStrings(open.arguments, redact),
              allowForMinutes: payload.allowForMinutes,
            },
            request: { ...params, ...payload },
          });
        }
        const decided = yield* approvals.decide({
          ...target,
          decision: payload.decision,
          reason: payload.reason,
          userId,
          actor,
        });
        if (payload.decision === "approve" && payload.allowForMinutes !== undefined) {
          // The temporary grant must not allow more than the grant that asked.
          const asked = (yield* grants.list({ agentId })).find(({ id }) => id === grantId);
          if (asked?.status === "active") {
            const left = asked.expiresAt
              ? Math.ceil((Date.parse(asked.expiresAt) - (yield* Clock.currentTimeMillis)) / 60_000)
              : Infinity;
            yield* grants.add({
              organizationId,
              agentId,
              agentName,
              grant: {
                capability,
                approval: "auto",
                expiresInMinutes: Math.min(payload.allowForMinutes, left),
                reason: "Allowed for a while with an approval",
                ...(asked.constraints ? { constraints: asked.constraints } : {}),
              },
              userId,
              actor,
            });
          }
        }
        return decided;
      }),
    });
  }),
);
