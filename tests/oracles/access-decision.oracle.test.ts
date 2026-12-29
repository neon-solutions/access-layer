/*
This oracle owns the decision about one call of an agent. It owns `src/core/capability.ts`.

```ts
decide([auto("tools.github.*"), required("tools.github.issue_write")], "tools.github.issue_write")
// → { allowed: true, grant: required("tools.github.issue_write") }
decide([{ ...auto("tools.github.issue_write"), constraints: { repo: { in: ["api"] } } }], "tools.github.issue_write", { repo: "web" })
// → { allowed: false, violated: [["repo", { in: ["api"] }]] }
listedApprovals([auto("tools.github.issue_write", { repo: "api" }), required("tools.github.issue_write")])("tools.github.issue_write")
// → "auto", because a person does not approve every call
```

An agent holds several grants at once: a lasting one for a whole server, one for a single tool with
limits on its arguments, and a temporary one on top. Which of them counts for this call?

The laws:

- "decision": For every set of grants and every call, only the most specific grants count. The
  newest of them that allows the arguments decides, and without one the call is refused. README,
  "Access".
- "constraints": For every constraint and argument, the grant allows the call exactly when the
  argument satisfies every operator. README, "Access". An absent argument satisfies none of them.
- "listed approval": For every set of grants, the list of tools says that a person approves a tool
  exactly when a person would approve every call that is allowed. The `search` tool: "(A person
  approves every call.)".
- "described constraint": For every constraint, the message about a refused call has the argument
  and each operator with its values, such as `repo: one of "api", "web"`. README, "Access".

The model never sees a capability as text. A grant is a kind, a group and a name, where the later
ones can be missing. The model lists the calls each grant can decide, taking the newest grants
first. Every argument has a representative for each named value, each interval between numbers,
an unnamed value and an absent argument. A grant for a single point can change the answer even
when the newer grants include both ends of a range.
*/
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import * as fc from "fast-check";

import {
  decide,
  describeConstraint,
  listedApprovals,
  secretCapability,
  toolCapability,
} from "../../src/core/capability.ts";
import { attempt, byCheckpoint } from "./support.ts";

type Primitive = string | number | boolean;
interface Rules {
  readonly eq?: Primitive;
  readonly min?: number;
  readonly max?: number;
  readonly in?: ReadonlyArray<Primitive>;
  readonly not_in?: ReadonlyArray<Primitive>;
}
type Constraint = Primitive | Rules;

const KINDS = ["secrets.read", "secrets.write", "tools"] as const;
// One name starts with the other one, a tool name can have a dot, and `K` is as long as `*`.
const GROUPS = ["billing", "billing-eu"] as const;
const NAMES = ["K", "KEY", "KEY.2"] as const;

interface Target {
  readonly kind: (typeof KINDS)[number];
  readonly group: (typeof GROUPS)[number];
  readonly name: (typeof NAMES)[number];
}
interface PlannedGrant {
  readonly target: Target;
  /** `all` is every group, `group` is one of them, and `one` is a single name. */
  readonly reach: "all" | "group" | "one";
  readonly approval: "auto" | "required";
  readonly constraints: Readonly<Record<string, Constraint>> | null;
}
interface Plan {
  /** From the oldest to the newest. */
  readonly grants: ReadonlyArray<PlannedGrant>;
  /** How the storage orders them, which means nothing. */
  readonly reversed: boolean;
  readonly call: Target;
  readonly args: Readonly<Record<string, Primitive | null | ReadonlyArray<string>>>;
}

const primitive = fc.constantFrom<Primitive>("api", "web", "1", 1, 2, 3, true, false);
const some = fc.array(primitive, { maxLength: 3 });
const rules: fc.Arbitrary<Rules> = fc.record(
  { eq: primitive, min: fc.constantFrom(1, 2), max: fc.constantFrom(2, 3), in: some, not_in: some },
  { requiredKeys: [] },
);
// `toString` is on every object, so an absent one must not look like an argument.
const argument = fc.constantFrom("repo", "count", "toString");
/** Mostly the first one, so that several grants meet in one call. */
const mostly = <T>(values: readonly [T, ...ReadonlyArray<T>]) =>
  fc.oneof(
    { weight: 3, arbitrary: fc.constantFrom(values[0]) },
    { weight: 1, arbitrary: fc.constantFrom(...values) },
  );
const target = fc.record({ kind: mostly(KINDS), group: mostly(GROUPS), name: mostly(NAMES) });
const constraints = fc.option(
  fc.dictionary(argument, fc.oneof(primitive, rules), { maxKeys: 2, noNullPrototype: true }),
);

const planArbitrary: fc.Arbitrary<Plan> = fc.record({
  grants: fc.array(
    fc.record({
      target,
      reach: fc.constantFrom("all" as const, "group" as const, "one" as const),
      approval: fc.constantFrom("auto" as const, "required" as const),
      constraints,
    }),
    { maxLength: 5 },
  ),
  reversed: fc.boolean(),
  call: target,
  args: fc.dictionary(
    argument,
    fc.oneof(
      { weight: 5, arbitrary: primitive },
      { weight: 1, arbitrary: fc.constantFrom(null) },
      { weight: 1, arbitrary: fc.array(fc.constantFrom("api"), { maxLength: 1 }) },
    ),
    { maxKeys: 3, noNullPrototype: true },
  ),
});

const REACH = { all: 0, group: 1, one: 2 } as const;

const reaches = ({ target: { kind, group, name }, reach }: PlannedGrant, call: Target) =>
  kind === call.kind &&
  (reach === "all" || (group === call.group && (reach === "group" || name === call.name)));

const allows = (constraint: Constraint, value: Plan["args"][string] | undefined): boolean => {
  if (typeof constraint !== "object") return value === constraint;
  const { eq, min, max, in: among, not_in: except } = constraint;
  const answers = [
    ...(eq === undefined ? [] : [value === eq]),
    ...(min === undefined ? [] : [typeof value === "number" && value >= min]),
    ...(max === undefined ? [] : [typeof value === "number" && value <= max]),
    ...(among === undefined ? [] : [among.some((each) => each === value)]),
    ...(except === undefined
      ? []
      : [value !== undefined && except.every((each) => each !== value)]),
  ];
  return !answers.includes(false);
};

/** Each refusal must identify the broken limit as well as the argument. */
const broken = ({ constraints: limits }: PlannedGrant, args: Plan["args"]) =>
  Object.entries(limits ?? {}).filter(
    ([name, limit]) => !allows(limit, Object.entries(args).find(([given]) => given === name)?.[1]),
  );

const isUnlimited = ({ constraints: limits }: PlannedGrant) =>
  Object.keys(limits ?? {}).length === 0;

/** The grants that count for a call, from the newest to the oldest. */
const deciding = ({ grants, call }: Plan) => {
  const reaching = grants
    .map((grant, index) => ({ ...grant, id: `g${index}` }))
    .filter((grant) => reaches(grant, call));
  const closest = Math.max(...reaching.map(({ reach }) => REACH[reach]));
  return reaching.filter(({ reach }) => REACH[reach] === closest).toReversed();
};

const capabilityOf = ({ kind, group, name }: Target) => {
  switch (kind) {
    case "tools":
      return toolCapability(group, name);
    case "secrets.read":
      return secretCapability("read", group, name);
    case "secrets.write":
      return secretCapability("write", group, name);
  }
};
const grantedOf = ({ target: of, reach }: PlannedGrant) =>
  reach === "one"
    ? `${of.kind}.${of.group}.${of.name}`
    : reach === "group"
      ? `${of.kind}.${of.group}.*`
      : `${of.kind}.*`;

const stored = ({ grants, reversed }: Plan) => {
  const rows = grants.map((grant, index) => ({
    id: `g${index}`,
    capability: grantedOf(grant),
    approval: grant.approval,
    constraints: grant.constraints,
    createdAt: new Date(1_800_000_000_000 + index),
  }));
  return reversed ? rows.toReversed() : rows;
};

const grant = (
  reach: PlannedGrant["reach"],
  approval: PlannedGrant["approval"],
  limits: PlannedGrant["constraints"] = null,
): PlannedGrant => ({
  target: { kind: "tools", group: "billing", name: "K" },
  reach,
  approval,
  constraints: limits,
});
const call: Target = { kind: "tools", group: "billing", name: "K" };
const dotted: Target = { ...call, name: "KEY.2" };
const override: PlannedGrant = { ...grant("one", "required"), target: dotted };

oracleProperty<
  Plan,
  { readonly decision: string; readonly violated: ReadonlyArray<readonly [string, Constraint]> }
>({
  id: "access/decision",
  owns: ["src/core/capability.ts"],
  law: {
    statement:
      "For every set of grants and every call, only the most specific grants that include the call count. The newest of them whose constraints allow the arguments decides. Without one the call is refused, and the answer names the arguments that the newest one does not allow.",
    authority: 'README.md, "Access": "The most specific grant decides a call."',
    limits:
      "Two grants from the same millisecond have no order. Constraints on nested arguments do not exist.",
  },
  histories: {
    arbitrary: planArbitrary,
    runs: 300,
    fixedSeeds: [1],
    states: [
      "specific beats wide",
      "newest is refused, older allows",
      "only the wide one allows",
      "nothing reaches",
      "absent argument",
      "several violations",
    ],
    constructed: [
      {
        name: "a newer wide grant does not replace a specific one",
        enters: ["specific beats wide"],
        build: (): Plan => ({
          grants: [grant("one", "required"), grant("group", "auto"), grant("all", "auto")],
          reversed: false,
          call,
          args: {},
        }),
      },
      {
        name: "a dotted tool has its own grant among two wildcards",
        enters: ["specific beats wide"],
        build: (): Plan => ({
          grants: [override, grant("group", "auto"), grant("all", "auto")],
          reversed: true,
          call: dotted,
          args: {},
        }),
      },
      {
        name: "the newest refusal gives both limits even when the older one fails differently",
        enters: ["several violations"],
        build: (): Plan => ({
          grants: [
            grant("one", "auto", { repo: "api" }),
            grant("one", "required", { count: { min: 2 }, repo: { in: ["api", "api"] } }),
          ],
          reversed: false,
          call,
          args: { repo: "web", count: "1" },
        }),
      },
      {
        name: "an older grant allows what the newest does not",
        enters: ["newest is refused, older allows"],
        build: (): Plan => ({
          grants: [grant("one", "auto"), grant("one", "required", { repo: "api" })],
          reversed: true,
          call,
          args: { repo: "web" },
        }),
      },
      {
        name: "a wide grant does not help a specific one with limits",
        enters: ["only the wide one allows"],
        build: (): Plan => ({
          grants: [grant("group", "auto"), grant("one", "auto", { repo: "api" })],
          reversed: false,
          call,
          args: { repo: "web" },
        }),
      },
      {
        name: "a group whose name only starts the same",
        enters: ["nothing reaches"],
        build: (): Plan => ({
          grants: [grant("group", "auto")],
          reversed: false,
          call: { ...call, group: "billing-eu" },
          args: {},
        }),
      },
      {
        name: "an argument is missing that a value is excluded for",
        enters: ["absent argument"],
        build: (): Plan => ({
          grants: [grant("one", "auto", { repo: { not_in: ["api"] } })],
          reversed: false,
          call,
          args: {},
        }),
      },
    ],
  },
  reached: (plan) => {
    const { grants, args } = plan;
    const reaching = grants.filter((each) => reaches(each, plan.call));
    const candidates = deciding(plan);
    const allowed = candidates.filter((each) => broken(each, args).length === 0);
    const wider = reaching.filter(({ reach }) => reach !== candidates[0]?.reach);
    return [
      ...(wider.length > 0 && allowed.length > 0 ? ["specific beats wide"] : []),
      ...(allowed.length > 0 && allowed[0] !== candidates[0]
        ? ["newest is refused, older allows"]
        : []),
      ...(allowed.length === 0 && wider.some((each) => broken(each, args).length === 0)
        ? ["only the wide one allows"]
        : []),
      ...(grants.length > 0 && reaching.length === 0 ? ["nothing reaches"] : []),
      ...(allowed.length === 0 && candidates[0] && broken(candidates[0], args).length > 1
        ? ["several violations"]
        : []),
      ...(candidates.some(({ constraints: limits }) =>
        Object.keys(limits ?? {}).some((name) => !Object.hasOwn(args, name)),
      )
        ? ["absent argument"]
        : []),
    ];
  },
  model: (plan) => {
    const candidates = deciding(plan);
    const winner = candidates.find((each) => broken(each, plan.args).length === 0);
    return {
      decision: winner?.id ?? "refused",
      violated: winner || !candidates[0] ? [] : broken(candidates[0], plan.args),
    };
  },
  driver: (plan, observe) => {
    attempt(observe, () => {
      const decision = decide(stored(plan), capabilityOf(plan.call), plan.args);
      observe("allowed", decision.allowed);
      observe("decision", decision.allowed ? decision.grant.id : "refused");
      observe("violated", decision.allowed ? [] : decision.violated);
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "decision", seen.get("error"), undefined) ??
      differs("allowed", "decision", seen.get("allowed"), expected.decision !== "refused") ??
      differs("decision", "decision", seen.get("decision"), expected.decision) ??
      differs("violated", "decision", seen.get("violated"), expected.violated) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a refusal names the right arguments with the wrong limits",
      law: "decision",
      history: {
        constructed:
          "the newest refusal gives both limits even when the older one fails differently",
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "violated"
            ? {
                ...entry,
                value: [
                  ["count", { min: 1 }],
                  ["repo", "api"],
                ],
              }
            : entry,
        ),
    },
    {
      name: "the wide grant decides",
      law: "decision",
      history: { constructed: "a newer wide grant does not replace a specific one" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "decision" ? { ...entry, value: "g2" } : entry)),
    },
  ],
});

/** `absent` stands for a call without the argument. */
type Value = Plan["args"][string];

oracleProperty<{ readonly constraint: Constraint; readonly value: Value }, boolean>({
  id: "access/constraints",
  owns: ["src/core/capability.ts"],
  law: {
    statement:
      "For every constraint and argument, a grant allows the call exactly when the argument satisfies every operator. An absent argument satisfies none.",
    authority:
      'README.md, "Access": "An argument that the call leaves out breaks every limit on it."',
    limits:
      "An object of operators without any operator is not a constraint, because the API refuses it.",
  },
  histories: {
    arbitrary: fc.record({
      constraint: fc.oneof(
        primitive,
        rules.filter((each) => Object.keys(each).length > 0),
      ),
      value: fc.oneof(primitive, fc.constantFrom<Value>(null, "absent", 1.5)),
    }),
    runs: 300,
    fixedSeeds: [1],
    states: ["absent", "at the minimum", "at the maximum", "every operator holds"],
    constructed: [
      {
        name: "an absent argument that may not be `api`",
        enters: ["absent"],
        build: () => ({ constraint: { not_in: ["api"] }, value: "absent" }),
      },
      {
        name: "the minimum itself",
        enters: ["at the minimum"],
        build: () => ({ constraint: { min: 2 }, value: 2 }),
      },
      {
        name: "the maximum itself",
        enters: ["at the maximum"],
        build: () => ({ constraint: { max: 2 }, value: 2 }),
      },
      {
        name: "all operators hold",
        enters: ["every operator holds"],
        build: () => ({
          constraint: { eq: 2, min: 1, max: 3, in: [1, 2], not_in: [3] },
          value: 2,
        }),
      },
    ],
  },
  reached: ({ constraint, value }) => {
    const limits: Rules = typeof constraint === "object" ? constraint : {};
    return [
      ...(value === "absent" ? ["absent"] : []),
      ...(limits.min === value ? ["at the minimum"] : []),
      ...(limits.max === value ? ["at the maximum"] : []),
      ...(Object.keys(limits).length === 5 && allows(limits, value)
        ? ["every operator holds"]
        : []),
    ];
  },
  model: ({ constraint, value }) => value !== "absent" && allows(constraint, value),
  driver: ({ constraint, value }, observe) => {
    const args: Plan["args"] = value === "absent" ? {} : { repo: value };
    const limited = grant("one", "auto", { repo: constraint });
    attempt(observe, () => {
      const plan: Plan = { grants: [limited], reversed: false, call, args };
      observe("allowed", decide(stored(plan), capabilityOf(call), args).allowed);
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "constraints", seen.get("error"), undefined) ??
      differs("allowed", "constraints", seen.get("allowed"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "an absent argument that is allowed",
      law: "constraints",
      history: { constructed: "an absent argument that may not be `api`" },
      corrupt: () => [{ checkpoint: "allowed", value: true }],
    },
  ],
});

/** One value for every way in which the limits of the plans can treat an argument. */
const VALUES = [
  "api",
  "web",
  "1",
  0,
  1,
  1.5,
  2,
  2.5,
  3,
  4,
  true,
  false,
  "else",
  undefined,
] as const;
const ARGUMENTS = ["repo", "count", "toString"] as const;

/** Every call that differs for a limit, as the values of the three arguments. */
const EVERY_CALL = VALUES.flatMap((repo) =>
  VALUES.flatMap((count) => VALUES.map((toString) => [repo, count, toString] as const)),
);

/** The calls that a grant allows. */
const allowedBy = ({ constraints: limits }: PlannedGrant) => {
  const fits = ARGUMENTS.map((name) => {
    const limit = Object.entries(limits ?? {}).find(([limited]) => limited === name)?.[1];
    return new Set(VALUES.filter((value) => limit === undefined || allows(limit, value)));
  });
  return new Set(EVERY_CALL.filter((values) => values.every((value, at) => fits[at]?.has(value))));
};

const isWithin = <A>(inner: ReadonlySet<A>, outer: ReadonlySet<A>) =>
  [...inner].every((each) => outer.has(each));

/** What the list says about each of these targets. */
type Listed = ReadonlyArray<PlannedGrant["approval"] | null>;
const cells = ["api", "web"].flatMap((repo) =>
  [1, 2].map((count) => grant("one", "required", { repo, count })),
);
const grid = grant("one", "auto", { repo: { in: ["api", "web"] }, count: { in: [1, 2] } });
const askedFor = ({ call: { kind, group, name } }: Plan): ReadonlyArray<Target> => [
  { kind, group, name },
  ...GROUPS.flatMap((other) => NAMES.map((one) => ({ kind, group: other, name: one }))),
];

oracleProperty<Plan, Listed>({
  id: "access/listed-approval",
  owns: ["src/core/capability.ts"],
  law: {
    statement:
      "For every set of grants, a tool is in the list exactly when a grant includes it, and the list says that a person approves it exactly when a person would approve every call that is allowed.",
    authority: 'The answer of `search`: "(A person approves every call.)".',
    limits: "At most five grants. The property `access/many-grants` has more of them.",
  },
  histories: {
    arbitrary: planArbitrary,
    runs: 200,
    fixedSeeds: [1],
    states: [
      "newest is limited and automatic",
      "newest is limited and needs approval",
      "not listed",
      "replaced by one with the same limits",
      "replaced by one with wider limits",
      "replaced by several together",
      "all combinations need approval",
      "some combinations are automatic",
      "different tools have different modes",
    ],
    constructed: [
      {
        name: "some calls are automatic",
        enters: ["newest is limited and automatic"],
        build: (): Plan => ({
          grants: [grant("one", "required"), grant("one", "auto", { repo: "api" })],
          reversed: false,
          call,
          args: {},
        }),
      },
      {
        name: "calls without the limited argument are automatic",
        enters: ["newest is limited and needs approval"],
        build: (): Plan => ({
          grants: [grant("one", "auto"), grant("one", "required", { repo: "api" })],
          reversed: false,
          call,
          args: {},
        }),
      },
      {
        name: "a newer grant with the same limits needs approval",
        enters: ["replaced by one with the same limits"],
        build: (): Plan => ({
          grants: [
            grant("one", "auto", { repo: "api" }),
            grant("one", "required", { repo: "api" }),
          ],
          reversed: false,
          call,
          args: {},
        }),
      },
      {
        name: "a newer grant with wider limits needs approval",
        enters: ["replaced by one with wider limits"],
        build: (): Plan => ({
          grants: [
            grant("one", "auto", { count: { min: 2, max: 2 }, repo: { in: ["api"] } }),
            grant("one", "required", { count: { min: 1, max: 3 } }),
          ],
          reversed: false,
          call,
          args: {},
        }),
      },
      {
        name: "only the ends of a range need approval",
        enters: ["newest is limited and needs approval"],
        build: (): Plan => ({
          grants: [
            grant("one", "auto", { count: { min: 1, max: 3 } }),
            grant("one", "required", { count: { in: [1, 3] } }),
          ],
          reversed: false,
          call,
          args: {},
        }),
      },
      {
        name: "two newer grants together need approval",
        enters: ["replaced by several together"],
        build: (): Plan => ({
          grants: [
            grant("one", "auto", { repo: { in: ["api", "web"] } }),
            grant("one", "required", { repo: "api" }),
            grant("one", "required", { repo: "web" }),
          ],
          reversed: false,
          call,
          args: {},
        }),
      },
      {
        name: "only a fraction between adjacent integers is automatic",
        enters: ["newest is limited and needs approval"],
        build: (): Plan => ({
          grants: [
            grant("one", "auto", { count: { min: 1, max: 2 } }),
            grant("one", "required", { count: { in: [2, 1, 2] } }),
          ],
          reversed: true,
          call,
          args: {},
        }),
      },
      ...[3, 4].map((count) => ({
        name: `${count} out of four combinations need approval`,
        enters: [
          count === 4 ? "all combinations need approval" : "some combinations are automatic",
        ],
        build: (): Plan => ({
          grants: [grid, ...cells.slice(0, count)],
          reversed: true,
          call,
          args: {},
        }),
      })),
      {
        name: "only a dotted tool needs approval in its group",
        enters: ["different tools have different modes"],
        build: (): Plan => ({
          grants: [override, grant("group", "auto"), grant("all", "required")],
          reversed: false,
          call: dotted,
          args: {},
        }),
      },
      {
        name: "no grant",
        enters: ["not listed"],
        build: (): Plan => ({ grants: [], reversed: false, call, args: {} }),
      },
    ],
  },
  reached: (plan, _, listed) => {
    const candidates = deciding(plan);
    const [newest, next, oldest] = candidates;
    if (!newest) return ["not listed"];
    if (listed.includes("auto") && listed.includes("required"))
      return ["different tools have different modes"];
    if (
      candidates.length >= 4 &&
      candidates.at(-1)?.approval === "auto" &&
      candidates
        .slice(0, -1)
        .every(
          (each) =>
            each.approval === "required" && Object.keys(each.constraints ?? {}).length === 2,
        )
    ) {
      return [
        listed[0] === "required"
          ? "all combinations need approval"
          : "some combinations are automatic",
      ];
    }
    if (oldest?.approval === "auto") {
      const newer = [newest, next].flatMap((each) => (each ? [allowedBy(each)] : []));
      const calls = allowedBy(oldest);
      const together = new Set(newer.flatMap((each) => [...each]));
      if (isWithin(calls, together) && !newer.some((each) => isWithin(calls, each))) {
        return ["replaced by several together"];
      }
    }
    if (isUnlimited(newest) || !next || next.approval === newest.approval) return [];
    if (newest.approval === "required" && isWithin(allowedBy(next), allowedBy(newest))) {
      const isSame = JSON.stringify(next.constraints) === JSON.stringify(newest.constraints);
      return [`replaced by one with ${isSame ? "the same" : "wider"} limits`];
    }
    return [
      newest.approval === "auto"
        ? "newest is limited and automatic"
        : "newest is limited and needs approval",
    ];
  },
  model: (plan) => {
    const calls = new Map(plan.grants.map((each) => [each.constraints, allowedBy(each)]));
    return askedFor(plan).map((one) => {
      const candidates = deciding({ ...plan, call: one });
      if (candidates.length === 0) return null;
      const left = new Set(EVERY_CALL);
      const deciders = candidates.filter(({ constraints: limits }) => {
        const own = [...(calls.get(limits) ?? [])].filter((each) => left.delete(each));
        return own.length > 0;
      });
      return deciders.some(({ approval }) => approval === "auto") ? "auto" : "required";
    });
  },
  driver: (plan, observe) => {
    attempt(observe, () => {
      const listed = listedApprovals(stored(plan));
      observe(
        "listed",
        askedFor(plan).map((one) => listed(capabilityOf(one))),
      );
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "listed approval", seen.get("error"), undefined) ??
      differs("listed", "listed approval", seen.get("listed"), expected) ??
      pass
    );
  },
  work: { ratio: 1.1 },
  calibrations: [
    {
      name: "ignoring a remaining automatic combination",
      law: "listed approval",
      history: { constructed: "3 out of four combinations need approval" },
      corrupt: (trace) =>
        trace.map((entry) =>
          Array.isArray(entry.value)
            ? { ...entry, value: ["required", ...entry.value.slice(1)] }
            : entry,
        ),
    },
    {
      name: "a tool that looks as if a person approves every call",
      law: "listed approval",
      history: { constructed: "calls without the limited argument are automatic" },
      corrupt: (trace) =>
        trace.map((entry) =>
          Array.isArray(entry.value)
            ? { ...entry, value: ["required", ...entry.value.slice(1)] }
            : entry,
        ),
    },
    {
      name: "a replaced grant that looks as if it still decides calls",
      law: "listed approval",
      history: { constructed: "a newer grant with the same limits needs approval" },
      corrupt: (trace) =>
        trace.map((entry) =>
          Array.isArray(entry.value)
            ? { ...entry, value: ["auto", ...entry.value.slice(1)] }
            : entry,
        ),
    },
  ],
});

interface Many {
  /** Newer grants that need approval, each for another value of two arguments. */
  readonly narrow: number;
  /** Newer grants that need approval, for calls that the automatic grant does not allow. */
  readonly unrelated: number;
  /**
   * What needs approval for the other calls. After "nearly all", a few calls stay automatic. After
   * "pairs", every newer grant is necessary, because each one is for half of the calls with a count.
   */
  readonly rest:
    "no limits" | "the same limits" | "two grants" | "pairs" | "nearly all" | "nothing";
}

oracleProperty<Many, ReadonlyArray<"auto" | "required">>({
  id: "access/many-grants",
  owns: ["src/core/capability.ts"],
  law: {
    statement:
      "For every number of grants, the list says that a person approves every call when one or two newer grants replace the automatic one, and never when a call is automatic. Grants for other calls change nothing. The tools of one server take one comparison.",
    authority: 'The answer of `search`: "(A person approves every call.)".',
    limits:
      "When it takes more than 6 grants to replace the automatic one, the answer is open, because the comparison can take too long.",
  },
  histories: {
    arbitrary: fc.record({
      narrow: fc.oneof(fc.nat({ max: 6 }), fc.integer({ min: 7, max: 40 })),
      unrelated: fc.nat({ max: 40 }),
      rest: fc.constantFrom(
        "no limits" as const,
        "the same limits" as const,
        "two grants" as const,
        "pairs" as const,
        "nearly all" as const,
        "nothing" as const,
      ),
    }),
    runs: 40,
    fixedSeeds: [1],
    states: [
      "two together",
      "a few are necessary",
      "many are necessary",
      "one without limits",
      "one with the same limits",
      "a few calls are automatic",
      "most calls are automatic",
    ],
    constructed: [
      {
        name: "six necessary grants, and 40 for other calls",
        enters: ["a few are necessary"],
        build: (): Many => ({ narrow: 3, unrelated: 40, rest: "pairs" }),
      },
      {
        name: "40 grants after one without limits",
        enters: ["one without limits"],
        build: (): Many => ({ narrow: 40, unrelated: 0, rest: "no limits" }),
      },
      {
        name: "40 grants after one with the same limits",
        enters: ["one with the same limits"],
        build: (): Many => ({ narrow: 40, unrelated: 0, rest: "the same limits" }),
      },
      {
        name: "nine grants for other calls after one with the same limits",
        enters: ["one with the same limits"],
        build: (): Many => ({ narrow: 0, unrelated: 9, rest: "the same limits" }),
      },
      {
        name: "40 grants after two that need approval for everything",
        enters: ["two together"],
        build: (): Many => ({ narrow: 40, unrelated: 0, rest: "two grants" }),
      },
      {
        name: "80 necessary grants",
        enters: ["many are necessary"],
        build: (): Many => ({ narrow: 40, unrelated: 0, rest: "pairs" }),
      },
      {
        name: "40 grants, and a few calls are automatic",
        enters: ["a few calls are automatic"],
        build: (): Many => ({ narrow: 40, unrelated: 0, rest: "nearly all" }),
      },
      {
        name: "40 grants, and other calls are automatic",
        enters: ["most calls are automatic"],
        build: (): Many => ({ narrow: 40, unrelated: 0, rest: "nothing" }),
      },
    ],
  },
  reached: ({ narrow, rest }) => {
    if (rest === "nothing") return ["most calls are automatic"];
    if (rest === "nearly all") return ["a few calls are automatic"];
    if (rest === "two grants") return ["two together"];
    if (rest === "pairs") return [`${narrow <= 3 ? "a few" : "many"} are necessary`];
    return [`one ${rest === "no limits" ? "without" : "with the same"} limits`];
  },
  model: ({ narrow, rest }) => {
    if (rest === "nothing" || rest === "nearly all") return ["auto"];
    return rest === "pairs" && narrow > 3 ? ["auto", "required"] : ["required"];
  },
  driver: ({ narrow, unrelated, rest }, observe) => {
    const both = { in: [true, false] };
    // Without a count, the automatic grant would allow no call at all.
    const counts = Array.from({ length: Math.max(narrow, 1) }, (_, index) => index);
    const grants: ReadonlyArray<PlannedGrant> = [
      grant("group", "auto", {
        repo: both,
        toString: both,
        ...(rest === "pairs" ? { count: { in: counts } } : {}),
      }),
      ...(rest === "no limits" ? [grant("group", "required")] : []),
      ...(rest === "the same limits"
        ? [grant("group", "required", { repo: both, toString: both })]
        : []),
      ...(rest === "two grants"
        ? both.in.map((value) => grant("group", "required", { repo: value, toString: both }))
        : []),
      // Calls with the count of the newest grant and another size stay automatic.
      ...(rest === "nearly all"
        ? both.in.map((value) =>
            grant("group", "required", { repo: value, count: { not_in: [narrow - 1] } }),
          )
        : []),
      ...(rest === "pairs"
        ? counts.flatMap((count) =>
            both.in.map((repo) => grant("group", "required", { count, repo })),
          )
        : counts
            .slice(0, narrow)
            .map((count) => grant("group", "required", { count, size: count }))),
      ...Array.from({ length: unrelated }, (_, index) =>
        grant("group", "required", { repo: `repo-${index}`, toString: `owner-${index}` }),
      ),
    ];
    attempt(observe, () => {
      const plan: Plan = { grants, reversed: false, call, args: {} };
      const listed = listedApprovals(stored(plan));
      const tools = Array.from({ length: 10 }, (_, index) =>
        toolCapability(call.group, `t${index}`),
      );
      observe("listed", [...new Set(tools.map(listed))]);
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    const listed = seen.get("listed");
    const isExpected = expected.some((mode) => JSON.stringify(listed) === JSON.stringify([mode]));
    return (
      differs("error", "many grants", seen.get("error"), undefined) ??
      (isExpected ? pass : violation("listed", JSON.stringify(listed), "many grants"))
    );
  },
  work: { ratio: 2 },
  calibrations: [
    {
      name: "calls that look as if a person approves them",
      law: "many grants",
      history: { constructed: "40 grants, and other calls are automatic" },
      corrupt: () => [{ checkpoint: "listed", value: ["required"] }],
    },
  ],
});

/** The words of each operator, in the order of the message. */
const WORDS = [
  ["eq", ""],
  ["in", "one of "],
  ["not_in", "none of "],
  ["min", "at least "],
  ["max", "at most "],
] as const;

oracleProperty<{ readonly name: string; readonly constraint: Constraint }, string>({
  id: "access/described-constraint",
  owns: ["src/core/capability.ts"],
  law: {
    statement:
      "For every constraint, the message to the agent has the argument and each operator with all of its values.",
    authority: 'README.md, "Access": what a refused call says.',
    limits: "None.",
  },
  histories: {
    arbitrary: fc.record({ name: argument, constraint: fc.oneof(primitive, rules) }),
    runs: 100,
    fixedSeeds: [1],
    states: ["one value", "every operator"],
    constructed: [
      {
        name: "a value instead of an operator",
        enters: ["one value"],
        build: () => ({ name: "repo", constraint: "api" }),
      },
      {
        name: "all operators together",
        enters: ["every operator"],
        build: () => ({
          name: "count",
          constraint: { eq: 1, min: 1, max: 2, in: ["api", 1], not_in: [2, true] },
        }),
      },
    ],
  },
  reached: ({ constraint }) =>
    typeof constraint !== "object"
      ? ["one value"]
      : Object.keys(constraint).length === WORDS.length
        ? ["every operator"]
        : [],
  model: ({ name, constraint }) => {
    if (typeof constraint !== "object") return `${name}: ${JSON.stringify(constraint)}`;
    const parts = WORDS.flatMap(([operator, words]) => {
      const values = constraint[operator];
      return values === undefined
        ? []
        : [
            `${words}${[values]
              .flat()
              .map((value) => JSON.stringify(value))
              .join(", ")}`,
          ];
    });
    return `${name}: ${parts.join(" and ")}`;
  },
  driver: ({ name, constraint }, observe) => {
    attempt(observe, () => observe("message", describeConstraint(name, constraint)));
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "described constraint", seen.get("error"), undefined) ??
      differs("message", "described constraint", seen.get("message"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a message without the values",
      law: "described constraint",
      history: { constructed: "a value instead of an operator" },
      corrupt: () => [{ checkpoint: "message", value: "repo" }],
    },
  ],
});
