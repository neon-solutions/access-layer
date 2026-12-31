import type { Grant } from "../api/schema.ts";
import { covers, isWildcard } from "./capability.ts";

type OwnGrant = Pick<Grant, "capability" | "approval" | "constraints" | "expiresAt">;

/**
 * Until when an agent can pass a capability on, in milliseconds, or `undefined` when it cannot.
 * It needs the access itself, and no grant for a part of it that asks a person or limits the
 * arguments. Without this rule, an agent could get around its own limits through another agent.
 */
export const passOnUntil = (
  own: ReadonlyArray<OwnGrant>,
  capability: string,
): number | undefined => {
  const covering = own.filter((grant) => covers(grant.capability, capability));
  // The most specific grants decide, as they do for a call.
  const specificity = (grant: OwnGrant) =>
    isWildcard(grant.capability) ? grant.capability.length : Infinity;
  const highest = Math.max(...covering.map(specificity));
  const deciding = covering.filter((grant) => specificity(grant) === highest);
  const parts = own.filter((grant) => covers(capability, grant.capability));
  const isFree = [...deciding, ...parts].every(
    ({ approval, constraints }) => approval === "auto" && constraints === null,
  );
  if (deciding.length === 0 || !isFree) return undefined;
  return Math.max(
    ...deciding.map(({ expiresAt }) => (expiresAt === null ? Infinity : Date.parse(expiresAt))),
  );
};
