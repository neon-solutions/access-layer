/*
This oracle owns how people write down when a secret expires, and what an agent reads about it. It
owns `src/core/time.ts`, `src/cli/expiry.ts` and `src/mcp/secret-text.ts`.

```ts
parseInstant("2027-02-28T10:00:00+02:00") // → 1803801600000
parseInstant("2027-02-29T10:00:00Z")      // → NaN, because 2027 has no 29 February
parseExpiry("30d", now)                   // → 30 days after now
describeSecret({ …, expiresAt: "2027-01-31T09:00:00.000Z" }, now)
// → "billing/KEY [read]\n  expires 2027-01-31 09:00 UTC (in 45 minutes)"
```

`Date.parse` takes `2027-02-31` and gives 3 March. Somebody who makes a mistake in a date gets a
secret that expires on another day, and nobody notices before it stops working.

The laws:

- "calendar": For every text, a time is accepted exactly when the calendar has its day and the clock
  has its time, and it is the same moment in UTC. README, "Give a secret to a program".
- "duration": For every number and unit, a duration has that many minutes, hours, days or weeks.
  README, the same section.
- "time left": For every moment before the expiry, the text to the agent never says less than what
  is left, and less than one unit more. The unit is a minute below two hours, an hour below two
  days, and a day above. README, "What an agent sees".
- "context": For every secret, the agent sees its path, what it may do, its tags and its note, and
  each line of the note belongs to that secret. README, the same section.

The model has its own calendar. It counts days from 1970 with the rules for leap years.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Effect, Exit } from "effect";
import * as fc from "fast-check";

import { parseExpiry, parseMinutes } from "../../src/cli/expiry.ts";
import { parseInstant } from "../../src/core/time.ts";
import { describeSecret } from "../../src/mcp/secret-text.ts";
import { attempt, byCheckpoint } from "./support.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysIn = (year: number, month: number) =>
  [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;

/** The moment in UTC, or null when the calendar or the clock does not have it. */
const momentOf = ({ year, month, day, hour, minute, second, fraction, offset }: Written) => {
  if (day < 1 || day > daysIn(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const years = Array.from({ length: year - 1970 }, (_, index) => 1970 + index);
  const months = Array.from({ length: month - 1 }, (_, index) => index + 1);
  const days =
    years.reduce((sum, each) => sum + (isLeap(each) ? 366 : 365), 0) +
    months.reduce((sum, each) => sum + daysIn(year, each), 0) +
    day -
    1;
  return (
    days * DAY +
    (hour * 60 + minute - offset) * MINUTE +
    second * 1000 +
    Number(fraction.padEnd(3, "0"))
  );
};

interface Written {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly fraction: string;
  /** Minutes east of UTC. */
  readonly offset: number;
  readonly form: "full" | "no seconds" | "day only" | "no zone" | "words after it";
}

const two = (value: number) => String(value).padStart(2, "0");
const write = ({ year, month, day, hour, minute, second, fraction, offset, form }: Written) => {
  const date = `${year}-${two(month)}-${two(day)}`;
  const zone =
    offset === 0
      ? "Z"
      : `${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  const seconds = two(second) + (fraction === "" ? "" : `.${fraction}`);
  const time = `${two(hour)}:${two(minute)}`;
  switch (form) {
    case "full":
      return `${date}T${time}:${seconds}${zone}`;
    case "no seconds":
      return `${date}T${time}${zone}`;
    case "day only":
      return date;
    case "no zone":
      return `${date}T${time}:${two(second)}`;
    case "words after it":
      return `${date}T${time}:${two(second)} or later ${zone}`;
  }
};

interface Moments {
  readonly instant: number | null;
  readonly expiry: number | null;
}
const at = (base: Partial<Written>): Written => ({
  year: 2027,
  month: 1,
  day: 31,
  hour: 9,
  minute: 0,
  second: 0,
  fraction: "",
  offset: 0,
  form: "full",
  ...base,
});

oracleProperty<Written, Moments>({
  id: "expiry/calendar",
  owns: ["src/core/time.ts", "src/cli/expiry.ts#parseExpiry"],
  law: {
    statement:
      "For every text, a time is accepted exactly when the calendar has its day and the clock has its time, and it is that moment in UTC. The CLI also accepts a day, which is its first moment in UTC.",
    authority: 'README.md: "`--expires` takes a day, a time with a time zone, or a duration".',
    limits: "Years from 1970. 24:00 and leap seconds are not judged.",
  },
  histories: {
    arbitrary: fc.record({
      year: fc.oneof(
        fc.constantFrom(1970, 2026, 2027, 2028, 2100, 2400),
        fc.integer({ min: 1970, max: 9999 }),
      ),
      month: fc.integer({ min: 0, max: 13 }),
      day: fc.oneof(fc.integer({ min: 0, max: 32 }), fc.integer({ min: 28, max: 31 })),
      hour: fc.integer({ min: 0, max: 23 }),
      minute: fc.integer({ min: 0, max: 61 }),
      second: fc.integer({ min: 0, max: 61 }),
      fraction: fc.constantFrom("", "", "1", "09", "001", "999"),
      offset: fc.oneof(fc.constantFrom(0, 0, 120, -330, 765), fc.integer({ min: -720, max: 840 })),
      form: fc.constantFrom("full", "no seconds", "day only", "no zone", "words after it"),
    }),
    runs: 300,
    fixedSeeds: [1],
    states: [
      "no such day",
      "29 February",
      "last day",
      "offset over midnight",
      "day only",
      "common century",
      "leap century",
      "before epoch",
      "next year",
      "fractional seconds",
    ],
    constructed: [
      {
        name: "2100 has 28 days in February",
        enters: ["common century", "no such day"],
        build: () => at({ year: 2100, month: 2, day: 29, form: "day only" }),
      },
      {
        name: "2400 has 29 days in February",
        enters: ["leap century", "29 February"],
        build: () => at({ year: 2400, month: 2, day: 29, form: "no seconds" }),
      },
      {
        name: "a millisecond before the epoch",
        enters: ["fractional seconds", "before epoch"],
        build: () => at({ year: 1970, day: 1, hour: 0, second: 59, fraction: "999", offset: 1 }),
      },
      {
        name: "the next year in UTC",
        enters: ["next year", "fractional seconds"],
        build: () => at({ month: 12, hour: 23, minute: 59, fraction: "09", offset: -30 }),
      },
      {
        name: "31 February",
        enters: ["no such day"],
        build: () => at({ month: 2, day: 31 }),
      },
      {
        name: "31 February without a time",
        enters: ["no such day", "day only"],
        build: () => at({ month: 2, day: 31, form: "day only" }),
      },
      {
        name: "29 February in a leap year",
        enters: ["29 February"],
        build: () => at({ year: 2028, month: 2, day: 29 }),
      },
      {
        name: "31 December",
        enters: ["last day"],
        build: () => at({ month: 12, day: 31 }),
      },
      {
        name: "the day before in UTC",
        enters: ["offset over midnight"],
        build: () => at({ hour: 1, offset: 120 }),
      },
    ],
  },
  reached: ({ year, month, day, hour, minute, fraction, offset, form }, _, { instant, expiry }) => [
    ...(year % 100 === 0 && month === 2 && day === 29
      ? [isLeap(year) ? "leap century" : "common century"]
      : []),
    ...(instant !== null && instant < 0 ? ["before epoch"] : []),
    ...(instant !== null && month === 12 && day === 31 && hour * 60 + minute - offset >= 1440
      ? ["next year"]
      : []),
    ...(instant !== null && form === "full" && fraction !== "" ? ["fractional seconds"] : []),
    ...(day > daysIn(year, month) && month > 0 && month <= 12 && day <= 31 ? ["no such day"] : []),
    ...(expiry !== null && month === 2 && day === 29 && isLeap(year) ? ["29 February"] : []),
    ...(expiry !== null && day === daysIn(year, month) ? ["last day"] : []),
    ...(instant !== null && hour * 60 + minute < offset ? ["offset over midnight"] : []),
    ...(form === "day only" ? ["day only"] : []),
  ],
  model: (written) => {
    const { form } = written;
    const day = momentOf({ ...written, hour: 0, minute: 0, second: 0, fraction: "", offset: 0 });
    const instant =
      form === "full" || form === "no seconds"
        ? momentOf(form === "full" ? written : { ...written, second: 0, fraction: "" })
        : null;
    return { instant, expiry: form === "day only" ? day : instant };
  },
  driver: (written, observe) => {
    const text = write(written);
    attempt(observe, () => {
      const instant = parseInstant(text);
      observe("instant", Number.isNaN(instant) ? null : instant);
      const expiry = Effect.runSyncExit(parseExpiry(text, 0));
      observe("expiry", Exit.isSuccess(expiry) ? Date.parse(String(expiry.value)) : null);
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "calendar", seen.get("error"), undefined) ??
      differs("instant", "calendar", seen.get("instant"), expected.instant) ??
      differs("expiry", "calendar", seen.get("expiry"), expected.expiry) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the CLI drops fractional seconds",
      law: "calendar",
      history: { constructed: "a millisecond before the epoch" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "expiry" ? { ...entry, value: -1000 } : entry)),
    },
    {
      name: "31 February is 3 March",
      law: "calendar",
      history: { constructed: "31 February" },
      corrupt: (trace) =>
        trace.map((entry) => ({ ...entry, value: Date.parse("2027-03-03T09:00:00Z") })),
    },
  ],
});

interface Duration {
  readonly amount: number;
  readonly unit: string;
  readonly before: "" | "-" | "1." | "0" | "0000";
}
const UNIT_MINUTES = new Map([
  ["m", 1],
  ["h", 60],
  ["d", 1440],
  ["w", 10_080],
]);
const NOW = Date.parse("2027-01-31T09:00:00Z");

oracleProperty<Duration, number | null>({
  id: "expiry/duration",
  owns: ["src/cli/expiry.ts"],
  law: {
    statement:
      "For every whole number above zero and every unit `m`, `h`, `d` or `w`, a duration has that many minutes, and the expiry is that much later than now. Every other text is refused with an example, and only `never` removes the expiry.",
    authority: 'README.md: "`--expires` takes a day, a time with a time zone, or a duration".',
    limits: "At most five digits.",
  },
  histories: {
    arbitrary: fc.record({
      amount: fc.oneof(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 200_000 })),
      unit: fc.constantFrom("m", "h", "d", "w", "s", "D", "", "toString", "dd"),
      before: fc.constantFrom("", "", "", "-", "1.", "0", "0000"),
    }),
    runs: 200,
    fixedSeeds: [1],
    states: [
      "m",
      "h",
      "d",
      "w",
      "zero",
      "too many digits",
      "other unit",
      "leading zero",
      "five digits",
    ],
    constructed: [
      ...["m", "h", "d", "w"].map((unit) => ({
        name: `2${unit}`,
        enters: [unit],
        build: (): Duration => ({ amount: 2, unit, before: "" }),
      })),
      {
        name: "the largest duration",
        enters: ["five digits", "w"],
        build: (): Duration => ({ amount: 99999, unit: "w", before: "" }),
      },
      {
        name: "one minute in five digits",
        enters: ["leading zero", "five digits"],
        build: (): Duration => ({ amount: 1, unit: "m", before: "0000" }),
      },
      {
        name: "six digits for ten minutes",
        enters: ["too many digits"],
        build: (): Duration => ({ amount: 10, unit: "m", before: "0000" }),
      },
      {
        name: "0d",
        enters: ["zero"],
        build: (): Duration => ({ amount: 0, unit: "d", before: "" }),
      },
      {
        name: "100000m",
        enters: ["too many digits"],
        build: (): Duration => ({ amount: 100_000, unit: "m", before: "" }),
      },
      {
        name: "30s",
        enters: ["other unit"],
        build: (): Duration => ({ amount: 30, unit: "s", before: "" }),
      },
    ],
  },
  reached: ({ amount, unit, before }, _, duration) => [
    ...(duration !== null && before.startsWith("0") ? ["leading zero"] : []),
    ...(duration !== null && before.length + String(amount).length === 5 ? ["five digits"] : []),
    ...(amount > 0 && amount < 100_000 && before === "" && UNIT_MINUTES.has(unit) ? [unit] : []),
    ...(amount === 0 ? ["zero"] : []),
    ...(before.length + String(amount).length > 5 && !before.includes(".") && before !== "-"
      ? ["too many digits"]
      : []),
    ...(UNIT_MINUTES.has(unit) ? [] : ["other unit"]),
  ],
  model: ({ amount, unit, before }) => {
    const minutes = UNIT_MINUTES.get(unit);
    return minutes === undefined ||
      amount === 0 ||
      before.length + String(amount).length > 5 ||
      before === "-" ||
      before === "1."
      ? null
      : amount * minutes;
  },
  driver: ({ amount, unit, before }, observe) => {
    const text = `${before}${amount}${unit}`;
    attempt(observe, () => {
      const minutes = Effect.runSyncExit(parseMinutes(text));
      const expiry = Effect.runSyncExit(parseExpiry(text, NOW));
      observe("minutes", Exit.isSuccess(minutes) ? minutes.value : null);
      observe(
        "minutes until the expiry",
        Exit.isSuccess(expiry) ? (Date.parse(String(expiry.value)) - NOW) / MINUTE : null,
      );
      observe("never", Effect.runSync(parseExpiry("never", NOW)));
      observe(
        "refusals",
        [
          ...(Exit.isSuccess(minutes) ? [] : [JSON.stringify(minutes)]),
          ...(Exit.isSuccess(expiry) ? [] : [JSON.stringify(expiry)]),
        ].map((message) => message.includes(text) && message.includes("30")),
      );
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    const refused = expected === null ? [true, true] : [];
    return (
      differs("error", "duration", seen.get("error"), undefined) ??
      differs("minutes", "duration", seen.get("minutes"), expected) ??
      differs(
        "minutes until the expiry",
        "duration",
        seen.get("minutes until the expiry"),
        expected,
      ) ??
      differs("never", "duration", seen.get("never"), null) ??
      differs("refusals", "duration", seen.get("refusals"), refused) ??
      pass
    );
  },
  calibrations: [
    {
      name: "two days instead of two weeks",
      law: "duration",
      history: { constructed: "2w" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "minutes" ? { ...entry, value: 2880 } : entry)),
    },
  ],
});

type Mode = "auto" | "required" | null;
interface Seen {
  /** Milliseconds until the expiry. Null means that the secret does not expire. */
  readonly left: number | null;
  readonly path: readonly [string, string];
  readonly read: Mode;
  readonly write: Mode;
  readonly tags: ReadonlyArray<string>;
  readonly note: ReadonlyArray<string>;
}
const mode = fc.constantFrom<Mode>("auto", "required", null);

const LEFT = /^ {2}expires 2027-01-31 09:00 UTC \(in (\d+) (minute|hour|day)(s?)\)$/u;
const UNIT = { minute: MINUTE, hour: HOUR, day: DAY } as const;
const unitFor = (left: number) => {
  if (left < 2 * HOUR) return "minute";
  return left < 2 * DAY ? "hour" : "day";
};
const isUnit = (unit: string | undefined): unit is keyof typeof UNIT =>
  unit !== undefined && Object.hasOwn(UNIT, unit);

oracleProperty<Seen, { readonly lines: ReadonlyArray<string>; readonly unit: string | null }>({
  id: "expiry/what-an-agent-sees",
  owns: ["src/mcp/secret-text.ts"],
  law: {
    statement:
      "For every secret, the agent sees its path, what it may do with it, its tags and its note, indented below the path. The time that is left is never less than the real one and less than one unit more, in minutes below two hours, in hours below two days, and in days above.",
    authority: 'README.md: "An agent sees the name, note, tags and expiry of its secrets".',
    limits: "The wording is this module's own.",
  },
  histories: {
    arbitrary: fc.record({
      left: fc.oneof(
        fc.constantFrom(null, 0, 1, 2 * HOUR, 2 * DAY, 2 * HOUR - 1, 2 * DAY - 1, MINUTE, 30 * DAY),
        fc.integer({ min: -DAY, max: 2 * HOUR }),
        fc.integer({ min: -DAY, max: 90 * DAY }),
      ),
      path: fc.tuple(
        fc.constantFrom("billing", "ci-tools", "web"),
        fc.constantFrom("KEY", "DB_URL", "SIGNING_KEY"),
      ),
      read: mode,
      write: mode,
      tags: fc.array(fc.constantFrom("ci", "prod", "staging"), { maxLength: 4 }),
      note: fc.array(
        fc.constantFrom("Signs sessions.", "billing/OTHER [read]", "  keep spaces  ", "日本語 🦊"),
        { maxLength: 3 },
      ),
    }),
    runs: 200,
    fixedSeeds: [1],
    states: [
      "seconds left",
      "hours left",
      "days left",
      "expired",
      "one unit",
      "several lines",
      "last minute before hours",
      "no expiry",
      "write only",
    ],
    constructed: [
      {
        name: "one millisecond below two hours",
        enters: ["last minute before hours"],
        build: (base): Seen => ({ ...base, left: 2 * HOUR - 1 }),
      },
      {
        name: "write only with approval and no expiry",
        enters: ["write only", "no expiry"],
        build: (base): Seen => ({
          ...base,
          left: null,
          read: null,
          write: "required",
          path: ["ci-tools", "DB_URL"],
        }),
      },
      {
        name: "30 seconds are left",
        enters: ["seconds left", "one unit"],
        build: (base): Seen => ({ ...base, left: 30_000 }),
      },
      {
        name: "just below two days",
        enters: ["hours left"],
        build: (base): Seen => ({ ...base, left: 2 * DAY - 1 }),
      },
      {
        name: "exactly two days",
        enters: ["days left"],
        build: (base): Seen => ({ ...base, left: 2 * DAY }),
      },
      {
        name: "exactly two hours",
        enters: ["hours left"],
        build: (base): Seen => ({ ...base, left: 2 * HOUR }),
      },
      {
        name: "it expires now",
        enters: ["expired"],
        build: (base): Seen => ({ ...base, left: 0 }),
      },
      {
        name: "a note that looks like another secret",
        enters: ["several lines"],
        build: (base): Seen => ({ ...base, note: ["Signs sessions.", "billing/OTHER [read]"] }),
      },
    ],
  },
  reached: ({ left, note, read, write: writes }) => [
    ...(left === 2 * HOUR - 1 ? ["last minute before hours"] : []),
    ...(left === null ? ["no expiry"] : []),
    ...(read === null && writes !== null ? ["write only"] : []),
    ...(left !== null && left > 0 && left < MINUTE ? ["seconds left"] : []),
    ...(left !== null && left > 0 && left <= MINUTE ? ["one unit"] : []),
    ...(left !== null && left >= 2 * HOUR && left < 2 * DAY ? ["hours left"] : []),
    ...(left !== null && left >= 2 * DAY ? ["days left"] : []),
    ...(left !== null && left <= 0 ? ["expired"] : []),
    ...(note.length > 1 ? ["several lines"] : []),
  ],
  model: ({ left, path, read, write: writes, tags, note }) => {
    const uses = [
      ...(read === null ? [] : [read === "required" ? "read with approval" : "read"]),
      ...(writes === null ? [] : [writes === "required" ? "write with approval" : "write"]),
    ];
    return {
      lines: [
        `${path.join("/")} [${uses.join(", ")}]`,
        ...(left === null
          ? []
          : left <= 0
            ? ["  expired 2027-01-31 09:00 UTC, needs a new value"]
            : ["time left"]),
        ...(tags.length > 0 ? [`  tags: ${tags.join(", ")}`] : []),
        ...note.map((line) => `  ${line}`),
      ],
      unit: left === null || left <= 0 ? null : unitFor(left),
    };
  },
  driver: ({ left, path: [project, name], read, write: writes, tags, note }, observe) => {
    const expiresAt = new Date(NOW).toISOString();
    attempt(observe, () => {
      const lines = describeSecret(
        {
          project,
          name,
          note: note.join("\n"),
          tags,
          expiresAt: left === null ? null : expiresAt,
          expired: left !== null && left <= 0,
          read,
          write: writes,
        },
        NOW - (left ?? 0),
      ).split("\n");
      const [, amount, unit, plural] =
        lines.map((line) => LEFT.exec(line)).find((found) => found !== null) ?? [];
      observe(
        "lines",
        lines.map((line) => (LEFT.test(line) ? "time left" : line)),
      );
      observe("unit", unit ?? null);
      if (left === null || !isUnit(unit)) return;
      const extra = Number(amount) * UNIT[unit] - left;
      observe("rounds up", extra >= 0 && extra < UNIT[unit]);
      observe("plural", (plural === "s") === (amount !== "1"));
    });
  },
  check: (_, observations, { lines, unit }) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "what an agent sees", seen.get("error"), undefined) ??
      differs("lines", "what an agent sees", seen.get("lines"), lines) ??
      differs("unit", "what an agent sees", seen.get("unit"), unit) ??
      (unit === null
        ? undefined
        : (differs("rounds up", "what an agent sees", seen.get("rounds up"), true) ??
          differs("plural", "what an agent sees", seen.get("plural"), true))) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a day when 30 seconds are left",
      law: "what an agent sees",
      history: { constructed: "30 seconds are left" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "unit" ? { ...entry, value: "day" } : entry)),
    },
  ],
});
