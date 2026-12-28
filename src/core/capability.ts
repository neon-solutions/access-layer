import { Predicate } from "effect";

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

const isOneOf = (values: ReadonlyArray<unknown>, actual: unknown) => values.includes(actual);

const satisfies = (constraint: ConstraintValue, actual: unknown) => {
  if (typeof constraint !== "object") return actual === constraint;
  const { eq, min, max, in: among, not_in: except } = constraint;
  return (
    (eq === undefined || actual === eq) &&
    (min === undefined || (typeof actual === "number" && actual >= min)) &&
    (max === undefined || (typeof actual === "number" && actual <= max)) &&
    (among === undefined || isOneOf(among, actual)) &&
    // An absent argument can make the server use a default that `not_in` excludes.
    (except === undefined || (actual !== undefined && !isOneOf(except, actual)))
  );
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
 * The grants that count for a capability, from the newest to the oldest. The most specific ones
 * replace the wider ones, so `tools.github.*` can be automatic while `tools.github.delete_repo`
 * needs approval.
 */
const deciding = (grants: ReadonlyArray<GrantRule>, capability: string) => {
  const matching = grants.filter((grant) => covers(grant.capability, capability));
  // A wildcard can be as long as the capability itself, such as `tools.x.*` and `tools.x.y`.
  const specificity = (grant: GrantRule) =>
    isWildcard(grant.capability) ? grant.capability.length : Infinity;
  const highest = Math.max(...matching.map(specificity));
  return matching
    .filter((grant) => specificity(grant) === highest)
    .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
};

/**
 * Decides one call. The newest of the grants that count whose constraints allow the arguments
 * wins, and everything that no grant covers is denied.
 */
export const decide = (
  grants: ReadonlyArray<GrantRule>,
  capability: string,
  args: Readonly<Record<string, unknown>> = {},
): Decision => {
  const candidates = deciding(grants, capability);
  const grant = candidates.find(({ constraints }) => violations(constraints, args).length === 0);
  if (grant) return { allowed: true, grant };
  return { allowed: false, violated: violations(candidates[0]?.constraints ?? null, args) };
};

/** One value for each way in which these constraints can treat an argument. */
const examplesFor = (constraints: ReadonlyArray<ConstraintValue>): ReadonlyArray<unknown> => {
  const named = constraints.flatMap((constraint) =>
    typeof constraint === "object"
      ? [
          constraint.eq,
          constraint.min,
          constraint.max,
          ...(constraint.in ?? []),
          ...(constraint.not_in ?? []),
        ]
      : [constraint],
  );
  const numbers = [
    -Infinity,
    ...named.filter(Predicate.isNumber).toSorted((a, b) => a - b),
    Infinity,
  ];
  const between = numbers
    .slice(1)
    .map((number, index) => number / 2 + (numbers[index] ?? number) / 2);
  // No constraint names an object, so it stands for every other value.
  return [...new Set([...named, ...numbers, ...between, {}, undefined])];
};

/** Whether the newer grant allows every call that the older one allows. */
const includes = (newer: GrantRule, older: GrantRule) => {
  const limits = Object.entries(older.constraints ?? {});
  return Object.entries(newer.constraints ?? {}).every(([key, constraint]) => {
    const own = limits.filter(([name]) => name === key).map(([, limit]) => limit);
    return examplesFor([constraint, ...own])
      .filter((example) => own.every((limit) => satisfies(limit, example)))
      .every((example) => satisfies(constraint, example));
  });
};

/**
 * What the lists of tools and secrets say: `required` when a person approves every call that is
 * allowed, and `null` when no grant covers the capability.
 */
export const listedApproval = (
  grants: ReadonlyArray<GrantRule>,
  capability: string,
): ApprovalMode | null => {
  const candidates = deciding(grants, capability);
  if (candidates.length === 0) return null;
  // A grant never decides when a newer one allows all of its calls. Several newer ones can do that
  // together too, but then the lists only leave out that a person approves every call.
  const isAutomatic = candidates.some(
    (grant, index) =>
      grant.approval === "auto" &&
      !candidates.slice(0, index).some((newer) => includes(newer, grant)),
  );
  return isAutomatic ? "auto" : "required";
};
