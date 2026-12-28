import type { ApprovalMode, Constraints } from "../api/schema.ts";

/**
 * What an agent may do. A capability is `secrets.read.<project>.<NAME>`,
 * `secrets.write.<project>.<NAME>` or `tools.<server>.<tool>`. A grant can end in `*`:
 * `secrets.read.billing.*` covers one project and `secrets.read.*` covers all of them.
 */
export const secretCapability = (access: "read" | "write", project: string, name: string) =>
  `secrets.${access}.${project}.${name}`;

export const toolCapability = (server: string, tool: string) => `tools.${server}.${tool}`;

export const isWildcard = (capability: string) => capability.endsWith(".*");

/** Whether a granted capability includes the requested one, which can be a wildcard itself. */
export const covers = (granted: string, requested: string) =>
  granted === requested || (isWildcard(granted) && requested.startsWith(granted.slice(0, -1)));

type ConstraintValue = Constraints[string];

const satisfies = (constraint: ConstraintValue, actual: unknown) => {
  if (typeof constraint !== "object") return actual === constraint;
  if (constraint.eq !== undefined && actual !== constraint.eq) return false;
  if (constraint.min !== undefined && !(typeof actual === "number" && actual >= constraint.min)) {
    return false;
  }
  if (constraint.max !== undefined && !(typeof actual === "number" && actual <= constraint.max)) {
    return false;
  }
  if (constraint.in && !constraint.in.some((value) => value === actual)) return false;
  // An absent argument can make the server use a default that `not_in` excludes.
  if (constraint.not_in) {
    return actual !== undefined && !constraint.not_in.some((value) => value === actual);
  }
  return true;
};

/** Such as `repo: one of "acme/api", "acme/web"`, for the message to the agent. */
export const describeConstraint = (argument: string, constraint: ConstraintValue) => {
  if (typeof constraint !== "object") return `${argument}: ${JSON.stringify(constraint)}`;
  const list = (values: ReadonlyArray<unknown>) =>
    values.map((value) => JSON.stringify(value)).join(", ");
  const rules = [
    ...(constraint.eq === undefined ? [] : [JSON.stringify(constraint.eq)]),
    ...(constraint.in ? [`one of ${list(constraint.in)}`] : []),
    ...(constraint.not_in ? [`none of ${list(constraint.not_in)}`] : []),
    ...(constraint.min === undefined ? [] : [`at least ${constraint.min}`]),
    ...(constraint.max === undefined ? [] : [`at most ${constraint.max}`]),
  ];
  return `${argument}: ${rules.join(" and ")}`;
};

/** The constraints that these arguments break. */
export const violations = (
  constraints: Constraints | null,
  args: Readonly<Record<string, unknown>>,
) =>
  Object.entries(constraints ?? {}).filter(
    ([key, constraint]) => !satisfies(constraint, Object.hasOwn(args, key) ? args[key] : undefined),
  );

export interface GrantRule {
  readonly id: string;
  readonly capability: string;
  readonly approval: ApprovalMode;
  readonly constraints: Constraints | null;
  readonly createdAt: Date;
}

export type Decision =
  | { readonly allowed: true; readonly grant: GrantRule }
  | { readonly allowed: false; readonly violated: ReturnType<typeof violations> };

/**
 * Decides one call. Everything that no grant covers is denied. The most specific grant replaces
 * the wider ones, so `tools.github.*` can be automatic while `tools.github.delete_repo` needs
 * approval. Among equally specific grants, the newest whose constraints allow the arguments wins.
 */
export const decide = (
  grants: ReadonlyArray<GrantRule>,
  capability: string,
  args: Readonly<Record<string, unknown>> = {},
): Decision => {
  const matching = grants.filter((grant) => covers(grant.capability, capability));
  const longest = Math.max(...matching.map((grant) => grant.capability.length));
  const exact = matching.filter((grant) => grant.capability === capability);
  const candidates = (
    exact.length > 0 ? exact : matching.filter((grant) => grant.capability.length === longest)
  ).toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const grant = candidates.find(
    (candidate) => violations(candidate.constraints, args).length === 0,
  );
  if (grant) return { allowed: true, grant };
  return {
    allowed: false,
    violated: candidates[0] ? violations(candidates[0].constraints, args) : [],
  };
};
