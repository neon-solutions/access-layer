/*
This oracle owns how the access of an agent changes over time. It owns `src/services/grants.ts`.

```ts
grants.add({ capability: "tools.github.*", approval: "auto" })         // lasts until it is replaced
grants.add({ capability: "tools.github.*", approval: "required" })     // replaces it
grants.add({ capability: "tools.github.*", expiresInMinutes: 30, … })  // counts on top for 30 minutes
grants.request({ capabilities: ["tools.github.*"], reason })           // counts when a person approves it
grants.revoke({ grantId })                                             // → { stillAllowedBy: ["tools.github.*"] }
```

An administrator narrows the access of an agent. When the wide grant from last week stays active
below the new one, the agent can still do everything that the new one refuses.

The laws:

- "active grants": After every sequence of changes, exactly the grants count that a person gave,
  that nobody revoked, that are not over, and that no lasting grant for the same capability came
  after. README.md, "Access". Whether a person adds a grant or approves a request
  makes no difference.
- "open requests": After every sequence, the open requests are the ones that nobody answered, once
  for each capability, with the latest reason and duration. A request never changes, because a person
  can be reading it. An agent that asks for something else gets a new one, and nobody can answer the
  one before. The same section.
- "answers": Each change succeeds exactly when its grant or request is still open, and `revoke`
  names every grant that still includes the capability. The same section.
- "history": The list of an agent shows every grant and request that ever was, the newest first, with
  what happened to it, who gave it and why. The same section.
- "log": Each change that succeeds writes one entry for each capability, and a refused one writes
  none. The entry says who changed what for which agent, and for a grant also how calls are approved,
  its limits and when it ends. docs/security.md, "Audit log".

The model is a list of events. It has no statuses, and it asks for each grant what happened since.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Clock, Effect, Predicate } from "effect";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import { afterAll } from "vitest";

import type { AccessRequest, AuditEntry, Constraints, Grant } from "../../src/api/schema.ts";
import { sharedServices } from "./shared.ts";
import { attemptAsync, byCheckpoint } from "./support.ts";

const services = sharedServices();
afterAll(services.close);

const CAPABILITIES = [
  "tools.a.x",
  "tools.a.*",
  "secrets.read.*",
  "secrets.read.billing.*",
  "secrets.read.billing.KEY",
] as const;
const CALLS = [
  "tools.a.x",
  "tools.a.y",
  "tools.a.x.y",
  "secrets.read.billing.KEY",
  "secrets.read.web.KEY",
  "tools.a.".padEnd(300, "x"),
] as const;
// Outside the storage format, the gateway needs the full list for its in-memory decision.
const UNFILTERED = ["tools.a.".padEnd(301, "x"), "tools.a.x\0y"];
type Capability = (typeof CAPABILITIES)[number];
type Mode = "auto" | "required";
/** The repository in the limits. `{}` is a set of limits without any. */
type Limits = "api" | "web" | "{}" | null;
type Duration = number | null | { readonly requested: number | null; readonly remaining: number };
type Command =
  | {
      readonly do: "add";
      readonly capability: Capability;
      readonly approval: Mode;
      readonly repo: Limits;
      readonly minutes: Duration;
      readonly reason: string | null;
    }
  | {
      readonly do: "request";
      /** Several at once, and the same one can be named twice. */
      readonly capabilities: ReadonlyArray<Capability>;
      /** An agent can name limits when it registers. New requests then start with them. */
      readonly repo: "api" | null;
      readonly minutes: number | null;
      readonly reason: string;
    }
  | {
      readonly do: "approve";
      /** The request, counted from the newest one. */
      readonly back: number;
      readonly approval: Mode;
      readonly repo: Limits;
      /** `asked` keeps what the agent asked for. */
      readonly minutes: number | null | "asked";
    }
  | { readonly do: "deny"; readonly back: number }
  /** The grant or request, counted from the newest one. */
  | {
      readonly do: "revoke";
      readonly back: number;
      /** Somebody names the grant of this agent in another organization or for another agent. */
      readonly elsewhere: null | "organization" | "agent";
    }
  | { readonly do: "wait"; readonly minutes: number };

const capability = fc.constantFrom<Capability>(
  "tools.a.x",
  "tools.a.x",
  "tools.a.*",
  "secrets.read.*",
  "secrets.read.billing.*",
  "secrets.read.billing.KEY",
);
const approval = fc.constantFrom<Mode>("auto", "required");
const repo = fc.constantFrom<Limits>(null, "api", "web", "{}");
const minutes = fc.constantFrom(null, 5, 30);
const back = fc.constantFrom(0, 0, 1, 2, 3);
/** Better Auth stores this text for an agent that gave no reason. */
const NO_REASON = "Capability not pre-authorized by host";
const anyCommand: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant("add" as const),
      capability,
      approval,
      repo,
      minutes: fc.oneof(
        { weight: 4, arbitrary: minutes },
        {
          weight: 1,
          arbitrary: fc.record({
            requested: fc.constantFrom(null, 5, 30),
            remaining: fc.constantFrom(0.5, 10),
          }),
        },
      ),
      reason: fc.constantFrom(null, "On call"),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant("request" as const),
      capabilities: fc.array(capability, { minLength: 1, maxLength: 4 }),
      minutes,
      repo: fc.constantFrom(null, null, "api" as const),
      reason: fc.constantFrom("Fix the build", "Deploy", NO_REASON),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant("approve" as const),
      back,
      approval,
      repo,
      minutes: fc.constantFrom<number | null | "asked">("asked", null, 5),
    }),
  },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("deny" as const), back }) },
  {
    weight: 2,
    arbitrary: fc.record({
      do: fc.constant("revoke" as const),
      back,
      elsewhere: fc.constantFrom(null, null, null, "organization" as const, "agent" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ do: fc.constant("wait" as const), minutes: fc.constantFrom(1, 5, 30) }),
  },
);

// The model.

interface Given {
  readonly approval: Mode;
  /** Null allows every repository. */
  readonly repo: string | null;
  /** The minute when it ends, or null when it lasts. */
  readonly until: number | null;
}
interface Entry {
  /** An approved request becomes a grant and stays the same entry. */
  readonly capability: Capability;
  /** The minute of the last request, or of the grant. */
  readonly since: number;
  readonly reason: string | null;
  /** How many minutes the agent asked for, and which repository. */
  readonly asked: number | null;
  readonly askedRepo: string | null;
  readonly given: Given | null;
  readonly closed: "revoked" | "denied" | null;
}
interface World {
  readonly now: number;
  /** From the first one to the last one that was created. */
  readonly entries: ReadonlyArray<Entry>;
}
interface Logged {
  readonly by: "administrator" | "agent";
  readonly action: string;
  readonly target: string;
  readonly outcome: string;
  readonly detail: Readonly<Record<string, unknown>>;
}
type Answer = "ok" | "refused" | ReadonlyArray<string>;
type Step = readonly [World, Answer, ReadonlyArray<Logged>];
interface Shown {
  readonly answer: Answer;
  readonly active: ReadonlyArray<string>;
  readonly matching: ReadonlyArray<ReadonlyArray<string>>;
  readonly requests: ReadonlyArray<readonly [number, string]>;
  readonly history: ReadonlyArray<readonly [number, string]>;
  readonly newestFirst: boolean;
  readonly logged: ReadonlyArray<Logged>;
}

const isOver = (entry: Entry, now: number) =>
  entry.given !== null && entry.given.until !== null && entry.given.until <= now;
const isActive = (entry: Entry, now: number) =>
  entry.closed === null && entry.given !== null && !isOver(entry, now);
const isRequest = (entry: Entry) => entry.closed === null && entry.given === null;

/** A lasting grant takes the place of everything that is open for the same capability. */
const replace = (entries: ReadonlyArray<Entry>, of: Capability, given: Given, now: number) =>
  entries.map((entry): Entry => {
    const open = given.until === null ? isActive(entry, now) || isRequest(entry) : isRequest(entry);
    return entry.capability === of && open ? { ...entry, closed: "revoked" } : entry;
  });

const includes = (wide: Capability, narrow: string) => {
  const pattern = wide.split(".");
  if (pattern.at(-1) !== "*") return wide === narrow;
  const parts = narrow.split(".");
  return (
    parts.length >= pattern.length && pattern.slice(0, -1).every((part, i) => part === parts[i])
  );
};

const limits = (limit: string | null) => (limit === null ? null : { repo: limit });
const granted = (given: Given) => ({
  agentId: "the agent",
  approval: given.approval,
  constraints: limits(given.repo),
  expiresAt: given.until,
});

/** What the lists say about an entry. */
const describe = (entry: Entry, now: number) => {
  const status =
    entry.closed ?? (entry.given === null ? "pending" : isOver(entry, now) ? "expired" : "active");
  const until =
    entry.given === null
      ? entry.asked === null
        ? null
        : entry.since + entry.asked
      : entry.given.until;
  return [
    entry.capability,
    status,
    entry.given?.approval ?? "auto",
    (entry.given ? entry.given.repo : entry.askedRepo) ?? "any repo",
    `since ${entry.since}`,
    until === null ? "lasting" : `until ${until}`,
    entry.reason ?? "no reason",
    entry.given === null ? "by nobody" : "by the administrator",
  ].join(", ");
};
const describeRequest = (entry: Entry) =>
  [
    entry.capability,
    `since ${entry.since}`,
    entry.askedRepo ?? "any repo",
    entry.asked === null ? "lasting" : `for ${entry.asked}`,
    entry.reason ?? "no reason",
    "Claude",
  ].join(", ");

/** `request` itself has no limits, so it is never the same as a request with some. */
const isSame = (open: Entry, asked: Pick<Entry, "asked" | "reason">) =>
  open.askedRepo === null && open.asked === asked.asked && open.reason === asked.reason;

const ask = (
  entries: ReadonlyArray<Entry>,
  of: Capability,
  asked: Pick<Entry, "asked" | "askedRepo" | "reason" | "since">,
): ReadonlyArray<Entry> => {
  const at = entries.findIndex((entry) => entry.capability === of && isRequest(entry));
  const open = entries[at];
  if (open && isSame(open, asked)) return entries;
  return [
    ...(open ? entries.with(at, { ...open, closed: "revoked" }) : entries),
    { capability: of, ...asked, given: null, closed: null },
  ];
};

const repoOf = (limit: Limits) => (limit === "{}" ? null : limit);
const step = ({ now, entries }: World, command: Command): Step => {
  switch (command.do) {
    case "wait":
      return [{ now: now + command.minutes, entries }, "ok", []];
    case "add": {
      const { capability: of, approval: mode, repo: limit, minutes: lasts, reason } = command;
      const duration =
        lasts !== null && typeof lasts === "object"
          ? Math.min(lasts.requested ?? Infinity, lasts.remaining)
          : lasts;
      const given = {
        approval: mode,
        repo: repoOf(limit),
        until: duration === null ? null : now + duration,
      };
      const entry = {
        capability: of,
        since: now,
        reason,
        asked: null,
        askedRepo: null,
        given,
        closed: null,
      };
      return [
        { now, entries: [...replace(entries, of, given, now), entry] },
        [describe(entry, now)],
        [
          {
            by: "administrator",
            action: "grant.create",
            target: of,
            outcome: "ok",
            detail: { ...granted(given), agent: "Claude", reason },
          },
        ],
      ];
    }
    case "request": {
      const names = [...new Set(command.capabilities)];
      const asked = {
        asked: command.minutes,
        askedRepo: command.repo,
        reason: command.reason === NO_REASON ? null : command.reason,
        since: now,
      };
      const after = names.reduce<ReadonlyArray<Entry>>((all, of) => ask(all, of, asked), entries);
      return [
        { now, entries: after },
        names.map((of) =>
          describeRequest(
            after.findLast((entry) => entry.capability === of && isRequest(entry)) ?? {
              capability: of,
              ...asked,
              given: null,
              closed: null,
            },
          ),
        ),
        names.map((of) => ({
          by: "agent" as const,
          action: "access.request",
          target: of,
          outcome: "pending",
          detail: {
            reason: command.reason,
            expiresInMinutes: command.minutes,
          },
        })),
      ];
    }
    case "approve": {
      const at = entries.length - 1 - command.back;
      const request = entries[at];
      if (!request || !isRequest(request)) return [{ now, entries }, "refused", []];
      const lasts = command.minutes === "asked" ? request.asked : command.minutes;
      const given = {
        approval: command.approval,
        // Without limits in the answer, the agent gets the ones that it asked for.
        repo: command.repo === null ? request.askedRepo : repoOf(command.repo),
        until: lasts === null ? null : now + lasts,
      };
      const rest = replace(entries, request.capability, given, now);
      return [
        { now, entries: rest.with(at, { ...request, since: now, given }) },
        "ok",
        [
          {
            by: "administrator",
            action: "access.approve",
            target: request.capability,
            outcome: "ok",
            detail: granted(given),
          },
        ],
      ];
    }
    case "deny": {
      const at = entries.length - 1 - command.back;
      const request = entries[at];
      if (!request || !isRequest(request)) return [{ now, entries }, "refused", []];
      return [
        { now, entries: entries.with(at, { ...request, closed: "denied" }) },
        "ok",
        [
          {
            by: "administrator",
            action: "access.deny",
            target: request.capability,
            outcome: "ok",
            detail: { agentId: "the agent" },
          },
        ],
      ];
    }
    case "revoke": {
      const at = entries.length - 1 - command.back;
      const entry = entries[at];
      if (command.elsewhere || !entry || !(isRequest(entry) || isActive(entry, now))) {
        return [{ now, entries }, "refused", []];
      }
      const rest = entries.with(at, { ...entry, closed: "revoked" });
      const allowing = rest
        .filter((other) => isActive(other, now) && includes(other.capability, entry.capability))
        .map((other) => other.capability);
      return [
        { now, entries: rest },
        allowing.toSorted(),
        [
          {
            by: "administrator",
            action: "grant.revoke",
            target: entry.capability,
            outcome: "ok",
            detail: { agentId: "the agent" },
          },
        ],
      ];
    }
  }
};

/** A rule that counts, with the number and the start of its grant. */
const describeRule = (
  number: number,
  of: string,
  given: Pick<Given, "approval" | "repo">,
  since: number,
) => `${number}: ${of} ${given.approval} ${given.repo ?? "any repo"} since ${since}`;

const show = ([{ now, entries }, answer, logged]: Step): Shown => {
  const active = (of?: string) =>
    entries
      .flatMap((entry, number) =>
        entry.given && isActive(entry, now) && (of === undefined || includes(entry.capability, of))
          ? [describeRule(number, entry.capability, entry.given, entry.since)]
          : [],
      )
      .toSorted();
  return {
    answer,
    active: active(),
    matching: [...CALLS.map(active), ...UNFILTERED.map(() => active())],
    requests: entries.flatMap((entry, index) =>
      isRequest(entry) ? [[index, describeRequest(entry)] as const] : [],
    ),
    history: entries.map((entry, index) => [index, describe(entry, now)] as const),
    newestFirst: true,
    logged,
  };
};

const START: World = { now: 0, entries: [] };
const stepsOf = (commands: ReadonlyArray<Command>) => {
  const steps: Array<Step> = [];
  for (const each of commands) steps.push(step(steps.at(-1)?.[0] ?? START, each));
  return steps;
};

const add = (
  of: Capability,
  lasts: Duration,
  how: { readonly approval?: Mode; readonly repo?: Limits } = {},
): Command => ({
  do: "add",
  capability: of,
  approval: how.approval ?? "auto",
  repo: how.repo ?? null,
  minutes: lasts,
  reason: null,
});
const revoke = (elsewhere: null | "organization" | "agent" = null): Command => ({
  do: "revoke",
  back: 0,
  elsewhere,
});
const request = (of: Capability, lasts: number | null, reason = "Deploy"): Command => ({
  do: "request",
  capabilities: [of],
  minutes: lasts,
  repo: null,
  reason,
});
const WISH = {
  do: "request",
  capabilities: ["tools.a.x"],
  minutes: null,
  repo: null,
  reason: "Deploy",
} as const;
const approve = (lasts: number | null | "asked", limit: Limits = null) =>
  ({ do: "approve", back: 0, approval: "required", repo: limit, minutes: lasts }) as const;

oracleProperty<ReadonlyArray<Command>, ReadonlyArray<Shown>>({
  id: "grants/over-time",
  owns: ["src/services/grants.ts"],
  law: {
    statement:
      "After every sequence of changes, exactly the grants count that a person gave, that nobody revoked, that are not over, and that no lasting grant for the same capability came after. The open requests are the unanswered ones, once for each capability. A request never changes, and asking for something else closes it. A change succeeds exactly when its grant or request is open. The list shows the whole history, and each change writes one entry that says who changed what.",
    authority:
      'README.md, "Access": how grants with and without an expiry replace each other, and what the list of an agent shows. docs/security.md, "Audit log": what the entry of a grant says.',
    limits: "One agent, and changes one after the other.",
  },
  histories: {
    arbitrary: fc.array(anyCommand, { minLength: 1, maxLength: 10 }),
    runs: 40,
    fixedSeeds: [1],
    states: [
      "lasting grant replaces a wider one",
      "approval replaces a wider one",
      "temporary on top",
      "expired",
      "approved as asked",
      "answered twice",
      "still allowed",
      "revoked after its end",
      "replaced after its end",
      "revoked elsewhere",
      "asked again",
      "asked for something else",
      "answered what was replaced",
      "asked without a reason",
      "asked with limits",
      "empty limits",
      "denied next to a grant",
      "repeated capability in a batch",
      "part of a batch replaced",
      "several grants left",
      "temporary grants replaced",
      "approval capped",
      "shorter approval",
      "three levels of access",
    ],
    constructed: [
      {
        name: "a narrow grant after a wide one",
        enters: ["lasting grant replaces a wider one"],
        build: () => [add("tools.a.x", null), add("tools.a.x", null, { repo: "api" })],
      },
      {
        name: "a person approves a narrow request after a wide grant",
        enters: ["approval replaces a wider one"],
        build: () => [add("tools.a.x", null), request("tools.a.x", null), approve(null, "api")],
      },
      {
        name: "a temporary grant ends and the lasting one is back",
        enters: ["temporary on top", "expired"],
        build: () => [
          add("tools.a.x", null, { approval: "required" }),
          add("tools.a.x", 5),
          { do: "wait", minutes: 5 },
        ],
      },
      {
        name: "the time of a request starts with the approval",
        enters: ["approved as asked"],
        build: () => [
          request("tools.a.x", 5),
          { do: "wait", minutes: 30 },
          approve("asked"),
          { do: "wait", minutes: 1 },
        ],
      },
      {
        name: "a second answer to the same request",
        enters: ["answered twice"],
        build: () => [request("tools.a.x", 5), approve(5), { do: "deny", back: 0 }],
      },
      {
        name: "a grant that is over cannot be revoked",
        enters: ["revoked after its end"],
        build: () => [add("tools.a.x", 5), { do: "wait", minutes: 5 }, revoke()],
      },
      {
        name: "a grant that is over stays expired when another one follows",
        enters: ["replaced after its end"],
        build: () => [add("tools.a.x", 5), { do: "wait", minutes: 5 }, add("tools.a.x", null)],
      },
      {
        name: "another organization revokes the grant",
        enters: ["revoked elsewhere"],
        build: () => [add("tools.a.x", null), revoke("organization")],
      },
      {
        name: "another agent revokes the grant",
        enters: ["revoked elsewhere"],
        build: () => [add("tools.a.x", null), revoke("agent")],
      },
      {
        name: "an agent asks again, now without a reason",
        enters: ["asked for something else", "asked without a reason"],
        build: () => [
          request("tools.a.x", 5),
          { do: "wait", minutes: 1 },
          request("tools.a.x", null, NO_REASON),
        ],
      },
      {
        name: "an agent asks for the same again",
        enters: ["asked again"],
        build: () => [
          request("tools.a.x", 5),
          { do: "wait", minutes: 1 },
          request("tools.a.x", 5),
          approve("asked"),
        ],
      },
      {
        name: "an agent asks for more time while a person reads the request",
        enters: ["asked for something else", "answered what was replaced"],
        build: () => [
          request("tools.a.x", 5),
          request("tools.a.x", null),
          { ...approve("asked"), back: 1 },
        ],
      },
      {
        name: "an agent asks without limits while a person reads the request",
        enters: ["asked for something else", "answered what was replaced"],
        build: () => [{ ...WISH, repo: "api" }, WISH, { ...approve("asked"), back: 1 }],
      },
      {
        name: "an agent gets the limits that it asked for",
        enters: ["asked with limits"],
        build: () => [{ ...WISH, repo: "api" }, approve(null)],
      },
      {
        name: "a person removes the limits that the agent asked for",
        enters: ["asked with limits", "empty limits"],
        build: () => [{ ...WISH, repo: "api" }, approve(null, "{}")],
      },
      {
        name: "a refused request for a capability that the agent has",
        enters: ["denied next to a grant"],
        build: () => [add("tools.a.x", null), WISH, { do: "deny", back: 0 }],
      },
      {
        name: "an approval with half a minute left on the grant",
        enters: ["approval capped", "expired"],
        build: () => [
          add("tools.a.x", { requested: 5, remaining: 0.5 }),
          { do: "wait", minutes: 1 },
        ],
      },
      {
        name: "only an absolute deadline limits the grant",
        enters: ["approval capped", "expired"],
        build: () => [
          add("tools.a.x", { requested: null, remaining: 0.5 }),
          { do: "wait", minutes: 1 },
        ],
      },
      {
        name: "an approval shorter than the remaining grant",
        enters: ["shorter approval"],
        build: () => [
          add("tools.a.x", { requested: 5, remaining: 10 }),
          { do: "wait", minutes: 5 },
        ],
      },
      {
        name: "one secret with project and organization grants",
        enters: ["three levels of access"],
        build: () => [
          add("secrets.read.*", null),
          add("secrets.read.billing.*", 5),
          add("secrets.read.billing.KEY", null, { approval: "required" }),
          revoke(),
          { do: "wait", minutes: 5 },
        ],
      },
      {
        name: "one changed request leaves the others open",
        enters: [
          "repeated capability in a batch",
          "part of a batch replaced",
          "answered what was replaced",
        ],
        build: () => [
          { ...WISH, capabilities: ["tools.a.x", "tools.a.*", "tools.a.x", "secrets.read.*"] },
          { do: "wait", minutes: 1 },
          request("tools.a.x", 5),
          { ...approve("asked"), back: 3 },
          { ...approve(null), back: 2 },
          { do: "deny", back: 1 },
          approve("asked"),
          revoke(),
        ],
      },
      {
        name: "both an exact grant and a wildcard outlive a revocation",
        enters: ["several grants left", "temporary on top"],
        build: () => [
          add("tools.a.*", 30),
          add("tools.a.x", null),
          add("tools.a.x", 5),
          revoke(),
          { do: "wait", minutes: 30 },
          { do: "revoke", back: 1, elsewhere: null },
        ],
      },
      {
        name: "a lasting approval replaces two temporary grants at once",
        enters: ["temporary grants replaced"],
        build: () => [
          add("tools.a.x", 30, { repo: "api" }),
          add("tools.a.x", 5, { repo: "web" }),
          WISH,
          approve(null),
          { do: "wait", minutes: 30 },
        ],
      },
      {
        name: "a wider grant is left after a revocation",
        enters: ["still allowed"],
        build: () => [add("tools.a.*", null), add("tools.a.x", null), revoke()],
      },
    ],
  },
  reached: (commands) => {
    const steps = stepsOf(commands);
    return commands.flatMap((each, index) => {
      const before = steps[index - 1]?.[0] ?? START;
      const [after, answer] = steps[index] ?? [START, "ok"];
      const open = (world: World) => world.entries.filter((entry) => isActive(entry, world.now));
      const lost = before.entries.some((entry, at) => {
        const later = after.entries[at];
        return isActive(entry, before.now) && !(later && isActive(later, after.now));
      });
      const names = open(after).map((entry) => entry.capability);
      const over = before.entries.filter((entry) => !entry.closed && isOver(entry, before.now));
      const waiting = before.entries.flatMap((entry, at) =>
        isRequest(entry) && each.do === "request" && each.capabilities.includes(entry.capability)
          ? [after.entries[at]]
          : [],
      );
      const closed = waiting.filter((entry) => entry?.closed === "revoked");
      const timed = each.do === "add" && typeof each.minutes === "object" ? each.minutes : null;
      const states: ReadonlyArray<readonly [string, boolean]> = [
        ["lasting grant replaces a wider one", each.do === "add" && lost],
        ["approval replaces a wider one", each.do === "approve" && lost],
        ["temporary on top", new Set(names).size < names.length],
        ["approval capped", timed !== null && (timed.requested ?? Infinity) > timed.remaining],
        ["shorter approval", timed !== null && (timed.requested ?? Infinity) < timed.remaining],
        [
          "three levels of access",
          new Set(names.filter((name) => includes(name, "secrets.read.billing.KEY"))).size === 3,
        ],
        [
          "repeated capability in a batch",
          each.do === "request" && new Set(each.capabilities).size < each.capabilities.length,
        ],
        [
          "part of a batch replaced",
          closed.length > 0 &&
            before.entries.some((entry) => isRequest(entry) && after.entries.includes(entry)),
        ],
        [
          "several grants left",
          each.do === "revoke" && typeof answer === "object" && answer.length > 1,
        ],
        [
          "temporary grants replaced",
          (each.do === "add" || each.do === "approve") &&
            open(before).filter(
              (entry) => entry.given?.until !== null && !after.entries.includes(entry),
            ).length > 1,
        ],
        ["expired", each.do === "wait" && lost],
        ["approved as asked", each.do === "approve" && each.minutes === "asked" && answer === "ok"],
        ["answered twice", (each.do === "approve" || each.do === "deny") && answer === "refused"],
        ["still allowed", each.do === "revoke" && typeof answer === "object" && answer.length > 0],
        [
          "revoked after its end",
          each.do === "revoke" &&
            !each.elsewhere &&
            over.some((entry) => entry === before.entries.at(-1 - each.back)),
        ],
        [
          "replaced after its end",
          each.do === "add" &&
            each.minutes === null &&
            over.some((entry) => entry.capability === each.capability),
        ],
        ["revoked elsewhere", each.do === "revoke" && Boolean(each.elsewhere) && names.length > 0],
        ["asked again", each.do === "request" && waiting.length > 0 && closed.length === 0],
        ["asked for something else", each.do === "request" && closed.length > 0],
        [
          "answered what was replaced",
          each.do === "approve" &&
            before.entries.at(-1 - each.back)?.given === null &&
            before.entries.at(-1 - each.back)?.closed === "revoked",
        ],
        ["asked with limits", each.do === "request" && each.repo !== null],
        ["empty limits", (each.do === "add" || each.do === "approve") && each.repo === "{}"],
        [
          "denied next to a grant",
          each.do === "deny" &&
            answer === "ok" &&
            names.includes(before.entries.at(-1 - each.back)?.capability ?? "tools.a.*"),
        ],
        ["asked without a reason", each.do === "request" && each.reason === NO_REASON],
      ];
      return states.flatMap(([state, entered]) => (entered ? [state] : []));
    });
  },
  model: (commands) => stepsOf(commands).map(show),
  driver: (commands, observe) =>
    attemptAsync(observe, async () => {
      const { organizationId, userId, userName, run, query, createAgent, Grants, Audit } =
        await services.get();
      const [agentId, otherAgentId] = [await createAgent(), await createAgent("Other")];
      const actor = { type: "user", id: userId, name: userName } as const;
      const target = { organizationId, agentId, actor };
      // From the first request or grant to the last one.
      const ids: Array<string> = [];
      const idAt = (steps: number) => ids[ids.length - 1 - steps] ?? "none";

      await run(
        Effect.gen(function* () {
          const grants = yield* Grants;
          const audit = yield* Audit;
          const start = yield* Clock.currentTimeMillis;
          const minute = (date: unknown) =>
            typeof date === "string" ? (Date.parse(date) - start) / 60_000 : date;
          const lastEntry = audit
            .list({ organizationId, limit: 1 })
            .pipe(Effect.map(([entry]) => entry?.seq ?? 0));

          const repoText = (constraints: Constraints | null) =>
            constraints === null ? "any repo" : JSON.parse(JSON.stringify(constraints["repo"]));
          const textOf = (grant: Grant) =>
            [
              grant.capability,
              grant.status,
              grant.approval,
              repoText(grant.constraints),
              `since ${String(minute(grant.createdAt))}`,
              grant.expiresAt === null ? "lasting" : `until ${String(minute(grant.expiresAt))}`,
              grant.reason ?? "no reason",
              `by ${grant.grantedBy === null ? "nobody" : grant.grantedBy === userName ? "the administrator" : grant.grantedBy}`,
            ].join(", ");
          const requestText = (asked: AccessRequest) =>
            [
              asked.capability,
              `since ${String(minute(asked.createdAt))}`,
              repoText(asked.constraints),
              asked.expiresInMinutes === null ? "lasting" : `for ${asked.expiresInMinutes}`,
              asked.reason ?? "no reason",
              asked.agentName,
            ].join(", ");
          const logText = ({ action, target: of, outcome, detail, ...entry }: AuditEntry) => {
            const told = new Map(Predicate.isReadonlyObject(detail) ? Object.entries(detail) : []);
            if (told.get("agentId") === agentId) told.set("agentId", "the agent");
            if (told.has("expiresAt")) told.set("expiresAt", minute(told.get("expiresAt")));
            const by = [entry.actorType, entry.actorId, entry.actorName].join();
            const names = new Map([
              [["user", userId, userName].join(), "administrator"],
              [["agent", agentId, "Claude"].join(), "agent"],
            ]);
            return {
              by: names.get(by) ?? by,
              action,
              target: of,
              outcome,
              detail: Object.fromEntries(told),
            };
          };
          const limitsOf = (limit: Limits): { readonly constraints?: Constraints } => {
            if (limit === null) return {};
            return { constraints: limit === "{}" ? {} : { repo: limit } };
          };
          const durations = (lasts: number | null) =>
            lasts === null ? {} : { expiresInMinutes: lasts };

          const perform = Effect.fnUntraced(function* (command: Command) {
            switch (command.do) {
              case "wait":
                yield* TestClock.adjust(`${command.minutes} minutes`);
                return "ok";
              case "add": {
                const { capability: of, approval: mode, repo: limit, reason } = command;
                const duration = command.minutes;
                const timed = duration !== null && typeof duration === "object";
                const expiresBy = timed
                  ? (yield* Clock.currentTimeMillis) + duration.remaining * 60_000
                  : undefined;
                const added = yield* grants.add({
                  ...target,
                  agentName: "Claude",
                  userId,
                  expiresBy,
                  grant: {
                    capability: of,
                    // The default is without a question to a person.
                    ...(mode === "auto" ? {} : { approval: mode }),
                    ...limitsOf(limit),
                    ...(reason === null ? {} : { reason }),
                    ...durations(timed ? duration.requested : duration),
                  },
                });
                ids.push(added.id);
                return [textOf(added)];
              }
              case "request": {
                const asked = yield* grants.request({
                  organizationId,
                  agentId,
                  // An agent asks for itself.
                  actor: { type: "agent", id: agentId, name: "Claude" },
                  capabilities: command.capabilities,
                  reason: command.reason,
                  ...durations(command.minutes),
                });
                const added = asked.map(({ id }) => id).filter((id) => !ids.includes(id));
                ids.push(...added);
                const wanted = command.repo;
                if (wanted === null) return asked.map(requestText);
                // Agent Auth stores the limits of a request when it creates it.
                yield* Effect.promise(() =>
                  query(
                    `update "agentCapabilityGrant" set constraints = $1 where id = any($2::text[])`,
                    [JSON.stringify({ repo: wanted }), added],
                  ),
                );
                return asked.map((each) =>
                  requestText(
                    added.includes(each.id) ? { ...each, constraints: { repo: wanted } } : each,
                  ),
                );
              }
              case "approve":
              case "deny":
                yield* grants.decide({
                  organizationId,
                  requestId: idAt(command.back),
                  decision: command.do,
                  userId,
                  actor,
                  options:
                    command.do === "deny"
                      ? {}
                      : {
                          ...(command.approval === "auto" ? {} : { approval: command.approval }),
                          ...limitsOf(command.repo),
                          ...(command.minutes === "asked"
                            ? {}
                            : { expiresInMinutes: command.minutes }),
                        },
                });
                return "ok";
              case "revoke": {
                const { stillAllowedBy } = yield* grants.revoke({
                  organizationId: command.elsewhere === "organization" ? "org_2" : organizationId,
                  agentId: command.elsewhere === "agent" ? otherAgentId : agentId,
                  actor,
                  grantId: idAt(command.back),
                });
                return stillAllowedBy.toSorted();
              }
            }
          });

          for (const [index, each] of commands.entries()) {
            const before = yield* lastEntry;
            const answer = yield* perform(each).pipe(
              Effect.catchTag("NotFound", () => Effect.succeed("refused")),
            );
            const active = yield* grants.active({ agentId });
            const matching = yield* Effect.forEach([...CALLS, ...UNFILTERED], (of) =>
              grants.active({ agentId, capability: of }),
            );
            const requests = yield* grants.requests({ organizationId });
            const history = yield* grants.list({ agentId });
            const logged = (yield* audit.list({ organizationId, limit: 5 })).flatMap((entry) =>
              entry.seq > before ? [logText(entry)] : [],
            );
            const created = history.map((grant) => Date.parse(grant.createdAt));
            const describeActive = (rules: typeof active) =>
              rules
                .map(({ id, capability: of, approval: mode, constraints, createdAt }) => {
                  const limit = constraints?.["repo"];
                  return describeRule(
                    ids.indexOf(id),
                    of,
                    { approval: mode, repo: typeof limit === "string" ? limit : null },
                    (createdAt.getTime() - start) / 60_000,
                  );
                })
                .toSorted();
            observe(`after ${index + 1}`, {
              answer,
              active: describeActive(active),
              matching: matching.map(describeActive),
              requests: requests
                .flatMap((asked) =>
                  asked.agentId === agentId
                    ? [[ids.indexOf(asked.id), requestText(asked)] as const]
                    : [],
                )
                .toSorted(([a], [b]) => a - b),
              history: history
                .map((grant) => [ids.indexOf(grant.id), textOf(grant)] as const)
                .toSorted(([a], [b]) => a - b),
              newestFirst: created.every((at, place) => at <= (created[place - 1] ?? at)),
              logged: logged.toReversed(),
            });
          }
        }),
      );
    }),
  check: (commands, observations, expected) => {
    const seen = byCheckpoint(observations);
    for (const [index, owed] of expected.entries()) {
      const name = `after ${index + 1}`;
      const difference =
        differs(
          "error",
          "grants over time",
          seen.has(name) ? undefined : seen.get("error"),
          undefined,
        ) ?? differs(`${name} of ${commands.length}`, "grants over time", seen.get(name), owed);
      if (difference) return difference;
    }
    return pass;
  },
  calibrations: [
    {
      name: "another request took the original request's place",
      law: "grants over time",
      history: { constructed: "one changed request leaves the others open" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "after 3" &&
          Predicate.isReadonlyObject(entry.value) &&
          Array.isArray(entry.value["requests"])
            ? {
                ...entry,
                value: {
                  ...entry.value,
                  requests: entry.value["requests"].map(([index, text]) => [
                    index === 3 ? 0 : index,
                    text,
                  ]),
                },
              }
            : entry,
        ),
    },
    {
      name: "an exact tool grant also matches the dotted tool name",
      law: "grants over time",
      history: { constructed: "a narrow grant after a wide one" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "after 1" &&
          Predicate.isReadonlyObject(entry.value) &&
          Array.isArray(entry.value["matching"])
            ? {
                ...entry,
                value: {
                  ...entry.value,
                  matching: entry.value["matching"].with(
                    CALLS.indexOf("tools.a.x.y"),
                    entry.value["active"],
                  ),
                },
              }
            : entry,
        ),
    },
    {
      name: "the wide grant is still active",
      law: "grants over time",
      history: { constructed: "a narrow grant after a wide one" },
      corrupt: (observations) =>
        observations.map(({ checkpoint, value }) => ({
          checkpoint,
          value:
            checkpoint === "after 2" && typeof value === "object"
              ? {
                  ...value,
                  active: ["0: tools.a.x auto any repo since 0", "1: tools.a.x auto api since 0"],
                }
              : value,
        })),
    },
  ],
});

const CHANGES = ["give api", "give web", "approve", "ask", "ask for something else"] as const;
type Overlapping = (typeof CHANGES)[number];
const REASONS = { ask: "Deploy", "ask for something else": "Fix the build" } as const;
const FIRST_REQUEST = `first: ${REASONS.ask}`;
interface AtOnce {
  /** The second one starts before the first one is saved. */
  readonly changes: readonly [Overlapping, Overlapping];
}
interface Result {
  /** An agent that asks gets a request. The new ones have numbers. */
  readonly answers: ReadonlyArray<string>;
  /** The limits of the grants that count. */
  readonly counts: ReadonlyArray<string>;
  /** The requests that a person can answer, with their reasons. */
  readonly open: ReadonlyArray<string>;
}

oracleProperty<AtOnce, Result>({
  id: "grants/at-once",
  owns: ["src/services/grants.ts"],
  law: {
    statement:
      "Two changes for the same capability at the same time end like the same changes one after the other. One lasting grant is left, and one open request at most. An approval counts only for the request that the person read.",
    authority:
      'README.md, "Access": a grant without an expiry replaces the earlier ones for the same capability.',
    limits: "Two changes. PGlite has one connection, so they overlap only on Postgres.",
  },
  histories: {
    arbitrary: fc.record({
      changes: fc.tuple(fc.constantFrom(...CHANGES), fc.constantFrom(...CHANGES)),
    }),
    runs: 10,
    fixedSeeds: [1],
    states: [
      "two grants",
      "a grant and an answer",
      "two requests",
      "two answers",
      "another request and an answer",
      "two different requests",
    ],
    constructed: [
      ...(["ask", "ask for something else"] as const).map((last) => ({
        name: `two different requests, and the last one is to ${last}`,
        enters: ["two different requests"],
        build: (): AtOnce => ({
          changes: last === "ask" ? ["ask for something else", last] : ["ask", last],
        }),
      })),
      {
        name: "two people give access",
        enters: ["two grants"],
        build: () => ({ changes: ["give api", "give web"] }),
      },
      {
        name: "one gives access while another one approves the request",
        enters: ["a grant and an answer"],
        build: () => ({ changes: ["give api", "approve"] }),
      },
      {
        name: "one approves the request while another one gives access",
        enters: ["a grant and an answer"],
        build: () => ({ changes: ["approve", "give web"] }),
      },
      {
        name: "the agent asks twice",
        enters: ["two requests"],
        build: () => ({ changes: ["ask", "ask"] }),
      },
      {
        name: "two people approve the same request",
        enters: ["two answers"],
        build: () => ({ changes: ["approve", "approve"] }),
      },
      {
        name: "the agent asks for something else while a person approves",
        enters: ["another request and an answer"],
        build: () => ({ changes: ["ask for something else", "approve"] }),
      },
    ],
  },
  reached: ({ changes: [first, second] }) => {
    const gives = [first, second].filter((each) => each.startsWith("give")).length;
    if (gives === 2) return ["two grants"];
    if (first === second) return [first === "approve" ? "two answers" : "two requests"];
    if (first.startsWith("ask") && second.startsWith("ask")) return ["two different requests"];
    if (first === "ask for something else" && second === "approve") {
      return ["another request and an answer"];
    }
    return gives === 1 && [first, second].includes("approve") ? ["a grant and an answer"] : [];
  },
  // A request is open at the start, except when the agent asks twice.
  model: ({ changes }) => {
    let open = changes.every((each) => each === "ask") ? [] : [FIRST_REQUEST];
    let news = 0;
    let counts: ReadonlyArray<string> = [];
    const answers = changes.map((each) => {
      if (each === "ask" || each === "ask for something else") {
        // The same request stays open. Everything else is a new one.
        const reason = REASONS[each];
        if (!open[0]?.endsWith(reason)) open = [`new ${(news += 1)}: ${reason}`];
        return open[0] ?? "";
      }
      if (each === "approve" && open[0] !== FIRST_REQUEST) return "NotFound";
      open = [];
      counts = [each === "approve" ? "everything" : each.slice("give ".length)];
      return "saved";
    });
    return { answers, counts, open };
  },
  driver: ({ changes }, observe) =>
    attemptAsync(observe, async () => {
      const { organizationId, userId, userName, run, overlap, createAgent, Grants } =
        await services.get();
      const agentId = await createAgent();
      const actor = { type: "user", id: userId, name: userName } as const;
      const askFor = Effect.fnUntraced(function* (reason: string) {
        const grants = yield* Grants;
        return yield* grants.request({
          organizationId,
          agentId,
          capabilities: ["tools.a.x"],
          reason,
          actor,
        });
      });
      const requestId = changes.every((each) => each === "ask")
        ? ""
        : String((await run(askFor(REASONS.ask)))[0]?.id);
      const make = (change: Overlapping) =>
        Effect.gen(function* () {
          const grants = yield* Grants;
          switch (change) {
            case "ask":
            case "ask for something else":
              return yield* askFor(REASONS[change]);
            case "approve":
              yield* grants.decide({
                organizationId,
                requestId,
                decision: "approve",
                options: {},
                userId,
                actor,
              });
              return "saved";
            case "give api":
            case "give web":
              yield* grants.add({
                organizationId,
                agentId,
                agentName: "Claude",
                userId,
                actor,
                grant: {
                  capability: "tools.a.x",
                  constraints: { repo: change.slice("give ".length) },
                },
              });
              return "saved";
          }
        }).pipe(Effect.catchTag("NotFound", () => Effect.succeed("NotFound")));
      const answers = await overlap(
        organizationId,
        changes.map((change) => () => run(make(change))),
      );
      const saved = await run(Effect.flatMap(Grants, (grants) => grants.list({ agentId })));
      const requests = answers.flatMap((answer) => (typeof answer === "string" ? [] : answer));
      const created = [...new Set(requests.map(({ id }) => id))].filter((id) => id !== requestId);
      /** What the agent or the approver reads has to be in the history, too. */
      const nameOf = ({ id, reason }: (typeof requests)[number]) => {
        const isSaved = saved.some((grant) => grant.id === id && grant.reason === reason);
        const name = id === requestId ? "first" : `new ${created.indexOf(id) + 1}`;
        return `${name}: ${reason}${isSaved ? "" : " (not saved)"}`;
      };
      observe(
        "answers",
        answers.map((answer) =>
          typeof answer === "string" ? answer : answer.map(nameOf).join(", "),
        ),
      );
      await run(
        Effect.gen(function* () {
          const grants = yield* Grants;
          const active = yield* grants.active({ agentId });
          observe(
            "counts",
            active.map(({ constraints }) => constraints?.["repo"] ?? "everything"),
          );
          const open = yield* grants.requests({ organizationId });
          observe("open", open.filter((each) => each.agentId === agentId).map(nameOf));
        }),
      );
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "at once", seen.get("error"), undefined) ??
      differs("answers", "at once", seen.get("answers"), expected.answers) ??
      differs("counts", "at once", seen.get("counts"), expected.counts) ??
      differs("open", "at once", seen.get("open"), expected.open) ??
      pass
    );
  },
  calibrations: [
    {
      name: "both grants count",
      law: "at once",
      history: { constructed: "two people give access" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "counts" ? { ...entry, value: ["api", "web"] } : entry,
        ),
    },
    {
      name: "the agent gets another reason than the one it gave",
      law: "at once",
      history: { constructed: "two different requests, and the last one is to ask" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "answers"
            ? { ...entry, value: ["new 1: Deploy", "new 2: Deploy"] }
            : entry,
        ),
    },
  ],
});

// "long history". The page of an agent has a limit, and what counts must not fall behind it.

type Early = "active" | "pending" | "over";
interface History {
  /** The oldest rows, from the first one on. */
  readonly early: ReadonlyArray<Early>;
  /** Revoked grants after them. */
  readonly later: number;
}
const NEWEST = 500;

oracleProperty<History, ReadonlyArray<string>>({
  id: "grants/long-history",
  owns: ["src/services/grants.ts"],
  law: {
    statement:
      "For every length of the history, the list has all grants that count and all open requests, and the newest 500 of everything, from the newest to the oldest.",
    authority: 'README.md, "Access": what the page of an agent shows.',
    limits:
      "The rows come from the test and not from changes, because hundreds of changes are slow.",
  },
  histories: {
    arbitrary: fc.record({
      early: fc.array(fc.constantFrom<Early>("active", "pending", "over"), { maxLength: 4 }),
      later: fc.oneof(fc.nat({ max: 3 }), fc.integer({ min: 495, max: 502 })),
    }),
    runs: 6,
    fixedSeeds: [1],
    states: ["counts behind the newest", "over behind the newest", "just in the list"],
    constructed: [
      {
        name: "500 grants came after three others",
        enters: ["counts behind the newest", "over behind the newest"],
        build: () => ({ early: ["active", "pending", "over"], later: 500 }),
      },
      {
        name: "499 grants came after one that is over",
        enters: ["just in the list"],
        build: () => ({ early: ["over"], later: 499 }),
      },
    ],
  },
  reached: ({ early, later }) => {
    const behind = early.slice(0, Math.max(0, early.length + later - NEWEST));
    return [
      ...(behind.some((each) => each !== "over") ? ["counts behind the newest"] : []),
      ...(behind.includes("over") ? ["over behind the newest"] : []),
      ...(early.length + later === NEWEST && early[0] === "over" ? ["just in the list"] : []),
    ];
  },
  model: ({ early, later }) =>
    [...early, ...Array.from({ length: later }, () => "later")]
      .map((each, index, all) => ({ each, index, isNew: index >= all.length - NEWEST }))
      .filter(({ each, isNew }) => isNew || each === "active" || each === "pending")
      .map(({ each, index }) => `${each} ${index}`)
      .toReversed(),
  driver: ({ early, later }, observe) =>
    attemptAsync(observe, async () => {
      const { run, query, createAgent, Grants } = await services.get();
      const agentId = await createAgent();
      const now = await run(Clock.currentTimeMillis);
      const rows = [...early, ...Array.from({ length: later }, () => "later")].map(
        (each, index) => ({
          id: `${agentId} ${index}`,
          name: `${each} ${index}`,
          status: each === "pending" ? "pending" : each === "later" ? "revoked" : "active",
          created: new Date(now - 10_000_000 + index * 1000),
          expires: each === "over" ? new Date(now - 1000) : null,
        }),
      );
      await query(
        `insert into "agentCapabilityGrant"
          (id, "agentId", capability, approval, status, reason, "expiresAt", "createdAt", "updatedAt")
         select id, $1, 'tools.a.x', 'auto', status, name, expires, created, created
         from json_to_recordset($2) as r(id text, name text, status text, created timestamptz, expires timestamptz)`,
        [agentId, JSON.stringify(rows)],
      );
      const listed = await run(Effect.flatMap(Grants, (grants) => grants.list({ agentId })));
      observe(
        "listed",
        listed.map(({ reason }) => reason),
      );
    }),
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "long history", seen.get("error"), undefined) ??
      differs("listed", "long history", seen.get("listed"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a list without the oldest grant that counts",
      law: "long history",
      history: { constructed: "500 grants came after three others" },
      corrupt: (trace) =>
        trace.map((entry) =>
          Array.isArray(entry.value) ? { ...entry, value: entry.value.slice(0, -1) } : entry,
        ),
    },
  ],
});
