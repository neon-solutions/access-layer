/*
This oracle owns the output of a program that `access-layer run` starts with secrets in its
environment. It owns `src/cli/mask.ts`, `src/core/occurrences.ts` and `src/core/readings.ts`.

```ts
const masker = makeMasker(["abcdef"]);
masker.push(bytes("key=abc")) // → "key=", because `abc` can be the start of the value
masker.push(bytes("def ok"))  // → "*** ok"
masker.end()                  // → ""
```

The system cuts the output of a program into chunks wherever it likes, so a value can be in two of
them. The masker holds the start of a value back until it knows more. It must not hold back anything
else, because a program that asks a question waits for the answer.

The laws:

- "stream": After every chunk, the output so far is the program's output with `***` for each stretch
  of characters that belong to a value, without an end that can still become a value. So the way
  that the system cuts the output has no effect. README, "Give a secret to a program".
- "numbers": In a URL, programs write different characters as numbers. However they do it, `***`
  stands for the whole value, and no chunk shows a part of it. README, the same section.
- "spellings": For every value, `***` also stands for its usual spellings and for each of its lines.
  README, the same section.
- "inside an escape": A value can end or start with a part of a character that JSON writes as one
  escape, like `\u00e9`. `***`, and `[redacted]` in an answer of a server, then stand for the whole
  escape, and the text around it is there once. README, the same section, and docs/security.md,
  "What agents see".

Values and lines with fewer than 6 characters stay in the first three laws. README, the same section.

Most values use two letters so that one starts inside another. The stream model marks each
byte of each complete match and checks the screen after every cut. It counts the six characters
before encoding, since a five-character value can take more than six bytes.
*/
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import { Effect, Stream } from "effect";
import * as fc from "fast-check";

import { makeMasker, maskStream } from "../../src/cli/mask.ts";
import { redactor } from "../../src/core/references.ts";
import { inJsonWith, JSON_WRITERS } from "./json-text.ts";
import { almostEscapes, attempt, attemptAsync, byCheckpoint } from "./support.ts";

const SHORTEST = 6;

interface Output {
  readonly values: ReadonlyArray<string>;
  readonly text: string;
  /** The length of each chunk. The last chunk is the rest. */
  readonly cuts: ReadonlyArray<number>;
}

// Latin-1 keeps one index per byte even when the child process splits a UTF-8 character.
const bytesOf = (text: string) => Buffer.from(text).toString("latin1");
const encoded = ({ text, values, cuts }: Output): Output => ({
  text: bytesOf(text),
  values: values.filter((value) => value.length >= SHORTEST).map(bytesOf),
  cuts,
});

const chunksOf = ({ text, cuts }: Output) => {
  const ends = cuts.map((_, index) =>
    cuts.slice(0, index + 1).reduce((sum, length) => sum + length, 0),
  );
  return [...ends, text.length].map((end, index) => text.slice(ends[index - 1] ?? 0, end));
};

/** What has to be on the screen when the program has printed `text`. */
const shown = (text: string, values: ReadonlyArray<string>, done: boolean) => {
  const long = values.filter((value) => value.length >= SHORTEST);
  const starts = Array.from(text, (_, at) => at);
  // The earliest place from where the text can still become a value.
  const held = done
    ? text.length
    : (starts.find((at) =>
        long.some((value) => value.length > text.length - at && value.startsWith(text.slice(at))),
      ) ?? text.length);
  const hidden = starts.map(() => false);
  for (const value of long) {
    for (const start of starts) {
      if (text.startsWith(value, start)) hidden.fill(true, start, start + value.length);
    }
  }
  return starts
    .filter((at) => at < held)
    .map((at) => (hidden[at] ? (hidden[at - 1] ? "" : "***") : text[at]))
    .join("");
};

const letters = fc.constantFrom("a", "a", "a", "b");
const unicode = fc.constantFrom("a", "b", "é", "日", "🔑");
const LONG_TEXT = `aabbab ${"b ".repeat(400)}`;
const outputs: fc.Arbitrary<Output> = fc.record({
  values: fc.array(
    fc.oneof(
      { weight: 5, arbitrary: fc.string({ unit: letters, minLength: 1, maxLength: 9 }) },
      { weight: 1, arbitrary: fc.string({ unit: unicode, minLength: 1, maxLength: 9 }) },
    ),
    { maxLength: 3 },
  ),
  text: fc.oneof(
    {
      weight: 20,
      arbitrary: fc.string({
        unit: fc.constantFrom("a", "a", "a", "a", "a", "b", "b", " "),
        maxLength: 40,
      }),
    },
    { weight: 1, arbitrary: fc.constant(LONG_TEXT) },
    { weight: 2, arbitrary: fc.string({ unit: unicode, maxLength: 40 }) },
  ),
  cuts: fc.array(fc.nat({ max: 8 }), { maxLength: 12 }),
});

oracleProperty<Output, ReadonlyArray<string>>({
  id: "mask/stream",
  owns: ["src/cli/mask.ts", "src/core/occurrences.ts"],
  law: {
    statement:
      "For every output and every way to cut it, the screen shows after each chunk everything up to the first place that can still become a value, with one `***` for each stretch of characters that belong to values.",
    authority: 'README.md: "`run` replaces the values in the output of the program with `***`".',
    limits: "Values with fewer than 6 characters stay.",
  },
  histories: {
    arbitrary: outputs,
    runs: 400,
    fixedSeeds: [1],
    states: [
      "value in two chunks",
      "overlap in two chunks",
      "false start",
      "touch in two chunks",
      "can become a longer value",
      "starts inside itself",
      "long text",
      "cut inside a character",
      "short value with many bytes",
      "empty chunk between matches",
    ],
    constructed: [
      {
        name: "each byte of a four-byte character arrives separately",
        enters: ["cut inside a character", "value in two chunks"],
        build: () => ({
          values: ["a🔑bbé"],
          text: "日a🔑bbé日",
          cuts: [1, 2, 1, 1, 1, 1, 1, 3, 1, 1],
        }),
      },
      {
        name: "five characters that take eight bytes",
        enters: ["short value with many bytes", "cut inside a character"],
        build: () => ({ values: ["é日abb"], text: "é日abb", cuts: [1, 2, 2] }),
      },
      {
        name: "two adjacent matches around an empty chunk",
        enters: ["empty chunk between matches", "touch in two chunks"],
        build: () => ({ values: ["aaabbb", "bbbaaa"], text: "aaabbbbbbaaa", cuts: [6, 0, 6] }),
      },
      {
        name: "a long text after a value",
        enters: ["long text"],
        build: () => ({ values: ["aabbab"], text: LONG_TEXT, cuts: [] }),
      },
      {
        name: "a value in two chunks",
        enters: ["value in two chunks"],
        build: () => ({ values: ["aabbab"], text: " aabbab ", cuts: [3] }),
      },
      {
        name: "a chunk ends in a value that starts inside another one",
        enters: ["overlap in two chunks"],
        build: () => ({ values: ["aaabbb", "bbbaaa"], text: "aaabbbaaa ", cuts: [6] }),
      },
      {
        name: "a value that starts inside itself, after a part that repeats",
        enters: ["starts inside itself"],
        build: () => ({ values: ["aabaaab"], text: "aabaaabaaab ", cuts: [] }),
      },
      {
        name: "the start of a value and then something else",
        enters: ["false start"],
        build: () => ({ values: ["aabbab"], text: " aabb a ", cuts: [4, 1] }),
      },
      {
        name: "a value that is the start of a longer one",
        enters: ["can become a longer value"],
        build: () => ({ values: ["aabbab", "aabbabbb"], text: "aabbab ", cuts: [6] }),
      },
      {
        name: "the same value again in the next chunk",
        enters: ["touch in two chunks"],
        build: () => ({ values: ["aabbab"], text: "aabbabaabbab", cuts: [6] }),
      },
    ],
  },
  reached: (plan) => {
    const { values, text } = encoded(plan);
    const found = values
      .filter((value) => value.length >= SHORTEST)
      .flatMap((value) =>
        Array.from(text, (_, at) => at)
          .filter((at) => text.startsWith(value, at))
          .map((at) => [at, at + value.length] as const),
      );
    const ends = chunksOf(encoded(plan))
      .slice(0, -1)
      .map((_, index, all) => all.slice(0, index + 1).join("").length);
    const overlaps = found.flatMap(([start, end]) =>
      found.filter(([from]) => start < from && from < end).map(([from]) => [from, end] as const),
    );
    return [
      ...(ends.some((cut) => (text.charCodeAt(cut) & 0xc0) === 0x80)
        ? ["cut inside a character"]
        : []),
      ...(plan.values.some(
        (value) =>
          value.length < SHORTEST && bytesOf(value).length >= SHORTEST && plan.text.includes(value),
      )
        ? ["short value with many bytes"]
        : []),
      ...(ends.some(
        (cut, index) =>
          ends[index + 1] === cut &&
          found.some(([, end]) => end === cut) &&
          found.some(([start]) => start === cut),
      )
        ? ["empty chunk between matches"]
        : []),
      ...(found.length > 0 && text === LONG_TEXT ? ["long text"] : []),
      ...(overlaps.length > 0 ? ["starts inside itself"] : []),
      ...(ends.some((cut) => found.some(([start, end]) => start < cut && cut < end))
        ? ["value in two chunks"]
        : []),
      ...(ends.some((cut) =>
        found.some(
          ([start, end]) =>
            end === cut &&
            values.some(
              (value) => value.length > end - start && value.startsWith(text.slice(start, end)),
            ),
        ),
      )
        ? ["can become a longer value"]
        : []),
      ...(ends.some((cut) => overlaps.some(([from, end]) => from < cut && cut <= end))
        ? ["overlap in two chunks"]
        : []),
      ...(ends.some((cut) => {
        const before = text.slice(0, cut);
        return (
          shown(before, values, false) !== shown(before, values, true) &&
          !found.some(([start, end]) => start < cut && cut < end)
        );
      })
        ? ["false start"]
        : []),
      ...(ends.some(
        (cut) => found.some(([, end]) => end === cut) && found.some(([at]) => at === cut),
      )
        ? ["touch in two chunks"]
        : []),
    ];
  },
  model: (plan) => {
    const output = encoded(plan);
    const chunks = chunksOf(output);
    return [
      ...chunks.map((_, index) => shown(chunks.slice(0, index + 1).join(""), output.values, false)),
      shown(output.text, output.values, true),
    ];
  },
  driver: async (plan, observe) => {
    const chunks = chunksOf(encoded(plan)).map((chunk) => Buffer.from(chunk, "latin1"));
    attempt(observe, () => {
      const masker = makeMasker(plan.values);
      const screen = chunks.map((chunk) => masker.push(chunk));
      const parts = [...screen, masker.end()].map((part) => Buffer.from(part).toString("latin1"));
      observe(
        "screens",
        parts.map((_, index) => parts.slice(0, index + 1).join("")),
      );
    });
    await attemptAsync(observe, async () => {
      // `run` has one stream for the output and one for the errors, so two runs share nothing.
      const masked = maskStream(plan.values)(Stream.fromIterable(chunks));
      const runs = await Effect.runPromise(
        Effect.all([Stream.runCollect(masked), Stream.runCollect(masked)]),
      );
      observe(
        "streams",
        runs.map((parts) => Buffer.concat(parts).toString("latin1")),
      );
      observe(
        "empty chunks",
        runs.flat().some((part) => part.length === 0),
      );
    });
  },
  check: (plan, observations, expected) => {
    const seen = byCheckpoint(observations);
    const screens = seen.get("screens");
    const error = differs("error", "stream", seen.get("error"), undefined);
    if (error) return error;
    const at = expected.findIndex(
      (screen, index) => !(Array.isArray(screens) && screens[index] === screen),
    );
    if (at === -1) {
      const done = expected.at(-1);
      return (
        differs("streams", "stream", seen.get("streams"), [done, done]) ??
        differs("empty chunks", "stream", seen.get("empty chunks"), false) ??
        pass
      );
    }
    const actual = Array.isArray(screens) ? JSON.stringify(screens[at]) : "nothing";
    return violation(
      "screens",
      `after ${JSON.stringify(chunksOf(encoded(plan)).slice(0, at + 1))}: ${actual} instead of ${JSON.stringify(expected[at])}`,
      "stream",
    );
  },
  work: { ratio: 2 },
  calibrations: [
    {
      name: "the end of the second value",
      law: "stream",
      history: { constructed: "a chunk ends in a value that starts inside another one" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "screens"
            ? { ...entry, value: ["***", "***aaa ", "***aaa "] }
            : entry,
        ),
    },
  ],
});

// "spellings". The plan says how the program prints the value, and `***` has to be there instead.

const SECRETS = [
  "p@ss/wörd+1?",
  'quote "and" \\ more',
  "-----BEGIN KEY-----\nMIIEvQ==\n-----END KEY-----",
  "日本語の鍵です",
  "plain-token-1",
  "two words (and more)",
  "a/b*c~d'e!(f) g=%é",
  "abc%23@def%C3g",
  "demo@123%",
  "demo@123%a",
  "é/<🔑>&'c:\\users'",
  "clé:\\keys\\",
  "12345",
  "first line\nab\nlast line",
  "a🔑bbé",
  "é日abb",
  "a\tb\fcde",
  "a\u2028b\u2029cd",
] as const;
/** What the program prints after a value. After nothing, the end of a value can look unfinished. */
const endings = fc.oneof(
  fc.constantFrom(" done\n", "", " in C:\\Temp\\Users.txt\n"),
  almostEscapes.map(
    (text) => ` ${text}\n`,
    // For fast-check, to make a failing history smaller.
    (ending) => String(ending).slice(1, -1),
  ),
);
const SPELLINGS = [
  "as it is",
  "Base64",
  "Base64 without padding",
  "Base64 for URLs",
  "hex",
  "hex in capital letters",
  "in a URL, with JavaScript",
  "in a URL, with Python",
  "in a path, with Python",
  "in a form, with JavaScript",
  "in a form, with Python",
  "as the password in a URL",
  "Base64 in a URL",
  "JSON in a URL",
  "line by line",
  ...JSON_WRITERS.map((writer) => `in JSON, with ${writer}` as const),
] as const;

interface Print {
  readonly secret: number;
  readonly spelling: (typeof SPELLINGS)[number];
  readonly ending: string;
  readonly cut: number;
}

/** Writes every byte as a number, except letters, digits and `kept`. */
const percent = (bytes: ReadonlyArray<number>, kept: string) =>
  bytes
    .map((byte) => {
      const character = String.fromCodePoint(byte);
      return /[a-z\d]/iu.test(character) || kept.includes(character)
        ? character
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");

const spell = ({ secret, spelling }: Pick<Print, "secret" | "spelling">): string => {
  const value = SECRETS[secret] ?? "";
  const bytes = [...new TextEncoder().encode(value)];
  const base64 = btoa(String.fromCodePoint(...bytes));
  switch (spelling) {
    case "as it is":
      return value;
    case "Base64":
      return base64;
    case "Base64 without padding":
      return base64.replaceAll("=", "");
    case "Base64 for URLs":
      return base64.replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
    case "hex":
      return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
    case "hex in capital letters":
      return spell({ secret, spelling: "hex" }).toUpperCase();
    // `encodeURIComponent`
    case "in a URL, with JavaScript":
      return percent(bytes, "-_.!~*'()");
    // `urllib.parse.quote(value, safe="")`
    case "in a URL, with Python":
      return percent(bytes, "-_.~");
    // `urllib.parse.quote(value)`
    case "in a path, with Python":
      return percent(bytes, "-_.~/");
    // `URLSearchParams`
    case "in a form, with JavaScript":
      return percent(bytes, "-_.* ").replaceAll(" ", "+");
    // `urllib.parse.quote_plus(value)`
    case "in a form, with Python":
      return percent(bytes, "-_.~ ").replaceAll(" ", "+");
    case "as the password in a URL": {
      const url = new URL("https://example.com");
      url.password = value;
      return url.password;
    }
    case "Base64 in a URL":
      return encodeURIComponent(base64);
    case "JSON in a URL":
      return encodeURIComponent(JSON.stringify([value]).slice(2, -2));
    case "line by line":
      return value.split("\n").join("\r\n   ");
    case "in JSON, with JavaScript":
      return inJsonWith("JavaScript", value);
    case "in JSON, with Python":
      return inJsonWith("Python", value);
    case "in JSON, with PHP":
      return inJsonWith("PHP", value);
    case "in JSON, with Swift":
      return inJsonWith("Swift", value);
    case "in JSON, with Go":
      return inJsonWith("Go", value);
    case "in JSON, with .NET":
      return inJsonWith(".NET", value);
  }
};

/** A program that asks a question waits for the answer, so the question has to be there. */
const isWaiting = (before: unknown, expected: string, ending: string) =>
  ending !== "" && before !== expected;

oracleProperty<Print, string>({
  id: "mask/spellings",
  owns: ["src/cli/mask.ts", "src/core/readings.ts"],
  law: {
    statement:
      "For every value, the output has `***` where the program prints it as it is, as Base64, as hex, in a URL or a form, in JSON, or line by line. The text after it does not wait for more output. Values and lines with fewer than 6 characters stay, and so do their spellings.",
    authority:
      'README.md: "also when the program prints them as Base64, hex, in a URL, in a form, in JSON, or line by line".',
    limits:
      "Base64 in lines of 76 characters, and Base64 of more than the value, are not found. JSON in a URL is found when JavaScript wrote it.",
  },
  histories: {
    arbitrary: fc.record({
      secret: fc.nat({ max: SECRETS.length - 1 }),
      spelling: fc.constantFrom(...SPELLINGS),
      ending: endings,
      cut: fc.nat({ max: 60 }),
    }),
    runs: 100,
    fixedSeeds: [1],
    states: [...SPELLINGS],
    constructed: [
      ...[-1, 0].map((more) => ({
        name: `a chunk ends ${more === 0 ? "after" : "inside of"} the last \`\\\\\` of a value in JSON`,
        enters: ["in JSON, with Python"],
        build: (): Print => {
          const print = { secret: 11, spelling: "in JSON, with Python" } as const;
          return { ...print, ending: " done\n", cut: `key=${spell(print)}`.length + more };
        },
      })),
      {
        name: "a UTF-8 character split before its last byte",
        enters: ["as it is"],
        build: (): Print => ({ secret: 14, spelling: "as it is", ending: " done\n", cut: 8 }),
      },
      {
        name: "a value before a path of Windows",
        enters: ["as it is"],
        build: (): Print => ({
          secret: 4,
          spelling: "as it is",
          ending: " in C:\\Temp\\Users.txt\n",
          cut: 0,
        }),
      },
      {
        name: "a value with a short line, line by line",
        enters: ["line by line"],
        build: (): Print => ({ secret: 13, spelling: "line by line", ending: " done\n", cut: 0 }),
      },
      ...SPELLINGS.flatMap((spelling) => [
        {
          name: `a value of five characters ${spelling}`,
          enters: [spelling],
          build: (base: Print): Print => ({ ...base, secret: 12, spelling }),
        },
        {
          name: `a key ${spelling}`,
          enters: [spelling],
          build: (base: Print): Print => ({ ...base, secret: 2, spelling, ending: " done\n" }),
        },
        {
          name: `a value with many signs ${spelling}`,
          enters: [spelling],
          build: (base: Print): Print => ({ ...base, secret: 6, spelling }),
        },
        {
          name: `a value with \`%23\` ${spelling}`,
          enters: [spelling],
          build: (base: Print): Print => ({ ...base, secret: 7, spelling }),
        },
        {
          name: `a value with signs of several bytes ${spelling}`,
          enters: [spelling],
          build: (base: Print): Print => ({ ...base, secret: 10, spelling }),
        },
        {
          name: `a value with \`%\` at its end ${spelling}, and nothing after it`,
          enters: [spelling],
          build: (base: Print): Print => ({ ...base, secret: 8, spelling, ending: "" }),
        },
      ]),
    ],
  },
  reached: ({ spelling }) => [spelling],
  model: ({ secret, spelling, ending }) => {
    const value = SECRETS[secret] ?? "";
    const parts = spelling === "line by line" ? value.split("\n") : [value];
    const shownAs = (part: string) => {
      if (part.length >= SHORTEST) return "***";
      return parts.length === 1 ? spell({ secret, spelling }) : part;
    };
    return `key=${parts.map(shownAs).join("\r\n   ")}${ending}`;
  },
  driver: (plan, observe) => {
    const bytes = Buffer.from(`key=${spell(plan)}${plan.ending}`);
    attempt(observe, () => {
      const masker = makeMasker([SECRETS[plan.secret] ?? ""]);
      const parts = [
        masker.push(bytes.subarray(0, plan.cut)),
        masker.push(bytes.subarray(plan.cut)),
        masker.end(),
      ];
      observe("before the end", Buffer.concat(parts.slice(0, -1)).toString());
      observe("screen", Buffer.concat(parts).toString());
    });
  },
  check: ({ ending }, observations, expected) => {
    const seen = byCheckpoint(observations);
    const before = seen.get("before the end");
    return (
      differs("error", "spellings", seen.get("error"), undefined) ??
      differs("screen", "spellings", seen.get("screen"), expected) ??
      (isWaiting(before, expected, ending)
        ? differs("before the end", "spellings", before, expected)
        : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the key in hex",
      law: "spellings",
      history: { constructed: "a key hex" },
      corrupt: () => [{ checkpoint: "screen", value: "key=2d2d2d done\n" }],
    },
  ],
});

// "numbers". Each byte of a value can be there as it is, or as `%` and its number.

interface Numbers {
  readonly secret: number;
  /** Which bytes are numbers. It starts again after the last one. */
  readonly numbers: ReadonlyArray<boolean>;
  /** A password in a URL keeps each `%`, and then letters and digits stay too. */
  readonly keepsPercent: boolean;
  readonly small: boolean;
  readonly space: " " | "+";
  readonly ending: string;
  readonly cuts: ReadonlyArray<number>;
}

const written = ({ secret, numbers, keepsPercent, small, space }: Numbers) =>
  [...new TextEncoder().encode(SECRETS[secret] ?? "")]
    .map((byte, index) => {
      const character = String.fromCodePoint(byte);
      if (character === " " && space === "+") return "+";
      if (keepsPercent && /[%a-z\d]/iu.test(character)) return character;
      // The bytes after these are a part of one character. And a form that has `+` for spaces
      // writes every other `+` as a number.
      const needed = character === "%" || byte > 127 || (character === "+" && space === "+");
      if (!needed && !numbers[index % numbers.length]) return character;
      const number = byte.toString(16).padStart(2, "0");
      return `%${small ? number : number.toUpperCase()}`;
    })
    .join("");

oracleProperty<Numbers, string>({
  id: "mask/numbers",
  owns: ["src/cli/mask.ts", "src/core/readings.ts"],
  law: {
    statement:
      "For every value of 6 or more characters and every choice of characters that a URL has as numbers, the output has one `***` instead of the value, no chunk shows a part of it, and the text after it does not wait for more output. A shorter value stays.",
    authority:
      'README.md: "also when the program prints them as Base64, hex, in a URL, in a form, in JSON, or line by line".',
    limits:
      "A program that writes numbers twice is not covered. A `%` at the end of the output so far waits for the next characters.",
  },
  histories: {
    arbitrary: fc.record({
      secret: fc.nat({ max: SECRETS.length - 1 }),
      numbers: fc.array(fc.boolean(), { minLength: 1, maxLength: 7 }),
      keepsPercent: fc.boolean(),
      small: fc.boolean(),
      space: fc.constantFrom(" " as const, "+" as const),
      ending: endings,
      cuts: fc.array(fc.nat({ max: 8 }), { maxLength: 12 }),
    }),
    runs: 300,
    fixedSeeds: [1],
    states: [
      "every byte",
      "keeps `%`",
      "small letters",
      "spaces as `+`",
      "a number in two chunks",
      "ends like an unfinished number",
    ],
    constructed: [
      {
        name: "every byte is a number, in small letters",
        enters: ["every byte", "small letters"],
        build: () => ({
          secret: 4,
          numbers: [true],
          keepsPercent: false,
          small: true,
          space: " ",
          ending: " done\n",
          cuts: [],
        }),
      },
      {
        name: "a password with `%23` in a URL",
        enters: ["keeps `%`"],
        build: () => ({
          secret: 7,
          numbers: [true],
          keepsPercent: true,
          small: false,
          space: " ",
          ending: " done\n",
          cuts: [],
        }),
      },
      ...[8, 9].map((secret) => ({
        name: `a password that ends in \`${SECRETS[secret]?.slice(8)}\`, and nothing after it`,
        enters: ["ends like an unfinished number"],
        build: (): Numbers => ({
          secret,
          numbers: [true],
          keepsPercent: true,
          small: false,
          space: " ",
          ending: "",
          cuts: [],
        }),
      })),
      {
        name: "a form with spaces",
        enters: ["spaces as `+`"],
        build: () => ({
          secret: 5,
          numbers: [false],
          keepsPercent: false,
          small: false,
          space: "+",
          ending: " done\n",
          cuts: [],
        }),
      },
      {
        name: "chunks end after `%` and after the first digit",
        enters: ["a number in two chunks"],
        // `key=` has four characters.
        build: () => ({
          secret: 4,
          numbers: [true],
          keepsPercent: false,
          small: false,
          space: " ",
          ending: " done\n",
          cuts: [5, 4, 3],
        }),
      },
    ],
  },
  reached: (plan) => {
    const { secret, numbers, keepsPercent, small, space, ending, cuts } = plan;
    const text = written(plan);
    return [
      ...(numbers.every(Boolean) && !keepsPercent ? ["every byte"] : []),
      ...(keepsPercent && (SECRETS[secret] ?? "").includes("%") ? ["keeps `%`"] : []),
      ...(small && /%\d?[a-f]/u.test(text) ? ["small letters"] : []),
      ...(space === "+" && (SECRETS[secret] ?? "").includes(" ") ? ["spaces as `+`"] : []),
      ...(chunksOf({ values: [], text: `key=${text}`, cuts })
        .slice(0, -1)
        .some((chunk) => /%.?$/u.test(chunk))
        ? ["a number in two chunks"]
        : []),
      ...(/%.?$/u.test(`${text}${ending}`) ? ["ends like an unfinished number"] : []),
    ];
  },
  model: (plan) =>
    `key=${(SECRETS[plan.secret] ?? "").length < SHORTEST ? written(plan) : "***"}${plan.ending}`,
  driver: (plan, observe) => {
    attempt(observe, () => {
      const masker = makeMasker([SECRETS[plan.secret] ?? ""]);
      const text = Buffer.from(`key=${written(plan)}${plan.ending}`).toString("latin1");
      const parts = [
        ...chunksOf({ values: [], text, cuts: plan.cuts }).map((chunk) =>
          masker.push(Buffer.from(chunk, "latin1")),
        ),
        masker.end(),
      ].map((part) => Buffer.from(part).toString());
      observe(
        "screens",
        parts.map((_, index) => parts.slice(0, index + 1).join("")),
      );
    });
  },
  check: ({ ending }, observations, expected) => {
    const seen = byCheckpoint(observations);
    const screens = seen.get("screens");
    const error = differs("error", "numbers", seen.get("error"), undefined);
    if (error) return error;
    const all = Array.isArray(screens) ? screens.map(String) : [];
    const early = all.find((screen) => !expected.startsWith(screen));
    if (isWaiting(all.at(-2), expected, ending)) {
      return violation("screens", `${JSON.stringify(all.at(-2))} before the end`, "numbers");
    }
    return early === undefined
      ? (differs("screens", "numbers", all.at(-1), expected) ?? pass)
      : violation("screens", `${JSON.stringify(early)} is not in ${expected}`, "numbers");
  },
  calibrations: [
    {
      name: "the first character of the value",
      law: "numbers",
      history: { constructed: "every byte is a number, in small letters" },
      corrupt: () => [{ checkpoint: "screens", value: ["key=%70", "key=*** done\n"] }],
    },
  ],
});

// "inside an escape". The value has some of the bytes, or of the halves, of the character.

interface Partly {
  readonly character: "é" | "日" | "🔑";
  /** The value ends with the first parts of the character, or starts with its last ones. */
  readonly at: "end" | "start";
  /** How many parts of it are missing in the value, or fewer when it has fewer. */
  readonly missing: number;
  readonly before: string;
  readonly after: string;
}

const partOf = <Part>(parts: ReadonlyArray<Part>, { at, missing }: Partly) => {
  const count = Math.max(1, parts.length - missing);
  return at === "end" ? parts.slice(0, count) : parts.slice(-count);
};
const besideOf = (plan: Partly, value: string, part: string) =>
  plan.at === "end" ? `${value}${part}` : `${part}${value}`;

oracleProperty<Partly, Readonly<Record<"output" | "answer", string>>>({
  id: "mask/inside-an-escape",
  owns: ["src/core/readings.ts"],
  law: {
    statement:
      "When a value contains only a part of a character that JSON writes as one escape, the mark stands for the value and the whole escape, and all other text is there once.",
    authority:
      'README.md: "also when the program prints them as Base64, hex, in a URL, in a form, in JSON, or line by line". docs/security.md, "What agents see", for answers.',
    limits: "In an answer, only characters that JavaScript stores as two halves have parts.",
  },
  histories: {
    arbitrary: fc.record({
      character: fc.constantFrom("é" as const, "日" as const, "🔑" as const),
      at: fc.constantFrom("end" as const, "start" as const),
      missing: fc.integer({ min: 1, max: 3 }),
      before: fc.constantFrom("", "key=", '{"a":"\\n'),
      after: fc.constantFrom("", " done", '\\u00e9"}'),
    }),
    runs: 100,
    fixedSeeds: [1],
    states: ["ends inside", "starts inside"],
    constructed: (["end", "start"] as const).flatMap((at) =>
      (["é", "日", "🔑"] as const).map((character) => ({
        name: `a value that ${at}s inside of ${character}`,
        enters: [`${at}s inside`],
        build: (): Partly => ({ character, at, missing: 1, before: "key=", after: " done" }),
      })),
    ),
  },
  reached: ({ at }) => [`${at}s inside`],
  model: ({ before, after }) => ({
    output: `${before}***${after}`,
    answer: `${before}[redacted]${after}`,
  }),
  driver: (plan, observe) => {
    const { character, before, after } = plan;
    const escape = character
      .split("")
      .map((half) => `\\u${half.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const text = `${before}${besideOf(plan, "plain-token", escape)}${after}`;
    attempt(observe, () => {
      // A password in a URL keeps its `%`, so the value stands for these bytes, too.
      const bytes = partOf([...new TextEncoder().encode(character)], plan);
      const values = [besideOf(plan, "plain-token", percent(bytes, ""))];
      const masker = makeMasker(values);
      const output = Buffer.concat([masker.push(Buffer.from(text)), masker.end()]).toString();
      const split = makeMasker(values);
      observe(
        "byte by byte",
        Buffer.concat([
          ...Array.from(Buffer.from(text), (byte) => split.push(Uint8Array.of(byte))),
          split.end(),
        ]).toString(),
      );
      const halves = character.length === 1 ? [character] : partOf(character.split(""), plan);
      const redact = redactor([besideOf(plan, "plain-token", halves.join(""))]);
      observe("both", { output, answer: redact(text) });
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "inside an escape", seen.get("error"), undefined) ??
      differs("both", "inside an escape", seen.get("both"), expected) ??
      differs("byte by byte", "inside an escape", seen.get("byte by byte"), expected.output) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the text before the value twice",
      law: "inside an escape",
      history: { constructed: "a value that ends inside of é" },
      corrupt: () => [
        {
          checkpoint: "both",
          value: {
            output: "key=***key=plain-token\\u00e9 done",
            answer: "key=[redacted] done",
          },
        },
      ],
    },
  ],
});
