import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { Forbidden, NotFound, type Unavailable } from "../api/errors.ts";
import type { Approval, ApprovalStatus } from "../api/schema.ts";
import { canonicalJson } from "../core/json.ts";
import { hash, Keyring } from "../core/keyring.ts";
import {
  firstOr,
  isoDate,
  isoDateOrNull,
  lockAgent,
  newId,
  onlyRow,
  orUnavailable,
} from "../db/helpers.ts";
import { type Actor, Audit } from "./audit.ts";
import { agentActor, type AgentIdentity } from "./agents.ts";

const READABLE_CHARACTERS = 50_000;
const OPEN_MINUTES = 60;
/** How long an approved call may still be made. */
const APPROVED_MINUTES = 60;

interface ApprovalRow {
  readonly id: string;
  readonly org_id: string;
  readonly agent_id: string;
  readonly agent_name: string;
  readonly grant_id: string;
  readonly capability: string;
  readonly arguments: string;
  readonly status: ApprovalStatus;
  readonly decided_by_name: string | null;
  readonly reason: string | null;
  readonly created_at: Date;
  readonly decided_at: Date | null;
  readonly expires_at: Date;
}

export interface CallToApprove {
  readonly agent: AgentIdentity;
  readonly grantId: string;
  readonly capability: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /**
   * Names one call of one execution, or the agent that gets access, so that an approval can't
   * serve another one.
   */
  readonly callRef: string;
}

export type ApprovalCheck =
  /** The approval is spent now, and this call may go ahead. */
  { readonly approved: true } | { readonly approved: false; readonly approvalId: string };

const statusOf = (row: Pick<ApprovalRow, "status" | "expires_at">, now: number): ApprovalStatus => {
  const isOpen = row.status === "pending" || row.status === "approved";
  return isOpen && row.expires_at.getTime() <= now ? "expired" : row.status;
};

/** Decisions of a person about single calls. */
export class Approvals extends Context.Service<
  Approvals,
  {
    /** Spends an approval for exactly this call, or opens a request for one. */
    readonly check: (call: CallToApprove) => Effect.Effect<ApprovalCheck, Forbidden | Unavailable>;
    /** Waits until somebody answers, or until the time is over. */
    readonly wait: (input: {
      readonly approvalId: string;
      readonly milliseconds: number;
    }) => Effect.Effect<ApprovalStatus, Unavailable>;
    readonly status: (input: {
      readonly approvalId: string;
      readonly agentId: string;
    }) => Effect.Effect<ApprovalStatus, NotFound | Unavailable>;
    readonly list: (input: {
      readonly organizationId: string;
      readonly pending: boolean;
    }) => Effect.Effect<ReadonlyArray<Approval>, Unavailable>;
    readonly get: (input: {
      readonly organizationId: string;
      readonly approvalId: string;
    }) => Effect.Effect<Approval & { readonly grantId: string }, NotFound | Unavailable>;
    readonly decide: (input: {
      readonly organizationId: string;
      readonly approvalId: string;
      readonly decision: "approve" | "deny";
      readonly reason: string | undefined;
      readonly userId: string;
      readonly actor: Actor;
    }) => Effect.Effect<Approval, NotFound | Unavailable>;
  }
>()("access-layer/Approvals") {
  static readonly make = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const audit = yield* Audit;
    const keyring = yield* Keyring;

    const select = sql`select p.*, a.name as agent_name, u.name as decided_by_name
      from al_approval p join agent a on a.id = p.agent_id
      left join "user" u on u.id = p.decided_by`;

    const toApproval = Effect.fn("approvals.read")(function* (row: ApprovalRow) {
      const now = yield* Clock.currentTimeMillis;
      const args = yield* keyring.decrypt({
        value: row.arguments,
        context: `approval/${row.id}`,
      });
      return {
        id: row.id,
        agentId: row.agent_id,
        agentName: row.agent_name,
        grantId: row.grant_id,
        capability: row.capability,
        arguments: JSON.parse(args),
        status: statusOf(row, now),
        decidedBy: row.decided_by_name,
        reason: row.reason,
        createdAt: isoDate(row.created_at),
        decidedAt: isoDateOrNull(row.decided_at),
        expiresAt: isoDate(row.expires_at),
      };
    }, orUnavailable("Reading the approval"));

    const noApproval = new NotFound({ message: "There is no such approval" });

    const readStatus = Effect.fn("approvals.read_status")(function* (approvalId: string) {
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* sql<Pick<ApprovalRow, "status" | "agent_id" | "expires_at">>`
        select status, agent_id, expires_at from al_approval where id = ${approvalId}`;
      return rows.map((row) => ({ agentId: row.agent_id, status: statusOf(row, now) }));
    }, orUnavailable("Reading the approval"));

    const get: Approvals["Service"]["get"] = Effect.fn("approvals.get")(function* (input) {
      const rows = yield* sql<ApprovalRow>`${select} where p.id = ${input.approvalId}
        and p.org_id = ${input.organizationId}`.pipe(orUnavailable("Reading the approval"));
      return yield* toApproval(yield* firstOr(rows, noApproval));
    });

    /** Opens a request, or returns the open one of the same call. */
    const ask = Effect.fn("approvals.ask")(function* (call: CallToApprove, argsHash: string) {
      const { agent, capability, callRef } = call;
      const now = yield* Clock.currentTimeMillis;
      const id = newId("apr");
      const encrypted = yield* keyring.encrypt({
        value: JSON.stringify(call.arguments),
        context: `approval/${id}`,
      });
      // The update without a change returns the open request, also when it was approved just now.
      const request = yield* sql<{ id: string }>`insert into al_approval
        (id, org_id, agent_id, grant_id, capability, args_hash, call_ref, arguments, created_at,
          expires_at)
        values (${id}, ${agent.organizationId}, ${agent.agentId}, ${call.grantId}, ${capability},
          ${argsHash}, ${callRef}, ${encrypted}, ${new Date(now)},
          ${new Date(now + OPEN_MINUTES * 60_000)})
        on conflict (agent_id, capability, args_hash, call_ref)
          where status in ('pending', 'approved') do update set status = al_approval.status
        returning id`.pipe(Effect.flatMap(onlyRow), orUnavailable("Asking for approval"));
      if (request.id === id) {
        yield* audit.record({
          organizationId: agent.organizationId,
          actor: agentActor(agent),
          action: "approval.request",
          target: capability,
          outcome: "pending",
          detail: { approvalId: id },
        });
      }
      return { approved: false as const, approvalId: request.id };
    });

    const tooLong = ({ agent, capability }: CallToApprove, characters: number) =>
      audit
        .record({
          organizationId: agent.organizationId,
          actor: agentActor(agent),
          action: "tool.call",
          target: capability,
          outcome: "denied",
          detail: { characters },
        })
        .pipe(
          Effect.andThen(
            Effect.fail(
              new Forbidden({
                message: `A person has to approve this call, and nobody can read arguments of ${characters} characters. Send at most ${READABLE_CHARACTERS}.`,
              }),
            ),
          ),
        );

    const checkReadable = Effect.fnUntraced(function* (call: CallToApprove) {
      // A person can answer at this moment. The call sees all of that answer, or nothing of it.
      yield* lockAgent(sql, sql`${call.agent.agentId}`).pipe(orUnavailable("Using the approval"));
      const at = new Date(yield* Clock.currentTimeMillis);
      const argsHash = yield* hash(canonicalJson(call.arguments));
      const same = sql`agent_id = ${call.agent.agentId} and capability = ${call.capability}
        and args_hash = ${argsHash} and call_ref = ${call.callRef}`;

      const spent = yield* sql<{ id: string }>`update al_approval set status = 'used'
        where ${same} and status = 'approved' and expires_at > ${at} returning id`.pipe(
        orUnavailable("Using the approval"),
      );
      if (spent.length > 0) return { approved: true as const };

      yield* sql`update al_approval set status = 'expired'
        where ${same} and status in ('pending', 'approved') and expires_at <= ${at}`.pipe(
        orUnavailable("Closing old approvals"),
      );
      // A refusal holds for as long as the request would have been open.
      const [denied] = yield* sql<{ reason: string | null }>`select reason from al_approval
        where ${same} and status = 'denied' and expires_at > ${at}
        order by created_at desc limit 1`.pipe(orUnavailable("Reading the approval"));
      return yield* denied
        ? Effect.fail(
            new Forbidden({
              message: denied.reason
                ? `This call was denied: ${denied.reason}`
                : "This call was denied",
            }),
          )
        : ask(call, argsHash);
    }, audit.together);

    return Approvals.of({
      get,
      check: Effect.fn("approvals.check")((call) => {
        const { length } = JSON.stringify(call.arguments);
        return length > READABLE_CHARACTERS ? tooLong(call, length) : checkReadable(call);
      }),
      wait: Effect.fn("approvals.wait")(function* ({ approvalId, milliseconds }) {
        const deadline = (yield* Clock.currentTimeMillis) + milliseconds;
        for (;;) {
          const { status } = yield* Effect.flatMap(readStatus(approvalId), onlyRow);
          if (status !== "pending" || (yield* Clock.currentTimeMillis) >= deadline) return status;
          yield* Effect.sleep("1 second");
        }
      }),
      status: Effect.fn("approvals.status")(function* ({ approvalId, agentId }) {
        const own = (yield* readStatus(approvalId)).filter((found) => found.agentId === agentId);
        const { status } = yield* firstOr(own, noApproval);
        return status;
      }),
      list: Effect.fn("approvals.list")(function* ({ organizationId, pending }) {
        const now = new Date(yield* Clock.currentTimeMillis);
        const rows = yield* sql<ApprovalRow>`${select} where ${sql.and([
          sql`p.org_id = ${organizationId}`,
          ...(pending ? [sql`p.status = 'pending'`, sql`p.expires_at > ${now}`] : []),
        ])} order by p.created_at desc limit 100`.pipe(orUnavailable("Reading the approvals"));
        return yield* Effect.forEach(rows, (row) => toApproval(row));
      }),
      decide: Effect.fn("approvals.decide")(function* (input) {
        yield* lockAgent(
          sql,
          sql`(select agent_id from al_approval where id = ${input.approvalId})`,
        ).pipe(orUnavailable("Saving the decision"));
        const now = yield* Clock.currentTimeMillis;
        const approve = input.decision === "approve";
        const answered = yield* sql<{ id: string }>`update al_approval set
          status = ${approve ? "approved" : "denied"}, decided_by = ${input.userId},
          reason = ${input.reason ?? null}, decided_at = ${new Date(now)},
          expires_at = ${new Date(now + APPROVED_MINUTES * 60_000)}
          where id = ${input.approvalId} and org_id = ${input.organizationId}
            and status = 'pending' and expires_at > ${new Date(now)} returning id`.pipe(
          orUnavailable("Saving the decision"),
        );
        yield* firstOr(
          answered,
          new NotFound({ message: "This request was answered already or expired" }),
        );
        const approval = yield* get(input);
        yield* audit.record({
          organizationId: input.organizationId,
          actor: input.actor,
          action: approve ? "approval.approve" : "approval.deny",
          target: approval.capability,
          detail: {
            approvalId: approval.id,
            agentId: approval.agentId,
            agent: approval.agentName,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          },
        });
        return approval;
      }, audit.together),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
