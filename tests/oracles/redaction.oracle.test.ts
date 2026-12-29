/*
This oracle owns what happens to a secret that comes back in an answer of an MCP server, and how a
reference to a secret in a URL or a header gets its value. It owns `src/core/references.ts` and
`src/core/json.ts#mapStrings`.

```ts
mapStrings({ message: "the key is abcdef." }, redactor(["abcdef"]))
// → { message: "the key is [redacted]." }
redactor(["abcdef", "cdefgh"])("abcdefgh")
// → "[redacted]", because the end of one value is the start of the other one
fillReferences("Bearer ${secrets.billing.KEY}", new Map([["billing/KEY", "abc"]]))
// → "Bearer abc"
```

Secrets are not independent of each other. A connection string contains a password, and a server can
print the same value twice in a row. Replacing one value after the other then leaves the end of the
second one in the text.

The laws:

- "no part of a value": For every text and every set of secrets, each character of the text that
  belongs to a secret is gone, and every other character is still there. docs/security.md,
  "What agents see".
- "everywhere in an answer": For every JSON answer, the first law holds for strings, for the keys
  of objects, for numbers, and for JSON inside of a string. docs/security.md, "What agents see".
- "references": For every URL or header, each reference becomes the value of its secret exactly
  once, a reference to an unknown secret stays, and the list of references has each secret once.
  docs/configuration.md, "MCP servers".
- "paths": `project/NAME` is a secret in this project, and `NAME` alone is one in `default`. The same
  section, and README.

The text model marks every unit of a secret before replacing the marked runs. The JSON model
places secrets and already numbered keys in the same object. The reference model keeps the
parts separate even when the driver puts several references into one header without spaces.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";

import { mapStrings } from "../../src/core/json.ts";
import {
  fillReferences,
  parseSecretPath,
  redactor,
  secretPath,
  secretReferences,
} from "../../src/core/references.ts";
import { inJsonWith, JSON_WRITERS, type JsonWriter } from "./json-text.ts";
import { almostEscapes, attempt, byCheckpoint } from "./support.ts";

const MARKER = "[redacted]";
const SHORTEST = 6;

/** The units of UTF-16, which a string counts. `🔑` has two of them. */
const unitsOf = (text: string) => Array.from({ length: text.length }, (_, at) => text.charAt(at));

/** Which units belong to an occurrence of one of the values. */
const covered = (text: string, values: ReadonlyArray<string>) => {
  const hidden = unitsOf(text).map(() => false);
  for (const value of values.filter(({ length }) => length >= SHORTEST)) {
    for (const start of hidden.keys()) {
      if (text.startsWith(value, start)) hidden.fill(true, start, start + value.length);
    }
  }
  return hidden;
};

/** Each stretch of characters that belong to secrets becomes one marker. */
const withoutSecrets = (text: string, values: ReadonlyArray<string>) => {
  const hidden = covered(text, values);
  return unitsOf(text)
    .map((unit, at) => (hidden[at] ? (hidden[at - 1] ? "" : MARKER) : unit))
    .join("");
};

// `a` and `b` overlap. The others have a meaning in JSON or in a regular expression. There is no
// `\`, because `\/` can be how JSON writes `/`, and then it belongs to a secret that starts with `/`.
const letters = fc.constantFrom("a", "a", "b", "b", "$", '"', "\n", ".", "🔑");
/** All characters with a meaning in a regular expression. */
const MEANINGFUL = ["$()*+.", "?[\\]^{", "|}-/ab"] as const;
const secret = fc.oneof(
  { weight: 5, arbitrary: fc.string({ unit: letters, minLength: 1, maxLength: 9 }) },
  { weight: 1, arbitrary: fc.string({ unit: letters, minLength: 16, maxLength: 20 }) },
  { weight: 1, arbitrary: fc.constantFrom(...MEANINGFUL) },
);
const LONG_TEXT = " and more".repeat(170);
/** The end of every secret, also of one with 20 characters that have two units. */
const END = 40;
const LONG_START = "https://hooks.example.com/services/";
/** The vault takes no longer value. */
const LONGEST = 65_536;
const LONGEST_START = LONG_START.padEnd(LONGEST - SHORTEST, "-");
interface Text {
  /** What all secrets start with, like the URLs of one server. */
  readonly start: string;
  readonly secrets: ReadonlyArray<string>;
  /** A piece is a secret, a part of one, or other text. */
  readonly pieces: ReadonlyArray<{
    readonly secret: number;
    readonly from: number;
    readonly to: number;
    readonly other: string;
  }>;
}
const textArbitrary: fc.Arbitrary<Text> = fc.record({
  start: fc.oneof(
    { weight: 30, arbitrary: fc.constantFrom("", "", "", "", LONG_START) },
    { weight: 1, arbitrary: fc.constant(LONGEST_START) },
  ),
  secrets: fc.array(secret, { maxLength: 4 }),
  pieces: fc.array(
    fc.record({
      secret: fc.nat({ max: 3 }),
      from: fc.constantFrom(0, 0, 0, 1, 3),
      to: fc.constantFrom(END, END, END, END, 8, 6, 5, 2),
      other: fc.constantFrom("", "", "", "", " ", " ", "x", "x", "a", "a", "🔑", LONG_TEXT),
    }),
    { maxLength: 5 },
  ),
});
const secretsOf = ({ start, secrets }: Text) =>
  secrets.map((value) => `${start}${value}`.slice(0, LONGEST));
const textOf = (plan: Text) =>
  plan.pieces
    .map(({ secret: index, from, to, other }) => {
      const value = plan.secrets[index] ?? "";
      return `${from === 0 ? plan.start : ""}${value.slice(from, to)}${other}`;
    })
    .join("");
const whole = (index: number, other = "") => ({ secret: index, from: 0, to: END, other });

oracleProperty<Text, string>({
  id: "redaction/no-part-of-a-value",
  owns: ["src/core/references.ts"],
  law: {
    statement:
      "For every text and every set of secrets, each stretch of characters that belong to a secret becomes one `[redacted]`, and every other character stays.",
    authority: 'docs/security.md, "What agents see": access-layer replaces its secrets in answers.',
    limits: "Secrets with fewer than 6 characters stay. A secret that a server encodes stays.",
  },
  histories: {
    arbitrary: textArbitrary,
    runs: 300,
    fixedSeeds: [1],
    states: [
      "overlap",
      "touch",
      "repeats itself",
      "same start",
      "same long start",
      "only a start",
      "after a character of two units",
      "too short",
      "long text",
      "longest secret",
      "starts with a meaning",
      "six characters end in a pair",
      "clean",
    ],
    constructed: [
      {
        name: "the end of one secret is the start of the next one",
        enters: ["overlap"],
        build: (): Text => ({
          start: "",
          secrets: ["aaabbb", "bbbaaa"],
          pieces: [whole(0), { secret: 1, from: 3, to: END, other: "x" }],
        }),
      },
      {
        name: "two secrets in a row",
        enters: ["touch"],
        build: (): Text => ({ start: "", secrets: ["aaabbb"], pieces: [whole(0), whole(0, " ")] }),
      },
      {
        name: "a secret that starts again before it ends",
        enters: ["repeats itself"],
        build: (): Text => ({
          start: "",
          secrets: ["aaaaaa"],
          pieces: [whole(0), { secret: 0, from: 3, to: END, other: "x" }],
        }),
      },
      {
        name: "two secrets that start with the same six characters",
        enters: ["same start"],
        build: (): Text => ({
          start: "",
          secrets: ["aaabbba", "aaabbbb"],
          pieces: [whole(0, " "), whole(1, " ")],
        }),
      },
      {
        name: "two secrets of different lengths that start with the same six characters",
        enters: ["same start"],
        build: (): Text => ({
          start: "",
          secrets: ["aaabbba", "aaabbb$$"],
          pieces: [whole(0, " "), whole(1, " ")],
        }),
      },
      {
        name: "a secret that a much longer one starts with",
        enters: ["same start"],
        build: (): Text => ({
          start: "",
          secrets: ["aaabbb", "aaabbbaaaabbbbaabb"],
          pieces: [whole(1, " "), whole(0, " ")],
        }),
      },
      {
        name: "a secret that two others start with, and something that comes after them",
        enters: ["same start"],
        build: (): Text => ({
          start: "",
          secrets: ["aaabbb", "aaabbbaa", "aaabbbb"],
          pieces: [whole(0, "x"), whole(1, " "), whole(0, " ")],
        }),
      },
      {
        name: "four secrets of 20 characters in a row",
        enters: ["touch"],
        build: (): Text => ({
          start: "",
          secrets: ["a", "b", "$", "."].map((letter) => letter.repeat(19) + "\n"),
          pieces: [whole(0), whole(1), whole(2), whole(3)],
        }),
      },
      {
        name: "two secrets with the same long start, and only one is in the text",
        enters: ["same long start"],
        build: (): Text => ({
          start: LONG_START,
          secrets: ["aab", "abb"],
          pieces: [whole(1, " "), { secret: 0, from: 0, to: 2, other: "x" }],
        }),
      },
      {
        name: "the start of a secret with another secret in it",
        enters: ["only a start"],
        build: (): Text => ({
          start: "",
          secrets: ["$aabbaab.", "aabbaa"],
          pieces: [{ secret: 0, from: 0, to: 8, other: "x" }],
        }),
      },
      {
        name: "a secret after a character of two units",
        enters: ["after a character of two units"],
        build: (): Text => ({
          start: "",
          secrets: ["aaabbb"],
          pieces: [{ secret: 1, from: 0, to: END, other: "🔑" }, whole(0, "x")],
        }),
      },
      {
        name: "a secret of five characters",
        enters: ["too short"],
        build: (): Text => ({ start: "", secrets: ["aabba"], pieces: [whole(0, " ")] }),
      },
      {
        name: "a long text after a secret",
        enters: ["long text"],
        build: (): Text => ({
          start: LONG_START,
          secrets: ["aaabbb"],
          pieces: [whole(0, LONG_TEXT)],
        }),
      },
      {
        name: "the longest secret that the vault takes",
        enters: ["longest secret"],
        build: (): Text => ({
          start: LONGEST_START,
          secrets: ["aaabbb"],
          pieces: [whole(0, "x")],
        }),
      },
      ...MEANINGFUL.map((start) => ({
        name: `a secret that starts with ${start}`,
        enters: ["starts with a meaning"],
        build: (): Text => ({ start: "", secrets: [start], pieces: [whole(0, "x")] }),
      })),
      {
        name: "a secret whose sixth character is the first half of an emoji",
        enters: ["six characters end in a pair"],
        build: (): Text => ({ start: "", secrets: ["aabba🔑"], pieces: [whole(0, "x")] }),
      },
      {
        name: "a text without a secret",
        enters: ["clean"],
        build: (): Text => ({
          start: "",
          secrets: ["aabbaa"],
          pieces: [{ secret: 0, from: 1, to: END, other: "x" }],
        }),
      },
    ],
  },
  reached: (plan) => {
    const secrets = secretsOf(plan);
    const text = textOf(plan);
    const starts = secrets
      .filter((value) => value.length >= SHORTEST)
      .flatMap((value) =>
        unitsOf(text)
          .map((_, at) => at)
          .filter((at) => text.startsWith(value, at))
          .map((at) => ({ value, at, end: at + value.length })),
      );
    const pairs = starts.flatMap((a) => starts.map((b) => [a, b] as const));
    return [
      ...(pairs.some(([a, b]) => a.value !== b.value && a.at < b.at && b.at < a.end)
        ? ["overlap"]
        : []),
      ...(pairs.some(([a, b]) => a.end === b.at) ? ["touch"] : []),
      ...(pairs.some(
        ([a, b]) =>
          a.value !== b.value && a.value.slice(0, SHORTEST) === b.value.slice(0, SHORTEST),
      )
        ? ["same start"]
        : []),
      ...(plan.start !== "" && starts.length > 0 && new Set(secrets).size > 1
        ? ["same long start"]
        : []),
      ...(pairs.some(([a, b]) => a.value === b.value && a.at < b.at && b.at < a.end)
        ? ["repeats itself"]
        : []),
      ...(secrets.some(
        (value) =>
          value.length > SHORTEST &&
          text.includes(value.slice(0, SHORTEST)) &&
          !text.includes(value),
      )
        ? ["only a start"]
        : []),
      ...(starts.some(({ at }) => text.slice(0, at).includes("🔑"))
        ? ["after a character of two units"]
        : []),
      ...(starts.length > 0 && text.includes(LONG_TEXT) ? ["long text"] : []),
      ...(starts.some(({ value }) => value.length === LONGEST) ? ["longest secret"] : []),
      ...(starts.some(({ value }) => MEANINGFUL.some((start) => value.startsWith(start)))
        ? ["starts with a meaning"]
        : []),
      ...(starts.some(({ value }) => /[\uD800-\uDBFF]$/.test(value.slice(0, SHORTEST)))
        ? ["six characters end in a pair"]
        : []),
      ...(secrets.some((value) => value.length === SHORTEST - 1 && text.includes(value))
        ? ["too short"]
        : []),
      ...(text !== "" && starts.length === 0 && secrets.some((value) => value.length >= SHORTEST)
        ? ["clean"]
        : []),
    ];
  },
  model: (plan) => withoutSecrets(textOf(plan), secretsOf(plan)),
  driver: (plan, observe) => {
    attempt(observe, () => observe("text", redactor(secretsOf(plan))(textOf(plan))));
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "no part of a value", seen.get("error"), undefined) ??
      differs("text", "no part of a value", seen.get("text"), expected) ??
      pass
    );
  },
  work: { ratio: 2 },
  calibrations: [
    {
      name: "the end of the second secret stays",
      law: "no part of a value",
      history: { constructed: "the end of one secret is the start of the next one" },
      corrupt: () => [{ checkpoint: "text", value: `${MARKER}aaax` }],
    },
  ],
});

// "everywhere in an answer". A leaf has the secret in one of the ways that JSON allows.

const HIDDEN = [
  "swordfish",
  "12345678",
  '-----BEGIN KEY-----\nab"cd\n-----END KEY-----',
  "é/<🔑>&'c:\\users'",
] as const;
type Leaf =
  | { readonly as: "text" | "key" | "part of a key"; readonly secret: number }
  | { readonly as: "JSON in text"; readonly secret: number; readonly writer: JsonWriter }
  | { readonly as: "number" }
  | { readonly as: "negative number" }
  | { readonly as: "two keys" }
  | { readonly as: "numbered keys"; readonly taken: number }
  | { readonly as: "other"; readonly value: string | number | boolean | null };
type Answer =
  | { readonly in: "leaf"; readonly leaf: Leaf }
  | { readonly in: "list" | "object"; readonly items: ReadonlyArray<Answer> };

const leaf: fc.Arbitrary<Leaf> = fc.oneof(
  fc.record({
    as: fc.constantFrom("text" as const, "key" as const, "part of a key" as const),
    secret: fc.nat({ max: HIDDEN.length - 1 }),
  }),
  fc.record({
    as: fc.constant("JSON in text" as const),
    secret: fc.nat({ max: HIDDEN.length - 1 }),
    writer: fc.constantFrom(...JSON_WRITERS),
  }),
  fc.record({ as: fc.constant("number" as const) }),
  fc.record({ as: fc.constant("negative number" as const) }),
  fc.record({ as: fc.constant("two keys" as const) }),
  fc.record({ as: fc.constant("numbered keys" as const), taken: fc.integer({ min: 1, max: 5 }) }),
  fc.record({
    as: fc.constant("other" as const),
    value: fc.oneof(
      fc.constantFrom("words", "", 1234567, 1.5, true, false, null, "__proto__"),
      almostEscapes,
    ),
  }),
);
const { answer } = fc.letrec<{ answer: Answer }>((tie) => ({
  answer: fc.oneof(
    { maxDepth: 2, depthSize: "small" },
    fc.record({ in: fc.constant("leaf" as const), leaf }),
    fc.record({
      in: fc.constantFrom("list" as const, "object" as const),
      items: fc.array(tie("answer"), { maxLength: 3 }),
    }),
  ),
}));

/** The JSON of an answer. `show` turns each secret into the text that is there instead. */
const build = (plan: Answer, show: (secret: string) => string): unknown => {
  if (plan.in !== "leaf") {
    const items = plan.items.map((item) => build(item, show));
    return plan.in === "list"
      ? items
      : Object.fromEntries(items.map((item, index) => [`k${index}`, item]));
  }
  const { leaf: at } = plan;
  if (at.as === "other") return at.value;
  if (at.as === "number") return show(HIDDEN[1]) === MARKER ? MARKER : Number(HIDDEN[1]);
  if (at.as === "negative number") {
    return show(HIDDEN[1]) === MARKER ? `-${MARKER}` : -Number(HIDDEN[1]);
  }
  if (at.as === "numbered keys") {
    // The first free number follows all the keys already in the answer.
    const existing = Array.from({ length: at.taken }, (_, index) => [
      index === 0 ? MARKER : `${MARKER} (${index + 1})`,
      index,
    ]);
    const hidden = [HIDDEN[0], HIDDEN[2], HIDDEN[3]].map((value, index) => [
      show(value) === MARKER ? `${MARKER} (${at.taken + index + 1})` : value,
      [show(value), index],
    ]);
    return Object.fromEntries([...existing, ...hidden]);
  }
  if (at.as === "two keys") {
    const [first, second] = [show(HIDDEN[0]), show(HIDDEN[2])];
    return { [first]: 1, [first === second ? `${second} (2)` : second]: 2 };
  }
  const text = show(HIDDEN[at.secret] ?? "");
  switch (at.as) {
    case "text":
      return `it is ${text} in C:\\Temp\\New\\Users.txt.`;
    case "key":
      return { [text]: 1 };
    case "part of a key":
      return { [`<${text}>`]: 1 };
    case "JSON in text":
      return `{"path":"C:\\\\é","value":"${inJsonWith(at.writer, text)}","next":"\\u00e9"}`;
  }
};

const leavesOf = (plan: Answer): ReadonlyArray<Leaf> =>
  plan.in === "leaf" ? [plan.leaf] : plan.items.flatMap(leavesOf);
const inLeaf = (at: Leaf): Answer => ({ in: "object", items: [{ in: "leaf", leaf: at }] });

oracleProperty<Answer, unknown>({
  id: "redaction/everywhere-in-an-answer",
  owns: ["src/core/json.ts#mapStrings", "src/core/references.ts#redactor"],
  law: {
    statement:
      "For every JSON answer, no secret is left in a string, in the key of an object, in a number, or in JSON inside of a string, and everything else is the same. Keys that become equal get a number, so each value is still there.",
    authority: 'docs/security.md, "What agents see".',
    limits: "Numbers that JavaScript rounds are not recognized.",
  },
  histories: {
    arbitrary: answer,
    runs: 150,
    fixedSeeds: [1],
    states: [
      "key",
      "two keys",
      "numbered keys",
      "negative number",
      "number",
      "several lines in JSON",
      "nested",
      ...JSON_WRITERS.map((writer) => `JSON from ${writer}`),
    ],
    constructed: [
      {
        name: "a secret is the key of an object",
        enters: ["key"],
        build: () => inLeaf({ as: "key", secret: 0 }),
      },
      {
        name: "two keys are secrets",
        enters: ["two keys"],
        build: () => inLeaf({ as: "two keys" }),
      },
      {
        name: "three secret keys follow a marker and its numbered copies",
        enters: ["numbered keys"],
        build: () => inLeaf({ as: "numbered keys", taken: 3 }),
      },
      {
        name: "only the digits of a negative number are secret",
        enters: ["negative number"],
        build: () => inLeaf({ as: "negative number" }),
      },
      {
        name: "a secret of digits comes back as a number",
        enters: ["number"],
        build: () => inLeaf({ as: "number" }),
      },
      {
        name: "a private key is in the JSON text of an answer",
        enters: ["several lines in JSON"],
        build: () => inLeaf({ as: "JSON in text", secret: 2, writer: "JavaScript" }),
      },
      ...JSON_WRITERS.map((writer) => ({
        name: `a secret with many signs is in the JSON text of an answer from ${writer}`,
        enters: [`JSON from ${writer}`],
        build: () => inLeaf({ as: "JSON in text", secret: 3, writer }),
      })),
      {
        name: "a list in a list",
        enters: ["nested"],
        build: () => ({
          in: "list",
          items: [{ in: "list", items: [{ in: "leaf", leaf: { as: "text", secret: 0 } }] }],
        }),
      },
    ],
  },
  reached: (plan) => {
    const leaves = leavesOf(plan);
    return [
      ...(leaves.some(({ as }) => as === "key") ? ["key"] : []),
      ...(leaves.some(({ as }) => as === "two keys") ? ["two keys"] : []),
      ...(leaves.some(({ as }) => as === "numbered keys") ? ["numbered keys"] : []),
      ...(leaves.some(({ as }) => as === "negative number") ? ["negative number"] : []),
      ...(leaves.some(({ as }) => as === "number") ? ["number"] : []),
      ...(leaves.some((at) => at.as === "JSON in text" && at.secret === 2)
        ? ["several lines in JSON"]
        : []),
      ...leaves.flatMap((at) => (at.as === "JSON in text" ? [`JSON from ${at.writer}`] : [])),
      ...(plan.in === "list" &&
      plan.items.some((item) => item.in === "list" && item.items.length > 0)
        ? ["nested"]
        : []),
    ];
  },
  model: (plan) => build(plan, () => MARKER),
  driver: (plan, observe) => {
    attempt(observe, () =>
      observe(
        "answer",
        mapStrings(
          build(plan, (value) => value),
          redactor([...HIDDEN]),
        ),
      ),
    );
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "everywhere in an answer", seen.get("error"), undefined) ??
      differs("answer", "everywhere in an answer", seen.get("answer"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a numbered key replaces an earlier value",
      law: "everywhere in an answer",
      history: { constructed: "three secret keys follow a marker and its numbered copies" },
      corrupt: () => [{ checkpoint: "answer", value: { k0: { [MARKER]: [MARKER, 0] } } }],
    },
    {
      name: "the key still has the secret",
      law: "everywhere in an answer",
      history: { constructed: "a secret is the key of an object" },
      corrupt: () => [{ checkpoint: "answer", value: { k0: { [HIDDEN[0]]: 1 } } }],
    },
  ],
});

// "references". A value can look like a reference, or like a pattern of `String.replace`.

const VALUES = ["abc", "$&", "${secrets.KEY}", "$1$2", "", "αβγ", "$$", "$'"] as const;
type Part =
  | { readonly is: "text"; readonly text: string }
  | {
      readonly is: "reference";
      readonly project: "default" | "billing";
      readonly written: "short" | "long";
      readonly name: "KEY" | "MISSING";
    };
interface Template {
  readonly parts: ReadonlyArray<Part>;
  readonly values: Readonly<Record<"default" | "billing", (typeof VALUES)[number]>>;
}

const part: fc.Arbitrary<Part> = fc.oneof(
  fc.record({
    is: fc.constant("text" as const),
    text: fc.constantFrom("Bearer ", "$", "{", "}", "${secrets.}", "${secrets.a.b.c}", "${env.X}"),
  }),
  fc.record({
    is: fc.constant("reference" as const),
    project: fc.constantFrom("default" as const, "billing" as const),
    written: fc.constantFrom("short" as const, "long" as const),
    name: fc.constantFrom("KEY" as const, "MISSING" as const),
  }),
);
const spell = (each: Part) => {
  if (each.is === "text") return each.text;
  return each.project === "default" && each.written === "short"
    ? `\${secrets.${each.name}}`
    : `\${secrets.${each.project}.${each.name}}`;
};
const reference = (
  project: "default" | "billing",
  name: "KEY" | "MISSING" = "KEY",
  written: "short" | "long" = "short",
): Part => ({ is: "reference", project, name, written });

oracleProperty<
  Template,
  { readonly filled: ReadonlyArray<string>; readonly paths: ReadonlyArray<string> }
>({
  id: "redaction/references",
  owns: ["src/core/references.ts"],
  law: {
    statement:
      "For every URL or header, each reference becomes the value of its secret exactly once, also when the value looks like a reference. A reference to an unknown secret stays. The list of references has each secret once.",
    authority:
      'docs/configuration.md, "MCP servers": `${secrets.NAME}` for the project `default` and `${secrets.billing.NAME}` for another one.',
    limits:
      "The value goes into the text as it is, so a URL needs a value without special characters.",
  },
  histories: {
    arbitrary: fc.record({
      parts: fc.array(part, { maxLength: 5 }),
      values: fc.record({
        default: fc.constantFrom(...VALUES),
        billing: fc.constantFrom(...VALUES),
      }),
    }),
    runs: 150,
    fixedSeeds: [1],
    states: [
      "value looks like a reference",
      "unknown",
      "same secret twice",
      "other project",
      "empty replacement",
    ],
    constructed: [
      {
        name: "an empty replacement between a known and a missing reference",
        enters: ["empty replacement", "unknown", "other project"],
        build: (): Template => ({
          parts: [reference("billing"), reference("default"), reference("billing", "MISSING")],
          values: { default: "", billing: "$1$2" },
        }),
      },
      {
        name: "a value that looks like a reference",
        enters: ["value looks like a reference"],
        build: (): Template => ({
          parts: [reference("billing")],
          values: { default: "abc", billing: "${secrets.KEY}" },
        }),
      },
      {
        name: "a secret that does not exist",
        enters: ["unknown"],
        build: (base): Template => ({ ...base, parts: [reference("default", "MISSING")] }),
      },
      {
        name: "one secret in both spellings",
        enters: ["same secret twice"],
        build: (base): Template => ({
          ...base,
          parts: [reference("default"), reference("default", "KEY", "long")],
        }),
      },
      {
        name: "the same name in another project",
        enters: ["other project"],
        build: (): Template => ({
          parts: [reference("billing"), { is: "text", text: "$" }, reference("default")],
          values: { default: "abc", billing: "$&" },
        }),
      },
    ],
  },
  reached: ({ parts, values }) => {
    const found = parts.flatMap((each) => (each.is === "reference" ? [each] : []));
    const paths = found.map(({ project, name }) => `${project}/${name}`);
    return [
      ...(found.some(({ name, project }) => name === "KEY" && values[project] === VALUES[2])
        ? ["value looks like a reference"]
        : []),
      ...(found.some(({ name }) => name === "MISSING") ? ["unknown"] : []),
      ...(found.some(({ name, project }) => name === "KEY" && values[project] === "")
        ? ["empty replacement"]
        : []),
      ...(new Set(paths).size < paths.length ? ["same secret twice"] : []),
      ...(found.some(({ project }) => project === "billing") ? ["other project"] : []),
    ];
  },
  model: ({ parts, values }) => ({
    filled: parts.map((each) =>
      each.is === "reference" && each.name === "KEY" ? values[each.project] : spell(each),
    ),
    paths: parts
      .flatMap((each) => (each.is === "reference" ? [`${each.project}/${each.name}`] : []))
      .filter((path, index, all) => all.indexOf(path) === index),
  }),
  driver: ({ parts, values }, observe) => {
    const text = parts.map(spell);
    attempt(observe, () => {
      const secrets = new Map([
        ["default/KEY", values.default],
        ["billing/KEY", values.billing],
      ]);
      observe("filled", fillReferences(text.join(" "), secrets));
      observe("adjacent", fillReferences(text.join(""), secrets));
      observe("paths", secretReferences(text));
      observe("header paths", secretReferences([text.join("")]));
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "references", seen.get("error"), undefined) ??
      differs("filled", "references", seen.get("filled"), expected.filled.join(" ")) ??
      differs("adjacent", "references", seen.get("adjacent"), expected.filled.join("")) ??
      differs("header paths", "references", seen.get("header paths"), expected.paths) ??
      differs("paths", "references", seen.get("paths"), expected.paths) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the second adjacent reference is skipped",
      law: "references",
      history: { constructed: "an empty replacement between a known and a missing reference" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "adjacent"
            ? { ...entry, value: "$1$2${secrets.KEY}${secrets.billing.MISSING}" }
            : entry,
        ),
    },
    {
      name: "a value that is filled again",
      law: "references",
      history: { constructed: "a value that looks like a reference" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "filled" ? { ...entry, value: "abc" } : entry)),
    },
  ],
});

// "paths". The CLI and the API write a secret as one text.

const longestProject = "a".padEnd(48, "-");
const longestName = "_".padEnd(128, "7");
interface Path {
  /** Without one, the text has only the name. */
  readonly project: string | null;
  readonly name: string;
}

oracleProperty<Path, { readonly project: string; readonly name: string }>({
  id: "redaction/paths",
  owns: ["src/core/references.ts"],
  law: {
    statement:
      "For every project and name, `project/NAME` means the secret with this name in this project, and `NAME` alone means the one in the project `default`.",
    authority:
      'README.md, "Give a secret to a program", for `billing/STRIPE_KEY`, and docs/configuration.md, "MCP servers", for the project `default`.',
    limits: "Names without a slash, which the API refuses.",
  },
  histories: {
    arbitrary: fc.record({
      project: fc.option(
        fc.oneof(
          fc.constantFrom("billing", "a-b", "default", "x", longestProject),
          fc.stringMatching(/^[a-z][a-z0-9_-]{0,47}$/u),
        ),
        { nil: null },
      ),
      name: fc.oneof(
        fc.constantFrom("KEY", "A", "STRIPE_KEY_2", longestName),
        fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u),
      ),
    }),
    runs: 30,
    fixedSeeds: [1],
    states: ["with a project", "only a name"],
    constructed: [
      {
        name: "the maximum project and secret lengths",
        enters: ["with a project"],
        build: () => ({ project: longestProject, name: longestName }),
      },
      {
        name: "a secret in a project",
        enters: ["with a project"],
        build: () => ({ project: "billing", name: "KEY" }),
      },
      {
        name: "a name alone",
        enters: ["only a name"],
        build: () => ({ project: null, name: "KEY" }),
      },
    ],
  },
  reached: ({ project }) => [project === null ? "only a name" : "with a project"],
  model: ({ project, name }) => ({ project: project ?? "default", name }),
  driver: ({ project, name }, observe) => {
    attempt(observe, () => {
      observe("path", parseSecretPath(project === null ? name : `${project}/${name}`));
      observe("text", secretPath(project ?? "default", name));
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "paths", seen.get("error"), undefined) ??
      differs("path", "paths", seen.get("path"), expected) ??
      differs("text", "paths", seen.get("text"), `${expected.project}/${expected.name}`) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a name that is taken for a project",
      law: "paths",
      history: { constructed: "a name alone" },
      corrupt: () => [{ checkpoint: "path", value: { project: "KEY", name: "" } }],
    },
  ],
});
