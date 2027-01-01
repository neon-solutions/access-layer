import type { AuditEvent } from "../adapters/contracts.ts";

export interface AuditRow {
  readonly org_id: string;
  readonly seq: number;
  readonly at: Date;
  readonly actor_type: AuditEvent["actorType"];
  readonly actor_id: string | null;
  readonly actor_name: string;
  readonly action: string;
  readonly target: string;
  readonly outcome: AuditEvent["outcome"];
  readonly detail: Record<string, unknown>;
  readonly hash: string;
}

export const toEntry = (row: AuditRow) => ({
  seq: Number(row.seq),
  at: row.at.toISOString(),
  actorType: row.actor_type,
  actorId: row.actor_id,
  actorName: row.actor_name,
  action: row.action,
  target: row.target,
  outcome: row.outcome,
  detail: row.detail,
  hash: row.hash,
});
