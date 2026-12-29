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

/** Whether a constraint allows a value. It is built once for many values. */
const checkOf = (constraint: ConstraintValue): ((actual: unknown) => boolean) => {
  if (typeof constraint !== "object") return (actual) => actual === constraint;
  const { eq, min, max } = constraint;
  const among = constraint.in && new Set<unknown>(constraint.in);
  const except = constraint.not_in && new Set<unknown>(constraint.not_in);
  return (actual) =>
    (eq === undefined || actual === eq) &&
    (min === undefined || (typeof actual === "number" && actual >= min)) &&
    (max === undefined || (typeof actual === "number" && actual <= max)) &&
    (among === undefined || among.has(actual)) &&
    // An absent argument can make the server use a default that `not_in` excludes.
    (except === undefined || (actual !== undefined && !except.has(actual)));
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
    ([key, constraint]) => !checkOf(constraint)(Object.hasOwn(args, key) ? args[key] : undefined),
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

/** The time grows with every combination of limits, so a longer comparison ends early. */
const MAX_STEPS = 1000;

/**
 * Whether there is a call that this grant allows and none of the newer ones. `true` when it would
 * take too long to find out.
 */
const decidesCalls = (grant: GrantRule, newer: ReadonlyArray<GrantRule>) => {
  const limitsOf = ({ constraints }: GrantRule) => Object.entries(constraints ?? {});
  const all = Map.groupBy([grant, ...newer].flatMap(limitsOf), ([name]) => name);
  /** For each argument, the values that are left. */
  const allowed = new Map<string, ReadonlyArray<unknown>>();
  for (const [name, limits] of all) {
    const own = limitsOf(grant).flatMap(([key, limit]) => (key === name ? [checkOf(limit)] : []));
    allowed.set(
      name,
      examplesFor(limits.map(([, limit]) => limit)).filter((value) =>
        own.every((check) => check(value)),
      ),
    );
  }
  let steps = MAX_STEPS;
  type Checks = ReadonlyArray<readonly [string, (value: unknown) => boolean]>;
  /** A call gets past a grant when one of its arguments is outside of the limits. */
  const getsPast = (left: typeof allowed, [next, ...others]: ReadonlyArray<Checks>): boolean => {
    if (!next || steps === 0) return true;
    steps -= 1;
    return next.some(([name, check]) => {
      const outside = (left.get(name) ?? []).filter((value) => !check(value));
      return outside.length > 0 && getsPast(new Map(left).set(name, outside), others);
    });
  };
  const valuesOf = (name: string) => allowed.get(name) ?? [];
  const grants = newer
    .map((each) => limitsOf(each).map(([name, limit]) => [name, checkOf(limit)] as const))
    // Only grants that share calls with this one count, and only limits that keep some of them out.
    .filter((limits) => limits.every(([name, check]) => valuesOf(name).some(check)))
    .map((limits) => limits.filter(([name, check]) => !valuesOf(name).every(check)))
    // A grant with fewer limits allows more, so it ends more of the combinations.
    .toSorted((a, b) => a.length - b.length);
  return [...allowed.values()].every((values) => values.length > 0) && getsPast(allowed, grants);
};

/**
 * What the lists of tools and secrets say about a capability: `required` when a person approves
 * every call that is allowed, and `null` when no grant covers it.
 */
export const listedApprovals = (grants: ReadonlyArray<GrantRule>) => {
  if (grants.length === 0) return () => null;
  // All names matched by the same most-specific pattern have the same candidates.
  type Group = [GrantRule, ...GrantRule[]];
  const groups = new Map<string, Group>();
  for (const grant of grants) {
    const group = groups.get(grant.capability);
    if (group) group.push(grant);
    else groups.set(grant.capability, [grant]);
  }
  const known = new Map<string, ApprovalMode>();
  const approval = (pattern: string, group: Group) => {
    const first = group[0];
    if (group.length === 1 && first.constraints === null) return first.approval;
    const previous = known.get(pattern);
    if (previous) return previous;
    const candidates = group.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const isAutomatic = candidates.some(
      (grant, index) =>
        grant.approval === "auto" && decidesCalls(grant, candidates.slice(0, index)),
    );
    const mode = isAutomatic ? "auto" : "required";
    known.set(pattern, mode);
    return mode;
  };
  return (capability: string): ApprovalMode | null => {
    const exact = groups.get(capability);
    if (exact) return approval(capability, exact);
    // A tool name can itself contain dots. Try the longest prefix first.
    let prefix = capability;
    for (;;) {
      const dot = prefix.lastIndexOf(".");
      if (dot === -1) return null;
      prefix = prefix.slice(0, dot);
      const pattern = prefix + ".*";
      const group = groups.get(pattern);
      if (group) return approval(pattern, group);
    }
  };
};
