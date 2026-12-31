/*
This oracle owns the log of what everybody did, and the copies of it that leave the server. It owns
`src/services/audit.ts` and `src/services/audit-delivery.ts`.

```ts
audit.record({ organizationId, actor, action: "secret.read", target: "STRIPE_KEY" })
audit.list({ organizationId, limit: 100 })   // → the newest entries first
audit.verify({ organizationId })             // → { valid: true, entries: 1, brokenAt: null }
sink.write([entry])                          // → the same entry comes again when this fails
```

Somebody with access to the database removes the entry of a secret that they read. An administrator
opens the page Audit log, and the page has to say that an entry is missing.

The laws:

- "records": For all entries, whatever their texts and details contain, the list shows what was
  recorded, the newest first, and only what the filter asks for. docs/security.md, "Audit log".
- "untouched": For all entries, a log that nobody touched is valid. The same section.
- "tampering": For every change of the stored rows, the check fails and names the first entry that
  does not fit. A new chain up to the last entry is the documented exception. The same section.
- "copies": For every order of changes, a sink gets each saved entry in the order of the log, and
  nothing about a change that was not saved. When it fails or hangs, the entries come again, also
  from a server that starts later, and fewer at once after a timeout. An entry that it took does not
  come again. A sink never stops a change or another sink, and an organization that never stops
  writing does not keep the others waiting. The same section.

The model of the check knows no hashes. It keeps for each number which entry is there now, and
whether somebody edited it.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Clock, Data, Effect, Fiber } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import { afterAll } from "vitest";

import type { AuditEvent } from "../../src/adapters/contracts.ts";
import { canonicalJson } from "../../src/core/json.ts";
import { sha256 } from "../../src/core/keyring.ts";
import type { Actor } from "../../src/services/audit.ts";
import { sharedServices } from "./shared.ts";
import { attemptAsync, byCheckpoint } from "./support.ts";

const services = sharedServices({ withSinks: true });
afterAll(services.close);

let lastOrganization = 0;
const newOrganization = () => `org_${(lastOrganization += 1)}`;

/** Names and arguments come from agents and from other servers, so they can contain anything. */
const TEXTS = [
  "STRIPE_KEY",
  "",
  "a\u0000b",
  "half of a pair \uD83D",
  "x".repeat(5000),
  "x".repeat(5001),
  // The limit is in the middle of the emoji.
  `${"x".repeat(4999)}😀 and more`,
  // It is cut to the same text as the one with 5,001 times `x`.
  `${"x".repeat(5000)}y`,
] as const;
const text = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...TEXTS) },
  { weight: 1, arbitrary: fc.string({ unit: "binary", maxLength: 6 }) },
);

interface Recorded {
  readonly actor: Actor;
  readonly action: string;
  readonly target: string;
  readonly outcome: AuditEvent["outcome"] | undefined;
  readonly detail: Readonly<Record<string, unknown>> | undefined;
}
const anyValue = fc.oneof(text, fc.double({ noNaN: true, noDefaultInfinity: true }), fc.boolean());
const shownText = (value: string) => {
  const cut =
    value.length > 5000
      ? `${value.slice(0, 5000)}… (${value.length - 5000} more characters)`
      : value;
  return Array.from(cut, (point) =>
    point === "\u0000" || /^[\uD800-\uDFFF]$/u.test(point) ? "\uFFFD" : point,
  ).join("");
};
const nested = fc.oneof(
  anyValue,
  fc.array(anyValue, { maxLength: 3 }),
  fc.dictionary(text, fc.oneof(anyValue, fc.array(anyValue, { maxLength: 2 }), fc.constant(null)), {
    maxKeys: 2,
    noNullPrototype: true,
  }),
);
const recorded: fc.Arbitrary<Recorded> = fc.record({
  actor: fc.record({
    type: fc.constantFrom("user" as const, "agent" as const, "system" as const),
    id: fc.constantFrom("usr_1", "usr_2", null),
    name: text,
  }),
  action: fc.constantFrom("secret.read", "tool.call"),
  target: text,
  outcome: fc.constantFrom<Recorded["outcome"]>(undefined, "ok", "denied", "pending", "error"),
  detail: fc.option(
    fc.dictionary(text, fc.oneof(text, fc.constant(undefined), nested), {
      maxKeys: 3,
      noNullPrototype: true,
    }),
    { nil: undefined },
  ),
});

interface Filter {
  readonly action: string | null;
  readonly actorId: string | null;
  readonly outcome: string | null;
  readonly before: number | null;
  readonly limit: number;
}
interface Records {
  readonly entries: ReadonlyArray<Recorded>;
  readonly filter: Filter;
}

const shownValue = (value: unknown): unknown => {
  if (typeof value === "string") return shownText(value);
  if (Array.isArray(value)) return value.map(shownValue);
  if (typeof value !== "object" || value === null) return value === 0 ? 0 : value;
  const shown = new Map<string, unknown>();
  for (const [key, item] of Object.entries(value)) {
    const name = shownText(key);
    const names = [name, ...Array.from({ length: 9 }, (_, at) => `${name} (${at + 2})`)];
    shown.set(names.find((each) => !shown.has(each)) ?? "", shownValue(item));
  }
  return Object.fromEntries([...shown].filter(([, item]) => item !== undefined));
};

const plain: Recorded = {
  actor: { type: "user", id: "usr_1", name: "Ada" },
  action: "secret.read",
  target: "STRIPE_KEY",
  outcome: undefined,
  detail: undefined,
};
const everything: Filter = {
  action: null,
  actorId: null,
  outcome: null,
  before: null,
  limit: 100,
};

oracleProperty<Records, ReadonlyArray<unknown>>({
  id: "audit/records",
  owns: ["src/services/audit.ts"],
  law: {
    statement:
      "For all entries, whatever their texts and details contain, the list shows what was recorded, the newest first, and only what the filter asks for. Keys that become equal get a number. The log is valid.",
    authority:
      'docs/security.md, "Audit log", and "Limits": texts of an entry are cut after 5,000 characters, and keys that become equal get a number.',
    limits: "Details with at most two levels.",
  },
  histories: {
    arbitrary: fc.record({
      entries: fc.array(recorded, { maxLength: 8 }),
      filter: fc.record({
        action: fc.constantFrom(null, null, "secret.read", "tool.call"),
        actorId: fc.constantFrom(null, null, "usr_1", "usr_2"),
        outcome: fc.constantFrom(null, null, "denied", "error", "pending", "ok"),
        before: fc.constantFrom(null, null, 1, 3, 8, 9),
        limit: fc.constantFrom(100, 100, 2, 1),
      }),
    }),
    runs: 60,
    fixedSeeds: [1],
    states: [
      "cut",
      "replaced",
      "equal keys",
      "filtered",
      "limited",
      "empty",
      "multiple pages",
      "combined filters",
      "empty page",
    ],
    constructed: [
      {
        name: "a long name and a NUL in the arguments",
        enters: ["cut", "replaced"],
        build: () => ({
          entries: [
            { ...plain, target: TEXTS[6] },
            { ...plain, detail: { args: { [TEXTS[2]]: [TEXTS[3], 1e21] } } },
          ],
          filter: everything,
        }),
      },
      {
        name: "arguments whose names are equal in the log",
        enters: ["equal keys"],
        build: () => ({
          entries: [
            { ...plain, detail: { args: { [TEXTS[5]]: "first", [TEXTS[7]]: "second" } } },
            { ...plain, detail: { "x\u0000": "a", "x\uFFFD (2)": "b", "x\uFFFD": "c" } },
          ],
          filter: everything,
        }),
      },
      {
        name: "a page of one kind of entry",
        enters: ["filtered", "limited"],
        build: () => ({
          entries: [
            plain,
            { ...plain, outcome: "denied" },
            { ...plain, action: "tool.call" },
            plain,
            { ...plain, actor: { type: "agent", id: "usr_2", name: "Claude" } },
          ],
          filter: { ...everything, action: "secret.read", actorId: "usr_1", limit: 2 },
        }),
      },
      {
        name: "one entry per page with all four filters",
        enters: ["multiple pages", "combined filters"],
        build: () => ({
          entries: [
            plain,
            { ...plain, outcome: "error" },
            { ...plain, action: "tool.call" },
            { ...plain, outcome: "ok" },
            { ...plain, actor: { type: "user", id: "usr_2", name: "Grace" } },
            { ...plain, outcome: "pending" },
            plain,
            plain,
          ],
          filter: { action: "secret.read", actorId: "usr_1", outcome: "ok", before: 8, limit: 1 },
        }),
      },
      {
        name: "there is nothing before the first entry",
        enters: ["empty page"],
        build: () => ({ entries: [plain], filter: { ...everything, before: 1 } }),
      },
      {
        name: "nothing happened yet",
        enters: ["empty"],
        build: () => ({ entries: [], filter: everything }),
      },
    ],
  },
  reached: ({ entries, filter }, _, expected) => {
    const all = JSON.stringify(entries);
    return [
      ...(entries.some(({ target }) => target.length > 5000) ? ["cut"] : []),
      ...(all.includes("\\u0000") || all.includes("\\ud83d") ? ["replaced"] : []),
      ...(JSON.stringify(shownValue(entries.map(({ detail }) => detail ?? {}))).includes(' (2)":')
        ? ["equal keys"]
        : []),
      ...(filter.action !== null && entries.some(({ action }) => action !== filter.action)
        ? ["filtered"]
        : []),
      ...(entries.length > filter.limit ? ["limited"] : []),
      ...(entries.length === 0 ? ["empty"] : []),
      ...(entries.length > 0 && expected.length === 0 ? ["empty page"] : []),
      ...(expected.length > filter.limit ? ["multiple pages"] : []),
      ...(Object.values(filter).every((value) => value !== null) && expected.length > 0
        ? ["combined filters"]
        : []),
    ];
  },
  model: ({ entries, filter }) =>
    entries
      .map((entry, index) => ({
        seq: index + 1,
        minute: index,
        actorType: entry.actor.type,
        actorId: entry.actor.id,
        actorName: shownText(entry.actor.name),
        action: entry.action,
        target: shownText(entry.target),
        outcome: entry.outcome ?? "ok",
        detail: shownValue(entry.detail ?? {}),
      }))
      .filter(
        (entry) =>
          (filter.action === null || entry.action === filter.action) &&
          (filter.actorId === null || entry.actorId === filter.actorId) &&
          (filter.outcome === null || entry.outcome === filter.outcome) &&
          (filter.before === null || entry.seq < filter.before),
      )
      .toReversed(),
  driver: ({ entries, filter }, observe) =>
    attemptAsync(observe, async () => {
      const { run, Audit } = await services.get();
      const [organizationId, other] = [newOrganization(), newOrganization()];
      await run(
        Effect.gen(function* () {
          const audit = yield* Audit;
          const start = yield* Clock.currentTimeMillis;
          for (const { outcome, detail, ...entry } of entries) {
            yield* audit.record({
              organizationId,
              ...entry,
              ...(outcome === undefined ? {} : { outcome }),
              ...(detail === undefined ? {} : { detail }),
            });
            yield* audit.record({ ...plain, outcome: "error", detail: {}, organizationId: other });
            yield* TestClock.adjust("1 minute");
          }
          const page = (before: number | undefined) =>
            audit.list({
              organizationId,
              limit: filter.limit,
              before,
              action: filter.action ?? undefined,
              actorId: filter.actorId ?? undefined,
              outcome: filter.outcome ?? undefined,
            });
          let listed = yield* page(filter.before ?? undefined);
          const all = [...listed];
          observe("first page", listed.length);
          // A repeated cursor must fail the comparison instead of keeping the test alive.
          while (listed.length === filter.limit && all.length <= entries.length) {
            listed = yield* page(listed.at(-1)?.seq);
            all.push(...listed);
          }
          observe(
            "listed",
            all.map((entry) => {
              const { hash: _, at: written, ...rest } = entry;
              return { ...rest, minute: (Date.parse(written) - start) / 60_000 };
            }),
          );
          observe("hashes", new Set(all.map((entry) => entry.hash)).size);
          observe("check", yield* audit.verify({ organizationId }));
        }),
      );
    }),
  check: ({ entries, filter }, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "records", seen.get("error"), undefined) ??
      differs(
        "first page",
        "records",
        seen.get("first page"),
        Math.min(filter.limit, expected.length),
      ) ??
      differs("listed", "records", seen.get("listed"), expected) ??
      differs("hashes", "records", seen.get("hashes"), expected.length) ??
      differs("check", "untouched", seen.get("check"), {
        valid: true,
        entries: entries.length,
        brokenAt: null,
      }) ??
      pass
    );
  },
  calibrations: [
    {
      name: "an entry is not in the list",
      law: "records",
      history: { constructed: "a long name and a NUL in the arguments" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "listed" && Array.isArray(entry.value)
            ? { ...entry, value: entry.value.slice(1) }
            : entry,
        ),
    },
  ],
});

const FIELDS = [
  "at",
  "actor_type",
  "actor_id",
  "actor_name",
  "action",
  "target",
  "outcome",
  "detail",
  "hash",
] as const;

/** The lowest number that the database can store. */
const FAR_BEFORE = -(2 ** 63);

/** The numbers count from the first entry and start again after the last one. */
interface Tampering {
  readonly entries: number;
  readonly edit: {
    readonly entry: number;
    readonly field: (typeof FIELDS)[number];
    /** Also writes the hash that fits to the edited entry. */
    readonly rehash: boolean;
  } | null;
  readonly remove: number | null;
  readonly swap: readonly [number, number] | null;
  /** A copy of an entry somewhere before the first one, right after the last one, or further away. */
  readonly copy: {
    readonly entry: number;
    readonly to: "before" | "far before" | "after" | "far";
  } | null;
  readonly head:
    | null
    | { readonly is: "removed" }
    | { readonly is: "another hash" }
    /** The place of an earlier entry, with its real hash. */
    | { readonly is: "back"; readonly to: number };
}

const untouched: Tampering = {
  entries: 3,
  edit: null,
  remove: null,
  swap: null,
  copy: null,
  head: null,
};
const place = fc.nat({ max: 5 });
const rarely = <A>(arbitrary: fc.Arbitrary<A>) =>
  fc.oneof({ weight: 2, arbitrary: fc.constant(null) }, { weight: 1, arbitrary });

/** Rows as pairs of the number and what is there now, and the place that the head names. */
interface Table {
  readonly rows: ReadonlyMap<number, { readonly entry: number; readonly edited: string }>;
  readonly head: { readonly seq: number; readonly hash: "of the entry" | "another" };
}
const at = (index: number, entries: number) => (index % entries) + 1;

const tableOf = ({ entries, edit, remove, swap, copy, head }: Tampering): Table => {
  const rows = new Map(
    Array.from({ length: entries }, (_, index) => [index + 1, { entry: index + 1, edited: "no" }]),
  );
  if (entries === 0) return { rows, head: { seq: 0, hash: "of the entry" } };
  // The hash that fits to an entry that nobody edited is the one it had.
  if (edit && !(edit.rehash && edit.field === "hash")) {
    const entry = at(edit.entry, entries);
    rows.set(entry, { entry, edited: edit.rehash ? "with its hash" : "yes" });
  }
  const copied = copy && rows.get(at(copy.entry, entries));
  if (copied)
    rows.set(
      { before: 0, after: entries + 1, far: entries + 3, "far before": FAR_BEFORE }[copy.to],
      copied,
    );
  if (remove !== null) rows.delete(at(remove, entries));
  if (swap) {
    const [one, two] = [at(swap[0], entries), at(swap[1], entries)];
    const [first, second] = [rows.get(one), rows.get(two)];
    rows.delete(one);
    rows.delete(two);
    if (first) rows.set(two, first);
    if (second) rows.set(one, second);
  }
  if (head?.is === "removed") return { rows, head: { seq: 0, hash: "of the entry" } };
  if (head?.is === "back") {
    return { rows, head: { seq: at(head.to, entries), hash: "of the entry" } };
  }
  return { rows, head: { seq: entries, hash: head ? "another" : "of the entry" } };
};

/** The first number where something is wrong, or null. */
const wrongAt = ({ rows, head }: Table) => {
  const lowest = Math.min(...rows.keys(), 1);
  if (lowest < 1) return lowest;
  let seq = 1;
  for (; seq <= head.seq; seq += 1) {
    const row = rows.get(seq);
    const isNext = rows.get(seq - 1)?.edited !== "with its hash";
    if (row?.entry !== seq || row.edited === "yes" || !isNext) return seq;
  }
  // The head knows the hash that the last entry had.
  if (head.hash === "another" || rows.get(head.seq)?.edited === "with its hash") return head.seq;
  return Math.max(...rows.keys(), 0) > head.seq ? seq : null;
};

oracleProperty<Tampering, { readonly brokenAt: number | null }>({
  id: "audit/tampering",
  owns: ["src/services/audit.ts"],
  law: {
    statement:
      "For every edited, removed, swapped, or added row and every change of the head, the check fails and names the first entry that does not fit. Without a change it is valid.",
    authority:
      'docs/security.md, "Audit log": the log shows whether somebody changed, removed or added an entry, except when they also compute the chain up to the newest entry.',
    limits: "One change of each kind.",
  },
  histories: {
    arbitrary: fc.record({
      // The check reads a thousand entries at a time.
      entries: fc.constantFrom(0, 1, 2, 3, 4, 5, 3, 4, 5, 1001),
      edit: rarely(
        fc.record({ entry: place, field: fc.constantFrom(...FIELDS), rehash: fc.boolean() }),
      ),
      remove: rarely(place),
      swap: rarely(fc.tuple(place, place)),
      copy: rarely(
        fc.record({
          entry: place,
          to: fc.constantFrom(
            "before" as const,
            "far before" as const,
            "after" as const,
            "far" as const,
          ),
        }),
      ),
      head: rarely(
        fc.oneof(
          fc.record({ is: fc.constantFrom("removed" as const, "another hash" as const) }),
          fc.record({ is: fc.constant("back" as const), to: place }),
        ),
      ),
    }),
    runs: 80,
    fixedSeeds: [1],
    states: [
      "untouched",
      "edited",
      "edited with its hash",
      "removed",
      "last one removed",
      "swapped",
      "added",
      "added before the first",
      "added far before the first",
      "head removed",
      "head set back",
      "another hash in the head",
      "end removed with the head",
      "more than one page",
    ],
    constructed: [
      { name: "nobody touched it", enters: ["untouched"], build: () => untouched },
      ...FIELDS.map((field) => ({
        name: `another ${field}`,
        enters: ["edited"],
        build: (): Tampering => ({ ...untouched, edit: { entry: 1, field, rehash: false } }),
      })),
      {
        name: "an edited entry with a hash that fits",
        enters: ["edited with its hash"],
        build: () => ({ ...untouched, edit: { entry: 1, field: "target", rehash: true } }),
      },
      {
        name: "the last entry is edited and has a hash that fits",
        enters: ["edited with its hash"],
        build: () => ({ ...untouched, edit: { entry: 2, field: "target", rehash: true } }),
      },
      {
        name: "an entry in the middle is gone",
        enters: ["removed"],
        build: () => ({ ...untouched, remove: 1 }),
      },
      {
        name: "the last entry is gone",
        enters: ["last one removed"],
        build: () => ({ ...untouched, remove: 2 }),
      },
      {
        name: "two entries changed places",
        enters: ["swapped"],
        build: () => ({ ...untouched, swap: [1, 2] }),
      },
      {
        name: "somebody added an entry at the end",
        enters: ["added"],
        build: () => ({ ...untouched, copy: { entry: 2, to: "after" } }),
      },
      {
        name: "somebody added an entry before the first one",
        enters: ["added before the first"],
        build: () => ({ ...untouched, copy: { entry: 0, to: "before" } }),
      },
      {
        name: "somebody added an entry far before the first one",
        enters: ["added far before the first"],
        build: () => ({ ...untouched, copy: { entry: 0, to: "far before" } }),
      },
      {
        name: "the head is gone",
        enters: ["head removed"],
        build: () => ({ ...untouched, head: { is: "removed" } }),
      },
      {
        name: "the head names an earlier entry",
        enters: ["head set back"],
        build: () => ({ ...untouched, head: { is: "back", to: 0 } }),
      },
      {
        name: "the head has another hash",
        enters: ["another hash in the head"],
        build: () => ({ ...untouched, head: { is: "another hash" } }),
      },
      {
        name: "the last entry is gone, and the head knows it",
        enters: ["end removed with the head"],
        build: () => ({ ...untouched, remove: 2, head: { is: "back", to: 1 } }),
      },
      {
        name: "a thousand entries and one more",
        enters: ["more than one page"],
        build: () => ({ ...untouched, entries: 1001 }),
      },
    ],
  },
  reached: (tampering) => {
    const { entries, edit, remove, swap, copy, head } = tampering;
    if (entries === 0) return [];
    const isUntouched = !edit && remove === null && !swap && !copy && !head;
    const last = remove !== null && at(remove, entries) === entries;
    const states: ReadonlyArray<readonly [string, boolean]> = [
      ["untouched", isUntouched],
      ["edited", edit !== null && !edit.rehash],
      ["edited with its hash", edit !== null && edit.rehash && edit.field !== "hash"],
      ["removed", remove !== null && !last],
      ["last one removed", last && !head],
      ["swapped", swap !== null && at(swap[0], entries) !== at(swap[1], entries)],
      ["added", copy?.to === "after" || copy?.to === "far"],
      ["added before the first", copy?.to === "before"],
      ["added far before the first", copy?.to === "far before"],
      ["head removed", head?.is === "removed"],
      ["head set back", head?.is === "back" && at(head.to, entries) < entries],
      ["another hash in the head", head?.is === "another hash"],
      [
        "end removed with the head",
        last && head?.is === "back" && at(head.to, entries) === entries - 1,
      ],
      ["more than one page", entries > 1000],
    ];
    return states.flatMap(([state, entered]) => (entered ? [state] : []));
  },
  model: (tampering) => ({ brokenAt: wrongAt(tableOf(tampering)) }),
  driver: ({ entries, edit, remove, swap, copy, head }, observe) =>
    attemptAsync(observe, async () => {
      const { run, query, Audit } = await services.get();
      const organizationId = newOrganization();
      await run(
        Effect.gen(function* () {
          const audit = yield* Audit;
          const now = new Date(yield* Clock.currentTimeMillis).toISOString();
          const small = Math.min(entries, 5);
          yield* Effect.forEach(Array.from({ length: small }), (_, index) =>
            audit.record({ ...plain, organizationId, target: `KEY_${index}`, detail: { index } }),
          );
          // Writing a thousand entries one by one takes seconds, so the rest comes in one statement.
          const [last] = yield* audit.list({ organizationId, limit: 1 });
          let previous = last?.hash ?? "";
          const rest: Array<unknown> = [];
          for (let seq = small + 1; seq <= entries; seq += 1) {
            const entry = {
              seq,
              at: now,
              actorType: "user",
              actorId: "usr_1",
              actorName: "Ada",
              action: "secret.read",
              target: `KEY_${seq}`,
              outcome: "ok",
              detail: {},
            };
            const event = canonicalJson({ organizationId, ...entry });
            const before = previous;
            previous = yield* Effect.promise(() => sha256(`${before}\n${event}`));
            rest.push({
              org_id: organizationId,
              seq,
              at: now,
              actor_type: entry.actorType,
              actor_id: entry.actorId,
              actor_name: entry.actorName,
              action: entry.action,
              target: entry.target,
              outcome: entry.outcome,
              detail: {},
              hash: previous,
            });
          }
          yield* Effect.promise(async () => {
            if (rest.length > 0) {
              await query(
                `insert into al_audit select * from json_populate_recordset(null::al_audit, $1::json)`,
                [JSON.stringify(rest)],
              );
              await query(`update al_audit_head set seq = $2, hash = $3 where org_id = $1`, [
                organizationId,
                entries,
                previous,
              ]);
            }
            if (entries === 0) return;
            const hashes = await query(
              `select seq, hash from al_audit where org_id = $1 and seq <= 6 order by seq`,
              [organizationId],
            );
            if (edit) {
              const seq = at(edit.entry, entries);
              const value = {
                at: "at + interval '1 millisecond'",
                actor_id: "null",
                detail: `'{"index": "0"}'::jsonb`,
              }[String(edit.field)];
              await query(
                `update al_audit set ${edit.field} = ${value ?? "'other'"}
                 where org_id = $1 and seq = $2`,
                [organizationId, seq],
              );
              if (edit.rehash) {
                const [row] = await query(`select * from al_audit where org_id = $1 and seq = $2`, [
                  organizationId,
                  seq,
                ]);
                const event = canonicalJson({
                  organizationId,
                  seq,
                  at: row.at.toISOString(),
                  actorType: row.actor_type,
                  actorId: row.actor_id,
                  actorName: row.actor_name,
                  action: row.action,
                  target: row.target,
                  outcome: row.outcome,
                  detail: row.detail,
                });
                await query(`update al_audit set hash = $3 where org_id = $1 and seq = $2`, [
                  organizationId,
                  seq,
                  await sha256(`${hashes[seq - 2]?.hash ?? ""}\n${event}`),
                ]);
              }
            }
            if (copy) {
              const to = {
                before: 0,
                // The smallest number that the database can store.
                "far before": "-9223372036854775808",
                after: entries + 1,
                far: entries + 3,
              }[copy.to];
              await query(
                `insert into al_audit select org_id, $3, at, actor_type, actor_id, actor_name,
                   action, target, outcome, detail, hash
                 from al_audit where org_id = $1 and seq = $2`,
                [organizationId, at(copy.entry, entries), to],
              );
            }
            if (remove !== null) {
              await query(`delete from al_audit where org_id = $1 and seq = $2`, [
                organizationId,
                at(remove, entries),
              ]);
            }
            if (swap) {
              const [one, two] = [at(swap[0], entries), at(swap[1], entries)];
              for (const [from, to] of [
                [one, -one],
                [two, one],
                [-one, two],
              ]) {
                await query(`update al_audit set seq = $3 where org_id = $1 and seq = $2`, [
                  organizationId,
                  from,
                  to,
                ]);
              }
            }
            if (head?.is === "removed") {
              await query(`delete from al_audit_head where org_id = $1`, [organizationId]);
            }
            if (head?.is === "another hash") {
              await query(`update al_audit_head set hash = 'other' where org_id = $1`, [
                organizationId,
              ]);
            }
            if (head?.is === "back") {
              const seq = at(head.to, entries);
              await query(`update al_audit_head set seq = $2, hash = $3 where org_id = $1`, [
                organizationId,
                seq,
                hashes[seq - 1]?.hash,
              ]);
            }
          });
          observe("check", yield* audit.verify({ organizationId }));
        }),
      );
    }),
  check: (tampering, observations, { brokenAt }) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "tampering", seen.get("error"), undefined) ??
      differs("check", "tampering", seen.get("check"), {
        valid: brokenAt === null,
        // How many entries fit, from the first one on.
        entries: brokenAt === null ? tableOf(tampering).head.seq : Math.max(0, brokenAt - 1),
        brokenAt,
      }) ??
      pass
    );
  },
  calibrations: [
    {
      name: "nobody sees that an entry is gone",
      law: "tampering",
      history: { constructed: "an entry in the middle is gone" },
      corrupt: () => [{ checkpoint: "check", value: { valid: true, entries: 3, brokenAt: null } }],
    },
  ],
});

class Refused extends Data.TaggedError("Refused") {}

/** What happens to the database at the end of each kind of change. */
const CHANGES = {
  alone: "An entry without a change around it.",
  saved: "A change with two entries.",
  refused: "A change that fails after two entries.",
  "not committed": "A change that the database refuses at its end.",
  "part of a saved one": "A change with one entry inside of another one with one entry.",
  "part of a refused one": "The same, and the outer one fails after the inner one is done.",
  "refused part of a saved one": "The inner one fails, and the outer one goes on.",
} as const;
type Change = keyof typeof CHANGES;
const changes = Object.keys(CHANGES).filter((name): name is Change => name in CHANGES);

/** What the first of two sinks does with the first entries that it gets. */
const SINKS = {
  "takes them": "It has them.",
  fails: "It fails once.",
  breaks: "It fails once, with an answer that nobody can read.",
  hangs: "It does not answer once.",
  "is down": "It fails until the server starts again.",
  "refuses one": "It will never take one of them, and says so.",
  "is slow": "It takes too long for more entries at once than it can.",
} as const;
type Sink = keyof typeof SINKS;
const sinkKinds = Object.keys(SINKS).filter((name): name is Sink => name in SINKS);

interface Copies {
  /** Entries before the changes. A sink gets a hundred at a time. */
  readonly backlog: number;
  readonly changes: ReadonlyArray<Change>;
  readonly sink: Sink;
  /** How many entries a slow sink can take at once. */
  readonly capacity: number;
  /** What else there is on the same database. */
  readonly other:
    | "nothing"
    | "a server that sends too"
    | "a server that stopped while it sent"
    | "a server that takes over"
    | "an organization that never stops"
    | "a host that ends each request";
}

const namesOf = (change: Change, index: number): ReadonlyArray<string> => {
  switch (change) {
    case "alone":
      return [`${index}`];
    case "saved":
      return [`${index}a`, `${index}b`];
    case "part of a saved one":
      return [`${index} outer`, `${index} inner`];
    case "refused part of a saved one":
      return [`${index} outer`];
    case "refused":
    case "not committed":
    case "part of a refused one":
      return [];
  }
};

const alone: Omit<Copies, "changes"> = {
  backlog: 0,
  sink: "takes them",
  capacity: 9,
  other: "nothing",
};

oracleProperty<Copies, ReadonlyArray<string>>({
  id: "audit/copies",
  owns: ["src/services/audit.ts", "src/services/audit-delivery.ts"],
  law: {
    statement:
      "For every order of changes, a sink gets each saved entry, with its hash and in the order of the log, at most a hundred at a time, and nothing about a change that was not saved. When it fails or hangs, the same entries come again, also from a server that starts later, and fewer at once when it was too slow for them. An entry that it took or refused does not come again. It stops neither a change nor the other sink, and an organization that never stops writing does not stop the others.",
    authority:
      'docs/security.md, "Audit log": a change and its entry are saved together, or neither, and what a sink gets. Decision by Andre Landgraf (GitHub andrelandgraf), 2026-12-30: a sink gets each entry at least once.',
    limits:
      "Changes one after the other. A server that stops between the answer of a sink and the saved position sends those entries twice, which no history does.",
  },
  histories: {
    arbitrary: fc.record({
      backlog: fc.constantFrom(0, 0, 0, 0, 0, 0, 0, 100, 101, 201),
      changes: fc.array(fc.constantFrom(...changes), { minLength: 1, maxLength: 7 }),
      sink: fc.constantFrom(...sinkKinds),
      capacity: fc.constantFrom(1, 9, 40),
      other: fc.constantFrom<Copies["other"]>(
        "nothing",
        "a server that sends too",
        "a server that stopped while it sent",
        "a server that takes over",
        "an organization that never stops",
        "a host that ends each request",
      ),
    }),
    runs: 30,
    fixedSeeds: [1],
    states: [
      ...changes,
      ...sinkKinds,
      "more than one batch",
      "a server that sends too",
      "a server that stopped while it sent",
      "a server that takes over",
      "an organization that never stops",
      "a host that ends each request",
    ],
    constructed: [
      {
        name: "one change of each kind",
        enters: [...changes, "takes them"],
        build: () => ({ ...alone, changes }),
      },
      ...sinkKinds.map((sink) => ({
        name: `the first sink: ${sink}`,
        enters: [sink],
        build: (): Copies => ({
          ...alone,
          // Nothing comes after the entries, so only another attempt can bring them.
          changes: ["refused", "saved"],
          sink,
        }),
      })),
      {
        name: "a long log and a sink that is down",
        enters: ["more than one batch"],
        build: () => ({ ...alone, backlog: 201, changes: ["alone"], sink: "is down" }),
      },
      {
        name: "two servers",
        enters: ["a server that sends too"],
        build: () => ({
          ...alone,
          backlog: 101,
          changes: ["saved", "alone"],
          other: "a server that sends too",
        }),
      },
      {
        name: "another server stopped while it sent",
        enters: ["a server that stopped while it sent"],
        build: () => ({
          ...alone,
          changes: ["saved", "alone"],
          other: "a server that stopped while it sent",
        }),
      },
      {
        name: "another server stopped, and only its end brings the entries",
        enters: ["a server that stopped while it sent"],
        build: () => ({
          ...alone,
          changes: ["alone"],
          other: "a server that stopped while it sent",
        }),
      },
      {
        name: "a long log and a slow sink",
        enters: ["is slow", "more than one batch"],
        build: () => ({ ...alone, backlog: 201, changes: ["alone"], sink: "is slow" }),
      },
      {
        name: "a sink that takes one entry at a time",
        enters: ["is slow"],
        build: () => ({ ...alone, changes: ["saved", "saved"], sink: "is slow", capacity: 1 }),
      },
      {
        name: "a slow sink of a host that ends each request",
        enters: ["is slow", "a host that ends each request"],
        build: () => ({
          ...alone,
          backlog: 201,
          changes: ["alone"],
          sink: "is slow",
          other: "a host that ends each request",
        }),
      },
      {
        name: "another organization writes whenever a sink takes its entries",
        enters: ["an organization that never stops"],
        build: () => ({ ...alone, changes: ["saved"], other: "an organization that never stops" }),
      },
      {
        name: "another server takes over from one that starts again",
        enters: ["a server that takes over"],
        build: () => ({
          ...alone,
          backlog: 201,
          changes: ["alone"],
          sink: "is down",
          other: "a server that takes over",
        }),
      },
      {
        name: "another server takes over after the first batch",
        enters: ["a server that takes over"],
        build: () => ({
          ...alone,
          backlog: 201,
          changes: ["alone"],
          other: "a server that takes over",
        }),
      },
    ],
  },
  reached: ({ backlog, changes: made, sink, other }, _, expected) => [
    ...made,
    ...(expected.length > 0 ? [sink] : []),
    ...(backlog > 100 ? ["more than one batch"] : []),
    ...(other !== "nothing" && expected.length > 0 ? [other] : []),
  ],
  model: ({ backlog, changes: made }) => [
    ...Array.from({ length: backlog }, (_, index) => `before ${index}`),
    ...made.flatMap(namesOf),
  ],
  driver: ({ backlog, changes: made, sink, capacity, other }, observe) =>
    attemptAsync(observe, async () => {
      const { run, query, sinks, onAnotherServer, Audit, AuditDelivery } = await services.get();
      const organizationId = newOrganization();
      await query(`create table if not exists test_reference (id int primary key,
        other int references test_reference deferrable initially deferred)`);
      // The other histories in this database are over.
      await query(`insert into al_audit_sink (sink, org_id, seq)
        select sink, org_id, seq from al_audit_head cross join (values ('first'), ('second')) s (sink)
        on conflict (sink, org_id) do update set seq = excluded.seq, lease = null`);
      const first: Array<AuditEvent> = [];
      const second: Array<AuditEvent> = [];
      const batches: Array<number> = [];
      let attempts = 0;
      let isDown = sink === "is down";
      let hanging = 0;
      const hang = async (signal: AbortSignal) => {
        hanging += 1;
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        hanging -= 1;
        throw signal.reason;
      };
      let clock: Pick<Clock.Clock, "currentTimeMillisUnsafe">;
      const isEnding = other === "a host that ends each request";
      let isSending = !isEnding;
      const busy = newOrganization();
      /** The first sink hangs on their entries, for as many organizations as it gets at once. */
      const stuck = isEnding ? Array.from({ length: 4 }, newOrganization) : [];
      let isStuck = true;
      /** Whether these entries are of the other organization, which then writes the next one. */
      const isBusy = async (events: ReadonlyArray<AuditEvent>) => {
        if (events[0]?.organizationId !== busy) return false;
        await query(
          `with head as (update al_audit_head set seq = seq + 1 where org_id = $1 returning seq)
          insert into al_audit (org_id, seq, at, actor_type, actor_name, action, target, outcome, detail, hash)
          select $1, seq, now(), 'system', 'Busy', 'test', '', 'ok', '{}', '' from head`,
          [busy],
        );
        return true;
      };
      sinks.first = async (events, { signal }) => {
        // The host ended the changes before the server sent something.
        if (!isSending) throw new Error("It is down");
        if (await isBusy(events)) return undefined;
        if (events.some((entry) => stuck.includes(entry.organizationId))) {
          return isStuck ? hang(signal) : undefined;
        }
        attempts += 1;
        batches.push(events.length);
        if (isDown || (sink === "fails" && attempts === 1)) throw new Error("It is down");
        if (sink === "breaks" && attempts === 1) {
          return {
            rejected: 1,
            get reason(): string {
              throw new Error("It is broken");
            },
          };
        }
        if (sink === "hangs" && attempts === 1) await hang(signal);
        if (sink === "is slow" && events.length > capacity) {
          // It has a shorter limit of its own, which it does not always keep.
          if (attempts % 2 === 0) throw new DOMException("Too slow", "TimeoutError");
          await hang(signal);
        }
        if (other === "a server that takes over" && first.length === 0) {
          // The host stopped this server for so long that another one sent the same entries.
          await query(
            `update al_audit_sink set lease = 'another', leased_until = $1, seq = $2
            where sink = 'first' and org_id = $3`,
            [
              new Date(clock.currentTimeMillisUnsafe() + 60_000),
              events.at(-1)?.seq,
              organizationId,
            ],
          );
        }
        first.push(...events);
        return sink === "refuses one" ? { rejected: 1, reason: "It is too old" } : undefined;
      };
      sinks.second = async (events) => {
        if (!isSending) throw new Error("It is down");
        if (await isBusy(events)) return;
        if (events.some((entry) => stuck.includes(entry.organizationId))) return;
        batches.push(events.length);
        second.push(...events);
      };
      const live = (duration: `${number} millis`) => TestClock.withLive(Effect.sleep(duration));
      /** Lets the time of the server pass until this is true, or for an hour. */
      const waitUntil = (isTrue: () => boolean) =>
        Effect.gen(function* () {
          for (let waits = 0; !isTrue() && waits < 720; waits += 1) {
            yield* TestClock.adjust("5 seconds");
            yield* live("3 millis");
          }
        });

      let entries = 0;
      const isEverywhere = () => (isDown || first.length >= entries) && second.length >= entries;
      /** A server that ends before it stored the position sends the same entries again. */
      const isStoring = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leases = yield* sql`select 1 from al_audit_sink
          where ${sql.in("org_id", [organizationId, ...stuck])} and lease like 'lease%'`;
        return leases.length > hanging;
      });

      await run(
        Effect.gen(function* () {
          const audit = yield* Audit;
          const sql = yield* SqlClient.SqlClient;
          clock = yield* Clock.Clock;
          if (other === "a server that stopped while it sent") {
            const until = new Date((yield* Clock.currentTimeMillis) + 3 * 60_000);
            yield* sql`insert into al_audit_sink (sink, org_id, seq, lease, leased_until, timeouts)
              select sink, ${organizationId}, 0, 'stopped', ${until}, 2000
              from (values ('first'), ('second')) s (sink)`;
          }
          const record = (target: string) =>
            audit.record({ ...plain, detail: {}, outcome: "ok", organizationId, target });
          const change = (kind: Change, index: number) => {
            switch (kind) {
              case "alone":
                return record(`${index}`);
              case "saved":
                return record(`${index}a`).pipe(
                  Effect.andThen(record(`${index}b`)),
                  audit.together,
                );
              case "refused":
                return record(`${index}a`).pipe(
                  Effect.andThen(record(`${index}b`)),
                  Effect.andThen(new Refused()),
                  audit.together,
                );
              case "not committed":
                return record(`${index}a`).pipe(
                  // The database checks this reference with the commit.
                  Effect.andThen(sql`insert into test_reference (id, other) values (1, 2)`),
                  Effect.orDie,
                  audit.together,
                );
              case "part of a saved one":
              case "part of a refused one":
                return record(`${index} outer`).pipe(
                  Effect.andThen(record(`${index} inner`).pipe(audit.together)),
                  Effect.andThen(kind === "part of a saved one" ? Effect.void : new Refused()),
                  audit.together,
                );
              case "refused part of a saved one":
                return record(`${index} inner`).pipe(
                  Effect.andThen(new Refused()),
                  audit.together,
                  Effect.ignore,
                  Effect.andThen(record(`${index} outer`)),
                  audit.together,
                );
            }
          };
          for (const id of stuck) {
            yield* audit.record({ ...plain, detail: {}, organizationId: id, target: "" });
          }
          if (other === "an organization that never stops") {
            yield* audit.record({ ...plain, detail: {}, organizationId: busy, target: "" });
            yield* TestClock.adjust("2 seconds");
            yield* live("50 millis");
          }
          yield* Effect.forEach(
            Array.from({ length: backlog }, (_, index) => `before ${index}`),
            record,
          ).pipe(audit.together);
          for (const [index, kind] of made.entries()) {
            const fiber = yield* Effect.forkChild(
              change(kind, index).pipe(
                Effect.as("saved"),
                Effect.catchTags({
                  Refused: () => Effect.succeed("refused"),
                  Unavailable: () => Effect.succeed("not committed"),
                }),
              ),
            );
            // The time of the server stands still, so a change that waits for a sink never ends.
            for (let waits = 0; fiber.pollUnsafe() === undefined && waits < 3000; waits += 1) {
              yield* live("3 millis");
            }
            observe(`answer ${index}`, fiber.pollUnsafe() && (yield* Fiber.join(fiber)));
            // Some of the changes come while the entries of an earlier one are on their way.
            yield* TestClock.adjust("1 second");
            yield* live("3 millis");
          }
          const saved = (yield* audit.list({ organizationId, limit: 1000 })).toReversed();
          observe(
            "saved",
            saved.map(({ target }) => target),
          );
          if (other === "a server that sends too") {
            yield* onAnotherServer(Effect.flatMap(AuditDelivery, ({ deliver }) => deliver));
          }
          entries = saved.length;
          if (!isEnding) yield* waitUntil(isEverywhere);
          while (yield* isStoring) yield* live("3 millis");
        }),
      );
      isSending = true;
      const request = Effect.gen(function* () {
        const { deliver } = yield* AuditDelivery;
        clock = yield* Clock.Clock;
        const fiber = yield* Effect.forkChild(deliver.pipe(Effect.timeoutOption("45 seconds")));
        while (fiber.pollUnsafe() === undefined) {
          yield* live("3 millis");
          if (hanging > 0 && !(yield* isStoring)) yield* TestClock.adjust("45 seconds");
        }
      });
      for (let requests = 0; requests < 20 && !isEverywhere(); requests += 1) {
        if (isEnding) await run(request);
      }
      // Without another change, and without a restart when the host does not end requests.
      observe("received in time", [first.length, second.length]);
      isDown = false;
      isStuck = false;
      await run(
        Effect.gen(function* () {
          const audit = yield* Audit;
          const { deliver } = yield* AuditDelivery;
          clock = yield* Clock.Clock;
          // A server that starts sends what is left, and nothing that a sink has.
          yield* deliver;
          // The turn of a server that took over ends in this time.
          yield* TestClock.adjust("2 minutes");
          yield* deliver;
          const saved = (yield* audit.list({ organizationId, limit: 1000 })).toReversed();
          const shown = (events: ReadonlyArray<AuditEvent>) =>
            events.map(({ organizationId: organization, ...entry }, index) =>
              organization === organizationId &&
              canonicalJson(entry) === canonicalJson(saved[index])
                ? entry.target
                : "another entry",
            );
          observe("received by the first", shown(first));
          observe("received", shown(second));
          observe("largest batch", Math.max(0, ...batches) <= 100);
        }),
      );
    }),
  check: ({ changes: made, sink }, observations, expected) => {
    const seen = byCheckpoint(observations);
    for (const [index, kind] of made.entries()) {
      const answer = {
        alone: "saved",
        saved: "saved",
        refused: "refused",
        "not committed": "not committed",
        "part of a saved one": "saved",
        "part of a refused one": "refused",
        "refused part of a saved one": "saved",
      }[kind];
      const difference =
        differs("error", "copies", seen.get("error"), undefined) ??
        differs(`answer ${index}`, "copies", seen.get(`answer ${index}`), answer);
      if (difference) return difference;
    }
    return (
      differs("saved", "copies", seen.get("saved"), expected) ??
      differs("received in time", "copies", seen.get("received in time"), [
        sink === "is down" ? 0 : expected.length,
        expected.length,
      ]) ??
      differs("received", "copies", seen.get("received"), expected) ??
      differs("received by the first", "copies", seen.get("received by the first"), expected) ??
      differs("largest batch", "copies", seen.get("largest batch"), true) ??
      pass
    );
  },
  calibrations: [
    {
      name: "entries that a sink did not take are lost",
      law: "copies",
      history: { constructed: "the first sink: fails" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "received by the first" ? { ...entry, value: [] } : entry,
        ),
    },
    {
      name: "a sink gets an entry of a change that was not saved",
      law: "copies",
      history: { constructed: "one change of each kind" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "received" && Array.isArray(entry.value)
            ? { ...entry, value: [...entry.value, "another entry"] }
            : entry,
        ),
    },
  ],
});
