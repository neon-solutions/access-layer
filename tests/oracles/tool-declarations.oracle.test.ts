/*
This oracle owns what `search` tells an agent about a tool: the TypeScript type of its arguments,
printed by `declareTool`. It owns `src/core/declarations.ts`.

```ts
declareTool({ server: "s", name: "t", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, needsApproval: false })
// → 'tools.s.t(args: {\n  id: string;\n}): Promise<unknown>'
declareTool({ server: "s", name: "slow-sum", inputSchema: {}, needsApproval: false })
// → 'tools.s["slow-sum"](args?: unknown): Promise<unknown>'
declareTool({ server: "s", name: "t", inputSchema: selfReferencing, needsApproval: false })
// → at most 20,000 characters, plus one line for each argument
```

Why is it not enough to print `properties`? A schema can say the same thing in many ways. A server
that needs `id` or `url` writes both under `properties` and adds
`anyOf: [{ required: ["id"] }, { required: ["url"] }]`. A printer that looks at `anyOf` first shows
an agent `unknown`, and the agent has to guess the names of the arguments.

A shape is what the arguments mean: fields with types, some of them required, and sometimes one of
two sets of fields. A spelling is how the schema says it: inline, behind a `$ref`, split over
`allOf`, or next to an `anyOf`.

The laws:

- "types fit": For every shape and every spelling of it, TypeScript accepts exactly the arguments
  that the shape allows, and a call with nothing when the shape allows `{}`. README, "Over MCP": `search` "returns their TypeScript types".
- "size limit": For every schema, also one that contains itself, the declaration has at most 20,000
  characters, plus one line for each argument. docs/security.md, "Limits".
- "repeated": The same limit for each kind of type, thousands of times. The same table.
- "left out": For every schema, a call can leave out the arguments exactly when `{}` fits. README,
  "Over MCP".
- "call path": For every name and description that a server chooses, the text before the
  arguments is a JavaScript expression for that tool. README, "Over MCP".
- "found by words": For every query, a tool matches when one of the words of the query is in its
  name or description, and a word in the name counts more. The `search` tool: "Find the MCP tools
  that you may call".

The model of "types fit" is a small function that decides whether a JSON value fits a shape. It
never sees a schema or a type. The driver writes each value into a program and asks the TypeScript
compiler. The samples leave out required fields and give fields a wrong type, so a type that is too
wide fails as well as one that is too narrow. Each literal and scalar alternative gets its own
call. Search compares the same words in composed and decomposed Unicode spellings.

Limits. Arguments that a shape does not mention are not judged, because JSON Schema allows them and
TypeScript warns about them. `not`, `if`, `patternProperties`, `$anchor` and references to other
documents are not generated; they print as wider types.
*/

import * as fc from "fast-check";
import { differs, type Observation, oracleProperty, pass, violation } from "@tanstack/oracles";
import ts from "typescript";

import { declareTool, matches } from "../../src/core/declarations.ts";
import { attempt, byCheckpoint } from "./support.ts";

type Json =
  string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Shapes: what the arguments mean.

/** Schemas that say nothing which TypeScript could express. */
const ANYTHING = [
  {},
  { type: "file" },
  { $ref: "https://example.com/schema.json" },
  { $ref: "#/$defs/missing/properties" },
  { allOf: [{}, { allOf: [] }] },
] as const;
type Scalar = "string" | "number" | "boolean";
type Simple =
  | { readonly kind: "scalar"; readonly of: Scalar }
  | { readonly kind: "literals"; readonly values: ReadonlyArray<string | number | boolean> }
  | { readonly kind: "either"; readonly of: ReadonlyArray<Scalar>; readonly listed: boolean }
  | { readonly kind: "list"; readonly of: Scalar; readonly typed: boolean }
  | { readonly kind: "tuple" }
  | { readonly kind: "values"; readonly of: Scalar }
  | { readonly kind: "anything"; readonly written: number };
type Shape = Simple | { readonly kind: "record"; readonly record: Fields<Simple> };

interface Field<S> {
  readonly shape: S;
  readonly required: boolean;
  readonly described: boolean;
}
type Spelling =
  "inline" | "ref" | "allOf" | "beside allOf" | "beside ref" | "ref to a part" | "ref, not encoded";
interface Fields<S> {
  readonly fields: ReadonlyArray<Field<S>>;
  readonly spelling: Spelling;
}
interface Arguments extends Fields<Shape> {
  /** One of these sets of fields has to fit as well. Empty means that there is no choice. */
  readonly choice: ReadonlyArray<ReadonlyArray<Field<Simple>>>;
  readonly choiceSpelling: "beside" | "in allOf";
  /** `a` or `b` has to be there, although neither is required alone. */
  readonly oneNeeded: boolean;
  /** How the schema says that other arguments are fine too. */
  readonly open: "no" | "true" | "schema" | "pattern";
}

const NAMES = ["a", "b", "c-d", "e", "日本語", 'a"b'] as const;
const nameOf = (index: number, prefix = "") => `${prefix}${NAMES[index] ?? `f${index}`}`;
const CHOICE_PREFIX = "x_";

const scalar = fc.constantFrom<Scalar>("string", "number", "boolean");
const simple: fc.Arbitrary<Simple> = fc.oneof(
  fc.record({ kind: fc.constant("scalar" as const), of: scalar }),
  fc.record({
    kind: fc.constant("literals" as const),
    values: fc.uniqueArray(
      fc.constantFrom<string | number | boolean>(
        "on",
        "off",
        'say "hi"',
        "two\nlines",
        0,
        1,
        -2.5,
        true,
        false,
      ),
      {
        minLength: 1,
        maxLength: 3,
      },
    ),
  }),
  fc.record({
    kind: fc.constant("either" as const),
    of: fc.uniqueArray(scalar, { minLength: 2, maxLength: 3 }),
    listed: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("list" as const), of: scalar, typed: fc.boolean() }),
  fc.record({ kind: fc.constant("tuple" as const) }),
  fc.record({ kind: fc.constant("values" as const), of: scalar }),
  fc.record({
    kind: fc.constant("anything" as const),
    written: fc.nat({ max: ANYTHING.length - 1 }),
  }),
);
const field = <S>(shape: fc.Arbitrary<S>) =>
  fc.record({ shape, required: fc.boolean(), described: fc.boolean() });
const spelling = fc.constantFrom<Spelling>(
  "inline",
  "ref",
  "allOf",
  "beside allOf",
  "beside ref",
  "ref to a part",
  "ref, not encoded",
);
const shape: fc.Arbitrary<Shape> = fc.oneof(
  { weight: 3, arbitrary: simple },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("record" as const),
      record: fc.record({ fields: fc.array(field(simple), { maxLength: 3 }), spelling }),
    }),
  },
);
const argumentsArbitrary: fc.Arbitrary<Arguments> = fc.record({
  fields: fc.array(field(shape), { maxLength: NAMES.length }),
  spelling,
  choice: fc.array(fc.array(field(simple), { minLength: 1, maxLength: 2 }), { maxLength: 2 }),
  choiceSpelling: fc.constantFrom("beside" as const, "in allOf" as const),
  oneNeeded: fc.boolean(),
  open: fc.constantFrom("no" as const, "true" as const, "schema" as const, "pattern" as const),
});

// Spellings: the JSON Schema of a shape.

const spellSimple = (value: Simple): JsonObject => {
  switch (value.kind) {
    case "scalar":
      return { type: value.of };
    case "literals":
      return value.values.length === 1 && value.values[0] !== undefined
        ? { const: value.values[0] }
        : { enum: value.values };
    case "either":
      return value.listed ? { type: value.of } : { anyOf: value.of.map((type) => ({ type })) };
    case "list":
      return { ...(value.typed ? { type: "array" } : {}), items: { type: value.of } };
    case "tuple":
      return { prefixItems: [{ type: "string" }], items: { type: "number" } };
    case "values":
      return { type: "object", additionalProperties: { type: value.of } };
    case "anything":
      return ANYTHING[value.written] ?? {};
  }
};

const pointer = (name: string) =>
  `#/$defs/${encodeURIComponent(name.replaceAll("~", "~0").replaceAll("/", "~1"))}`;

const spellObject = (
  fields: ReadonlyArray<readonly [name: string, schema: Json, field: Field<unknown>]>,
): JsonObject => {
  const required = fields.filter(([, , { required: needed }]) => needed).map(([name]) => name);
  return {
    type: "object",
    properties: Object.fromEntries(
      fields.map(([name, schema, { described }]) => [
        name,
        described && isObject(schema) ? { ...schema, description: "What it is */ for" } : schema,
      ]),
    ),
    ...(required.length > 0 ? { required } : {}),
  };
};

const define = (definitions: Record<string, Json>, schema: Json) => {
  const name = `Part ${Object.keys(definitions).length}/~`;
  definitions[name] = schema;
  return pointer(name);
};

/** Some servers put the name into the reference as it is, although `%` starts a code there. */
const defineRaw = (definitions: Record<string, Json>, schema: Json) => {
  const name = `100% ${Object.keys(definitions).length}`;
  definitions[name] = schema;
  return `#/$defs/${name}`;
};

const spellFields = (
  fields: ReadonlyArray<readonly [name: string, schema: Json, field: Field<unknown>]>,
  how: Spelling,
  definitions: Record<string, Json>,
): JsonObject => {
  const half = Math.ceil(fields.length / 2);
  const [first, second] = [spellObject(fields.slice(0, half)), spellObject(fields.slice(half))];
  switch (how) {
    case "inline":
      return spellObject(fields);
    case "ref":
      return { $ref: define(definitions, spellObject(fields)) };
    case "allOf":
      return { allOf: [first, second] };
    case "beside allOf":
      return { ...first, allOf: [second] };
    case "beside ref":
      return { ...first, $ref: define(definitions, second) };
    case "ref, not encoded":
      return { $ref: defineRaw(definitions, spellObject(fields)) };
    case "ref to a part":
      // Generators also point into the middle of another part, and through a list.
      return { $ref: `${define(definitions, { anyOf: [spellObject(fields)] })}/anyOf/0` };
  }
};

const spellShape = (value: Shape, definitions: Record<string, Json>): JsonObject =>
  value.kind === "record"
    ? spellFields(
        value.record.fields.map((each, index) => [nameOf(index), spellSimple(each.shape), each]),
        value.record.spelling,
        definitions,
      )
    : spellSimple(value);

const spellArguments = (args: Arguments): JsonObject => {
  const definitions: Record<string, Json> = {};
  const fields = args.fields.map(
    (each, index) => [nameOf(index), spellShape(each.shape, definitions), each] as const,
  );
  const base = spellFields(fields, args.spelling, definitions);
  const choice = args.choice.map((option, at) =>
    spellObject(
      option.map((each, index) => [
        nameOf(index, `${CHOICE_PREFIX}${at}_`),
        spellSimple(each.shape),
        each,
      ]),
    ),
  );
  const needed = args.oneNeeded
    ? [{ anyOf: [{ required: [nameOf(0)] }, { required: [nameOf(1)] }] }]
    : [];
  // With `oneOf`, exactly one has to fit. Two that need nothing would fit together.
  const alternatives: JsonObject = args.choice.every((option) =>
    option.some(({ required }) => required),
  )
    ? { oneOf: choice }
    : { anyOf: choice };
  const parts: ReadonlyArray<JsonObject> = [
    ...needed,
    ...(choice.length > 0
      ? [
          args.choiceSpelling === "in allOf" || (args.oneNeeded && "anyOf" in alternatives)
            ? { allOf: [alternatives] }
            : alternatives,
        ]
      : []),
  ];
  const open: JsonObject = {
    no: {},
    true: { additionalProperties: true },
    schema: { additionalProperties: {} },
    pattern: { patternProperties: { "^other$": { type: "number" } } },
  }[args.open];
  // Beside `allOf`, a type for the other arguments would also be about the ones in `allOf`.
  if (parts.length === 0 && args.spelling === "inline" && args.open === "schema") {
    return { ...base, additionalProperties: { type: "number" }, $defs: definitions };
  }
  const together: JsonObject =
    parts.length === 0
      ? { ...base, ...open }
      : args.choiceSpelling === "in allOf" || "allOf" in base
        ? { allOf: [...parts, base], ...open }
        : { ...base, ...Object.assign({}, ...parts), ...open };
  return { ...together, $defs: definitions };
};

// The model: whether a value fits a shape.

const fitsSimple = (value: Simple, actual: Json): boolean => {
  switch (value.kind) {
    case "scalar":
      return typeof actual === value.of;
    case "literals":
      return value.values.some((allowed) => allowed === actual);
    case "either":
      return value.of.some((type) => typeof actual === type);
    case "list":
      return Array.isArray(actual) && actual.every((item) => typeof item === value.of);
    case "tuple":
      return Array.isArray(actual);
    case "values":
      return isObject(actual) && Object.values(actual).every((item) => typeof item === value.of);
    case "anything":
      return true;
  }
};

const fitsFields = <S>(
  fields: ReadonlyArray<Field<S>>,
  prefix: string,
  actual: JsonObject,
  fits: (shape: S, value: Json) => boolean,
) =>
  fields.every((each, index) => {
    const value = actual[nameOf(index, prefix)];
    return value === undefined ? !each.required : fits(each.shape, value);
  });

const fitsShape = (value: Shape, actual: Json): boolean =>
  value.kind === "record"
    ? isObject(actual) && fitsFields(value.record.fields, "", actual, fitsSimple)
    : fitsSimple(value, actual);

const fitsArguments = (args: Arguments, actual: JsonObject) =>
  fitsFields(args.fields, "", actual, fitsShape) &&
  (args.choice.length === 0 ||
    args.choice.some((option, at) =>
      fitsFields(option, `${CHOICE_PREFIX}${at}_`, actual, fitsSimple),
    )) &&
  (!args.oneNeeded || nameOf(0) in actual || nameOf(1) in actual);

/** Whether the value has arguments of a choice that it does not fit, next to one that it fits. */
const strayChoice = (args: Arguments, actual: JsonObject) =>
  args.choice.some((option, at) => {
    const prefix = `${CHOICE_PREFIX}${at}_`;
    return (
      Object.keys(actual).some((name) => name.startsWith(prefix)) &&
      !fitsFields(option, prefix, actual, fitsSimple)
    );
  });

// Samples: arguments that fit, and ones with a single mistake.

const example = (value: Shape): Json => {
  const ofScalar = { string: "text", number: 7, boolean: false } as const;
  switch (value.kind) {
    case "scalar":
      return ofScalar[value.of];
    case "literals":
      return value.values.at(-1) ?? null;
    case "either":
      return ofScalar[value.of.at(-1) ?? "string"];
    case "list":
      return [ofScalar[value.of]];
    case "tuple":
      return ["text", 7];
    case "values":
      return { any: ofScalar[value.of] };
    case "anything":
      return "text";
    case "record":
      return Object.fromEntries(
        value.record.fields.map((each, index) => [nameOf(index), example(each.shape)]),
      );
  }
};

/** Values of other types. One of them does not fit, whatever the shape is. */
const STRANGERS: ReadonlyArray<Json> = ["stranger", 41, null, ["text", 7]];

const without = (value: JsonObject, name: string): JsonObject =>
  Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));

const alternativesOf = (value: Shape): ReadonlyArray<Json> => {
  if (value.kind === "literals") return value.values;
  if (value.kind === "either") return value.of.map((of) => example({ kind: "scalar", of }));
  if (value.kind === "list") return [[], [example({ kind: "scalar", of: value.of }), null]];
  return [];
};

const samplesOf = (args: Arguments): ReadonlyArray<JsonObject> => {
  const base = Object.fromEntries(
    args.fields.map((each, index) => [nameOf(index), example(each.shape)] as const),
  );
  const options = args.choice.map((option, at) =>
    Object.fromEntries(
      option.map((each, index) => [nameOf(index, `${CHOICE_PREFIX}${at}_`), example(each.shape)]),
    ),
  );
  const complete =
    options.length === 0 ? [base] : options.map((option) => ({ ...base, ...option }));
  const [first = {}] = complete;
  const nested = args.fields.flatMap((each, index) => {
    const value = first[nameOf(index)];
    if (each.shape.kind !== "record" || !isObject(value)) return [];
    return Object.keys(value).flatMap((name) => [
      { ...first, [nameOf(index)]: without(value, name) },
      { ...first, [nameOf(index)]: { ...value, [name]: null } },
    ]);
  });
  return [
    ...complete,
    {},
    ...Object.keys(first).flatMap((name) => [
      without(first, name),
      ...STRANGERS.map((stranger) => ({ ...first, [name]: stranger })),
    ]),
    ...nested,
    ...args.fields.flatMap((each, index) =>
      alternativesOf(each.shape).map((value) => ({ ...first, [nameOf(index)]: value })),
    ),
    ...args.fields.flatMap((each, index) =>
      each.shape.kind === "values" ? [{ ...first, [nameOf(index)]: { any: null } }] : [],
    ),
    ...(args.open === "no" ? [] : [{ ...first, other: 1 }]),
  ];
};

interface TypePlan {
  readonly args: Arguments;
  readonly schema: JsonObject;
  readonly samples: ReadonlyArray<JsonObject>;
}

// The driver: the TypeScript compiler decides which samples the printed type accepts.

const LIBRARY = `interface Array<T> { length: number; [n: number]: T }
interface Boolean { valueOf(): boolean } interface CallableFunction {} interface Function {} interface IArguments {}
interface NewableFunction {} interface Number { toFixed(): string } interface Object {} interface RegExp {}
interface String { trim(): string } interface Promise<T> { value: T }
type Record<K extends string, T> = { [P in K]: T };`;
const library = ts.createSourceFile("lib.d.ts", LIBRARY, ts.ScriptTarget.ES2022);

const diagnose = (source: string) => {
  const file = ts.createSourceFile("program.ts", source, ts.ScriptTarget.ES2022);
  const program = ts.createProgram({
    rootNames: ["lib.d.ts", "program.ts"],
    options: { noLib: true, strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, types: [] },
    host: {
      fileExists: (name) => name === "lib.d.ts" || name === "program.ts",
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => "",
      getDefaultLibFileName: () => "lib.d.ts",
      getNewLine: () => "\n",
      getSourceFile: (name) =>
        name === "lib.d.ts" ? library : name === "program.ts" ? file : undefined,
      readFile: () => undefined,
      useCaseSensitiveFileNames: () => true,
      writeFile: () => {},
    },
  });
  return {
    syntax: program.getSyntacticDiagnostics(file).length,
    lines: new Set(
      program
        .getSemanticDiagnostics(file)
        .map(({ start = 0 }) => file.getLineAndCharacterOfPosition(start).line),
    ),
  };
};

const declare = (inputSchema: unknown) =>
  declareTool({ server: "s", name: "t", inputSchema, needsApproval: false });

const inline = (args: Partial<Arguments>, base: Arguments): Arguments => ({
  ...base,
  spelling: "inline",
  choice: [],
  oneNeeded: false,
  open: "no",
  ...args,
});
const text = (required: boolean): Field<Simple> => ({
  shape: { kind: "scalar", of: "string" },
  required,
  described: false,
});
const number = (required: boolean): Field<Simple> => ({
  shape: { kind: "scalar", of: "number" },
  required,
  described: false,
});

type Verdict = "accepted" | "refused" | "either";

oracleProperty<Arguments, ReadonlyArray<Verdict>, TypePlan>({
  id: "declarations/types-fit",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every shape of arguments and every spelling of it in JSON Schema, TypeScript accepts exactly the arguments that the shape allows, and a call with nothing when the shape allows `{}`. A result with the same schema has the same type. Only a choice has parentheses, and `Record<string, unknown>` never stands next to another type.",
    authority: 'README.md, "Over MCP": `search` "returns their TypeScript types".',
    limits:
      "Extra arguments are judged only when the schema mentions them, and arguments of a choice that is not used can go either way. `not`, `if`, `patternProperties`, `$anchor` and references to other documents are not generated. Types cannot say that exactly one of several choices fits, so `oneOf` is as wide as `anyOf`. `items` without a `type` is read as a list.",
  },
  histories: {
    arbitrary: argumentsArbitrary,
    runs: 60,
    fixedSeeds: [1],
    states: [
      "choice beside fields",
      "choice in allOf",
      "one of two needed",
      "ref",
      "allOf",
      "nested record",
      "open",
      "nothing needed",
      "mixed literals",
      "quoted argument names",
    ],
    constructed: [
      {
        name: "a named field and additional properties beside an unrestricted object",
        enters: ["open", "allOf"],
        build: (base): Arguments =>
          inline({ fields: [text(true)], spelling: "beside allOf", open: "schema" }, base),
      },
      {
        name: "literal alternatives and quoted names behind a reference",
        enters: ["ref", "mixed literals", "quoted argument names"],
        build: (base): Arguments =>
          inline(
            {
              spelling: "ref",
              fields: [
                text(true),
                number(false),
                text(false),
                number(true),
                { ...text(true), shape: { kind: "literals", values: ['say "hi"', false, 0] } },
                {
                  ...text(true),
                  shape: { kind: "either", of: ["boolean", "string"], listed: true },
                },
              ],
            },
            base,
          ),
      },
      {
        name: "one of two optional arguments is needed",
        enters: ["one of two needed"],
        build: (base): Arguments =>
          inline({ fields: [text(false), text(false)], oneNeeded: true }, base),
      },
      {
        name: "fields next to a choice of fields",
        enters: ["choice beside fields"],
        build: (base): Arguments =>
          inline(
            {
              fields: [text(true)],
              choice: [[text(true)], [number(true)]],
              choiceSpelling: "beside",
            },
            base,
          ),
      },
      {
        name: "a choice and fields in allOf",
        enters: ["choice in allOf"],
        build: (base): Arguments =>
          inline(
            {
              fields: [text(true)],
              choice: [[text(true)], [number(true)]],
              choiceSpelling: "in allOf",
            },
            base,
          ),
      },
      {
        name: "fields behind a reference",
        enters: ["ref"],
        build: (base): Arguments =>
          inline({ fields: [text(true), number(true)], spelling: "ref to a part" }, base),
      },
      {
        name: "fields next to more fields in allOf",
        enters: ["allOf"],
        build: (base): Arguments =>
          inline({ fields: [text(true), number(true)], spelling: "beside allOf" }, base),
      },
      {
        name: "a record in an argument",
        enters: ["nested record"],
        build: (base): Arguments =>
          inline(
            {
              fields: [
                {
                  shape: {
                    kind: "record",
                    record: { fields: [text(true), number(false)], spelling: "beside ref" },
                  },
                  required: true,
                  described: true,
                },
              ],
            },
            base,
          ),
      },
      {
        name: "arguments that the schema leaves open",
        enters: ["open"],
        build: (base): Arguments => inline({ fields: [text(true)], open: "true" }, base),
      },
      {
        name: "arguments that a schema or a pattern allows",
        enters: ["open"],
        build: (base): Arguments => inline({ fields: [], open: "pattern" }, base),
      },
      {
        name: "a type for every argument, and no names",
        enters: ["open", "nothing needed"],
        build: (base): Arguments => inline({ fields: [], open: "schema" }, base),
      },
      {
        name: "a choice in which one side needs nothing",
        enters: ["choice beside fields", "nothing needed"],
        build: (base): Arguments =>
          inline(
            {
              fields: [text(false)],
              choice: [[text(false)], [number(true)]],
              choiceSpelling: "beside",
            },
            base,
          ),
      },
      {
        name: "a choice inside allOf inside allOf",
        enters: ["choice in allOf", "allOf"],
        build: (base): Arguments =>
          inline(
            {
              fields: [text(true), number(true)],
              spelling: "allOf",
              choice: [[text(true)], [number(true)]],
              choiceSpelling: "in allOf",
            },
            base,
          ),
      },
    ],
  },
  resolve: (args) => ({ args, schema: spellArguments(args), samples: samplesOf(args) }),
  reached: ({ args }) => [
    ...(args.choice.length > 0 && args.choiceSpelling === "beside" ? ["choice beside fields"] : []),
    ...(args.choice.length > 0 && args.choiceSpelling === "in allOf" ? ["choice in allOf"] : []),
    ...(args.fields.some(
      ({ shape: value }) =>
        value.kind === "literals" &&
        new Set(value.values.map((literal) => typeof literal)).size > 1,
    )
      ? ["mixed literals"]
      : []),
    ...(args.fields.length >= NAMES.length ? ["quoted argument names"] : []),
    ...(args.oneNeeded ? ["one of two needed"] : []),
    ...(args.spelling.includes("ref") ? ["ref"] : []),
    ...(args.spelling.includes("allOf") ? ["allOf"] : []),
    ...(args.fields.some((each) => each.shape.kind === "record") ? ["nested record"] : []),
    ...(args.open === "no" ? [] : ["open"]),
    ...(fitsArguments(args, {}) ? ["nothing needed"] : []),
  ],
  // One verdict for each sample, and one for a call without arguments. The model reads the shape, never the schema.
  model: ({ args, samples }) => [
    ...samples.map((sample): Verdict => {
      if (!fitsArguments(args, sample)) return "refused";
      return strayChoice(args, sample) ? "either" : "accepted";
    }),
    // A call with nothing is a call with `{}`.
    fitsArguments(args, {}) ? "accepted" : "refused",
  ],
  driver: ({ schema, samples }, observe) => {
    let declaration = "";
    attempt(observe, () => {
      declaration = declare(schema);
    });
    const signature = declaration.slice(declaration.indexOf("(args"));
    const head = `declare function call${signature};\n`;
    const offset = head.split("\n").length - 1;
    const { syntax, lines } = diagnose(
      head +
        [...samples.map((sample) => JSON.stringify(sample)), ""]
          .map((sample) => `call(${sample});`)
          .join("\n"),
    );
    observe("syntax errors", syntax);
    observe("parentheses", signature.slice(1).includes("("));
    observe("filler", /Record<string, unknown> &|& Record<string, unknown>/u.test(signature));
    let result = "";
    attempt(observe, () => {
      result = declareTool({
        server: "s",
        name: "t",
        inputSchema: {},
        outputSchema: schema,
        needsApproval: false,
      });
    });
    observe(
      "result has the same type",
      signature
        .replace(/^\(args\??: /u, "(args?: unknown): Promise<")
        .replace(/\): Promise<unknown>$/u, ">") === result.slice(result.indexOf("(args")),
    );
    observe(
      "accepted",
      [...samples, "nothing"].map((_, index) =>
        lines.has(offset + index) ? "refused" : "accepted",
      ),
    );
  },
  check: ({ samples, args: { choice, oneNeeded } }, observations, expected) => {
    const seen = byCheckpoint(observations);
    const accepted = seen.get("accepted");
    const at = expected.findIndex(
      (verdict, index) =>
        verdict !== "either" && !(Array.isArray(accepted) && accepted[index] === verdict),
    );
    return (
      differs("error", "types fit", seen.get("error"), undefined) ??
      differs("syntax errors", "types fit", seen.get("syntax errors"), 0) ??
      (choice.length > 0 || oneNeeded
        ? undefined
        : differs("parentheses", "types fit", seen.get("parentheses"), false)) ??
      differs("filler", "types fit", seen.get("filler"), false) ??
      differs(
        "result has the same type",
        "types fit",
        seen.get("result has the same type"),
        true,
      ) ??
      (at === -1
        ? pass
        : violation(
            "accepted",
            `${JSON.stringify(samples[at] ?? "a call without arguments")} should be ${expected[at]}`,
            "types fit",
          ))
    );
  },
  calibrations: [
    {
      name: "a type that accepts everything",
      law: "types fit",
      history: { constructed: "fields next to a choice of fields" },
      corrupt: (trace: ReadonlyArray<Observation>, { samples }) =>
        trace.map((entry) =>
          entry.checkpoint === "accepted"
            ? { ...entry, value: [...samples.map(() => "accepted"), "refused"] }
            : entry,
        ),
    },
  ],
});

// "size limit". Each part refers to others, so the text would grow with every level.

interface Knot {
  /** How many arguments the tool has. */
  readonly width: number;
  /** `itself`: every argument is the whole schema. `next`: each of the parts uses the next one. */
  readonly refers: "itself" | "next" | "a choice of itself";
  readonly parts: number;
  readonly described: boolean;
  /** The arguments are split over `allOf`, instead of written under `properties`. */
  readonly split: boolean;
  readonly wrapped: "plain" | "list" | "record" | "choice";
  /** `codes` is one enum that is longer than everything that `search` shows about a tool. */
  readonly leaf: "text" | "codes";
  /** One more argument, which comes after all of the others and is a boolean. */
  readonly last: boolean;
}
const MAX_CHARACTERS = 20_000;
/** A line has a name and a short type, and maybe a description of up to 300 characters. */
const LINE = 20;
const DESCRIBED_LINE = LINE + 320;
/** The text around the arguments. */
const CALL = "tools.s.t(args: {\n}): Promise<unknown>".length;
const CODES = Array.from({ length: 4000 }, (_, index) => `code ${index}`);

const spellKnot = (knot: Knot): JsonObject => {
  const { width, refers, parts, described, split, wrapped, leaf, last } = knot;
  const more: JsonObject = described ? { description: "words ".repeat(80) } : {};
  const members = (target: JsonObject): JsonObject =>
    Object.fromEntries(Array.from({ length: width }, (_, index) => [`p${index}`, target]));
  if (refers === "itself") {
    return { type: "object", properties: members({ $ref: "#", ...more }) };
  }
  if (refers === "a choice of itself") {
    const all = Array.from({ length: width }, () => ({ $ref: "#/$defs/any" }));
    return {
      type: "object",
      properties: { p0: { $ref: "#/$defs/any" } },
      $defs: { any: { anyOf: [...all, { type: "string" }] } },
    };
  }
  const use = (index: number): JsonObject => {
    const reference: JsonObject = { $ref: `#/$defs/d${index}` };
    switch (wrapped) {
      case "plain":
        return { ...reference, ...more };
      case "list":
        return { type: "array", items: reference, ...more };
      case "record":
        return { type: "object", additionalProperties: reference, ...more };
      case "choice":
        return { anyOf: [reference, { type: "null" }], ...more };
    }
  };
  const root: JsonObject = {
    type: "object",
    properties: { ...members(use(0)), ...(last ? { last: { type: "boolean" } } : {}) },
  };
  return {
    ...(split ? { allOf: [root] } : root),
    $defs: Object.fromEntries(
      Array.from({ length: parts }, (_, index): readonly [string, Json] => [
        `d${index}`,
        index + 1 === parts
          ? leaf === "codes"
            ? { enum: CODES }
            : { type: "string" }
          : { type: "object", properties: members(use(index + 1)) },
      ]),
    ),
  };
};

interface Printed {
  readonly names: ReadonlyArray<string>;
  readonly atMost: number;
  readonly atLeast: number;
  /** How many times `string` is there, when everything fits. */
  readonly texts: number | "open";
  /** The type of the last argument, when nothing before it used the space up. */
  readonly last: "boolean" | "open";
}

const plainKnot = (knot: Knot): Knot => ({
  ...knot,
  refers: "next",
  split: false,
  wrapped: "plain",
  leaf: "text",
  last: false,
});

oracleProperty<Knot, Printed>({
  id: "declarations/size-limit",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every schema, also one that contains itself, the declaration is TypeScript that names every argument, and it has at most 20,000 characters, plus one line for each argument. It leaves out nothing when everything fits, a type that does not fit takes no short ones with it, and it uses at least half of the space before it leaves something out.",
    authority: 'docs/security.md, "Limits": the types of a tool in an answer of `search`.',
    limits: "At most 12 arguments and 6 parts, which is 80 times over the limit without one.",
  },
  histories: {
    arbitrary: fc.record({
      width: fc.oneof(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 60, max: 90 })),
      refers: fc.constantFrom("next" as const, "itself" as const, "a choice of itself" as const),
      parts: fc.integer({ min: 1, max: 6 }),
      described: fc.boolean(),
      split: fc.boolean(),
      wrapped: fc.constantFrom(
        "plain" as const,
        "list" as const,
        "record" as const,
        "choice" as const,
      ),
      leaf: fc.constantFrom("text" as const, "codes" as const),
      last: fc.boolean(),
    }),
    runs: 60,
    fixedSeeds: [1],
    states: [
      "contains itself",
      "grows with each part",
      "grows wide",
      "choice of itself",
      "fits",
      "split and too long",
      "too long enum",
      "too long descriptions",
      "fills up",
      "after a too long enum",
    ],
    constructed: [
      {
        name: "every argument is the whole schema",
        enters: ["contains itself"],
        build: (base): Knot => ({ ...base, width: 12, refers: "itself" }),
      },
      ...(["plain", "list", "record", "choice"] as const).map((wrapped) => ({
        name: `each part uses the next one twelve times (${wrapped})`,
        enters: ["grows with each part"],
        build: (base: Knot): Knot => ({
          ...plainKnot(base),
          width: 12,
          parts: 5,
          described: false,
          wrapped,
        }),
      })),
      {
        name: "a choice of itself",
        enters: ["choice of itself"],
        build: (base): Knot => ({ ...base, width: 8, refers: "a choice of itself" }),
      },
      {
        name: "arguments with records that fit",
        enters: ["fits"],
        build: (base): Knot => ({ ...plainKnot(base), width: 6, parts: 2, described: true }),
      },
      {
        name: "described arguments in allOf that do not fit",
        enters: ["split and too long"],
        build: (base): Knot => ({
          ...plainKnot(base),
          width: 12,
          parts: 4,
          described: true,
          split: true,
        }),
      },
      {
        name: "80 described arguments in allOf",
        enters: ["too long descriptions"],
        build: (base): Knot => ({
          ...plainKnot(base),
          width: 80,
          parts: 1,
          described: true,
          split: true,
        }),
      },
      {
        name: "65 choices of 65 choices in allOf",
        enters: ["grows wide"],
        build: (base): Knot => ({
          ...plainKnot(base),
          width: 65,
          parts: 2,
          described: true,
          split: true,
          wrapped: "choice",
        }),
      },
      {
        name: "90 arguments with 90 more in each",
        enters: ["fills up"],
        build: (base): Knot => ({ ...plainKnot(base), width: 90, parts: 2, described: false }),
      },
      {
        name: "a boolean after an enum that is too long",
        enters: ["after a too long enum"],
        build: (base): Knot => ({
          ...plainKnot(base),
          width: 3,
          parts: 1,
          leaf: "codes",
          last: true,
        }),
      },
      {
        name: "an enum that is too long, used 144 times",
        enters: ["too long enum"],
        build: (base): Knot => ({
          ...plainKnot(base),
          width: 12,
          parts: 2,
          described: false,
          leaf: "codes",
        }),
      },
    ],
  },
  reached: ({ width, refers, parts, split, leaf, described, last }) => {
    if (refers === "a choice of itself") return ["choice of itself"];
    if (refers === "itself") return width > 8 ? ["contains itself"] : [];
    if (leaf === "codes") {
      return [
        ...(width ** parts > 100 ? ["too long enum"] : []),
        ...(last && width < 9 && parts === 1 ? ["after a too long enum"] : []),
      ];
    }
    if (split && described && width > 50 && parts > 1) return ["grows wide"];
    if (split && described && width > 70) return ["too long descriptions"];
    if (width > 70 && parts > 1) return ["fills up"];
    if (width ** parts <= 36 && parts > 1) return ["fits"];
    if (width < 9 || parts < 4) return [];
    return ["grows with each part", ...(split ? ["split and too long"] : [])];
  },
  model: ({ width, refers, parts, leaf, described, last }) => {
    const count = refers === "a choice of itself" ? 1 : width;
    const hasLast = refers === "next" && last;
    const line = described ? DESCRIBED_LINE : LINE;
    const lines = Array.from({ length: parts }, (_, index) => width ** (index + 1)).reduce(
      (sum, more) => sum + more,
      0,
    );
    const isTree = refers === "next" && leaf === "text";
    return {
      names: [
        ...Array.from({ length: count }, (_, index) => `p${index}`),
        ...(hasLast ? ["last"] : []),
      ],
      atMost: MAX_CHARACTERS + (count + 1) * line + CALL,
      // A line with a type has more than 10 characters, so the texts alone would not fit.
      atLeast: isTree && width ** parts * 10 > MAX_CHARACTERS ? MAX_CHARACTERS / 2 : 0,
      texts: isTree && lines * (line + 40) <= MAX_CHARACTERS ? width ** parts : "open",
      // Each of a few types that do not fit takes only a little of the space.
      last:
        hasLast && width ** parts < 9 && lines * (line + 40) <= MAX_CHARACTERS ? "boolean" : "open",
    };
  },
  driver: (knot, observe) => {
    attempt(observe, () => {
      const declaration = declare(spellKnot(knot));
      observe("characters", declaration.length);
      const source = `declare function ${declaration.slice("tools.s.".length)};`;
      observe(
        "syntax errors",
        ts.transpileModule(source, { reportDiagnostics: true }).diagnostics?.length,
      );
      observe("last", /^ {2}last\?: (.*);$/mu.exec(declaration)?.[1]);
      observe(
        "names",
        [...declaration.matchAll(/^ {2}(\w+)\??:/gmu)].map(([, name = ""]) => name),
      );
      observe(
        "texts",
        declaration.split("string").length -
          1 -
          (knot.wrapped === "record" ? declaration.split("Record<string").length - 1 : 0),
      );
    });
  },
  check: (_, observations, { names, atMost, atLeast, texts, last }) => {
    const seen = byCheckpoint(observations);
    const error = differs("error", "size limit", seen.get("error"), undefined);
    if (error) return error;
    const characters = Number(seen.get("characters"));
    if (!(characters >= atLeast && characters <= atMost)) {
      const range = `${characters} is not in ${atLeast} to ${atMost}`;
      return violation("characters", range, "size limit");
    }
    return (
      differs("syntax errors", "size limit", seen.get("syntax errors"), 0) ??
      differs("names", "size limit", seen.get("names"), names) ??
      (last === "open" ? undefined : differs("last", "size limit", seen.get("last"), last)) ??
      (texts === "open" ? undefined : differs("texts", "size limit", seen.get("texts"), texts)) ??
      pass
    );
  },
  work: { ratio: 2 },
  calibrations: [
    {
      name: "a declaration one character over the limit",
      law: "size limit",
      history: { constructed: "a choice of itself" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "characters"
            ? { ...entry, value: MAX_CHARACTERS + 2 * DESCRIBED_LINE + CALL + 1 }
            : entry,
        ),
    },
  ],
});

// "depth". One type can also be inside another one without a reference.

interface Nested {
  readonly levels: number;
  /** A list type, or a value that the schema names. */
  readonly as: "type" | "const" | "enum";
}
const nestedAs = fc.constantFrom<Nested["as"]>("type", "const", "enum");

oracleProperty<Nested, boolean>({
  id: "declarations/depth",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every type inside other types, the declaration shows it when it is at most 20 levels deep, counted from the arguments, and it is `unknown` when it is deeper.",
    authority: 'docs/security.md, "Limits": the levels of a type in an answer of `search`.',
    limits: "Lists inside lists, and values that have lists and objects inside each other.",
  },
  histories: {
    arbitrary: fc.record({
      levels: fc.oneof(fc.nat({ max: 30 }), fc.nat({ max: 5000 })),
      as: nestedAs,
    }),
    runs: 60,
    fixedSeeds: [1],
    states: ["last level", "too deep", "very deep"],
    constructed: (["type", "const", "enum"] as const).flatMap((as) => [
      {
        name: `the last level (${as})`,
        enters: ["last level"],
        build: (): Nested => ({ levels: 18, as }),
      },
      {
        name: `one level too deep (${as})`,
        enters: ["too deep"],
        build: (): Nested => ({ levels: 19, as }),
      },
      {
        name: `4,000 levels (${as})`,
        enters: ["very deep"],
        build: (): Nested => ({ levels: 4000, as }),
      },
    ]),
  },
  reached: ({ levels }) => [
    ...(levels === 18 ? ["last level"] : []),
    ...(levels > 18 ? ["too deep"] : []),
    ...(levels > 2000 ? ["very deep"] : []),
  ],
  // The arguments are the first level, and the argument is the second.
  model: ({ levels }) => levels + 2 <= 20,
  driver: ({ levels, as }, observe) => {
    const list = Array.from({ length: levels }).reduce<JsonObject>(
      (items) => ({ type: "array", items }),
      { type: "string" },
    );
    const value = Array.from({ length: levels }).reduce<Json>(
      // Objects and lists have levels.
      (inner, _, at) => (at % 2 === 0 ? [inner] : { a: inner }),
      "string",
    );
    const type: JsonObject =
      as === "type" ? list : as === "const" ? { const: value } : { enum: [value] };
    attempt(observe, () => {
      observe("shown", declare({ type: "object", properties: { p: type } }).includes("string"));
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "depth", seen.get("error"), undefined) ??
      differs("shown", "depth", seen.get("shown"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a type that is shown although it is too deep",
      law: "depth",
      history: { constructed: "one level too deep (type)" },
      corrupt: () => [{ checkpoint: "shown", value: true }],
    },
  ],
});

// "last character". The limit of "size limit", to the character.

oracleProperty<
  { readonly characters: number },
  { readonly direct: boolean; readonly afterType: boolean }
>({
  id: "declarations/last-character",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every type, the declaration shows it when it has at most as many characters as are left. The arguments and the argument itself count as 10 characters each.",
    authority: 'docs/security.md, below the table of "Limits".',
    limits: "One argument with one value.",
  },
  histories: {
    arbitrary: fc.record({ characters: fc.integer({ min: 19_900, max: 20_100 }) }),
    runs: 30,
    fixedSeeds: [1],
    states: ["just fits", "just too long", "fits beside a type", "too long beside a type"],
    constructed: [
      {
        name: "the last character beside a type",
        enters: ["fits beside a type"],
        build: () => ({ characters: 19_970 }),
      },
      {
        name: "one extra character beside a type",
        enters: ["too long beside a type"],
        build: () => ({ characters: 19_971 }),
      },
      { name: "it just fits", enters: ["just fits"], build: () => ({ characters: 19_980 }) },
      { name: "one more", enters: ["just too long"], build: () => ({ characters: 19_981 }) },
    ],
  },
  reached: ({ characters }) => [
    ...(characters === 19_970 ? ["fits beside a type"] : []),
    ...(characters === 19_971 ? ["too long beside a type"] : []),
    ...(characters === 19_980 ? ["just fits"] : []),
    ...(characters === 19_981 ? ["just too long"] : []),
  ],
  // The same literal in allOf beside a string type has one more type to share the limit with.
  model: ({ characters }) => ({
    direct: 10 + 10 + characters <= MAX_CHARACTERS,
    afterType: 10 + 10 + 10 + characters <= MAX_CHARACTERS,
  }),
  driver: ({ characters }, observe) => {
    const value = "x".repeat(characters - 2);
    attempt(observe, () => {
      const declaration = declare({ type: "object", properties: { p: { const: value } } });
      observe("shown", declaration.includes(`p?: "${value}"`));
      const intersection = declare({
        type: "object",
        properties: { p: { type: "string", allOf: [{ const: value }] } },
      });
      observe("beside a type", intersection.includes(JSON.stringify(value)));
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "last character", seen.get("error"), undefined) ??
      differs("shown", "last character", seen.get("shown"), expected.direct) ??
      differs("beside a type", "last character", seen.get("beside a type"), expected.afterType) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a value that is left out although it fits",
      law: "last character",
      history: { constructed: "it just fits" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "shown" ? { ...entry, value: false } : entry)),
    },
    {
      name: "the declaration spends the same space on a type and a literal",
      law: "last character",
      history: { constructed: "one extra character beside a type" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "beside a type" ? { ...entry, value: true } : entry,
        ),
    },
  ],
});

// "call path". The server chooses the name and the description of its tools.

// A server slug can have 48 characters. The last characters decide whether the path needs quotes.
const longServer = `${"a".repeat(47)}9`;
const quotedServer = `${"b".repeat(46)}-z`;

oracleProperty({
  id: "declarations/call-path",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every tool name and description, the text before the arguments is a JavaScript expression that gives exactly that tool, like `tools.github.create_issue` where the name allows it, and it says whether a person approves every call.",
    authority: 'README.md, "Over MCP": `search` returns what `execute` can call.',
    limits: "Names without a character are not tools. The words of a description are not judged.",
  },
  histories: {
    arbitrary: fc.record({
      server: fc.constantFrom("github", "a-b", "s_1", longServer, quotedServer),
      name: fc.oneof(
        fc.string({ unit: "binary", minLength: 1, maxLength: 8 }),
        fc.string({ unit: "binary", minLength: 9, maxLength: 128, size: "max" }),
      ),
      description: fc.oneof(
        fc.string({ unit: "binary", maxLength: 12 }),
        fc.constantFrom("ends */ here", "/* starts", "*", "two\nlines", "*\u2028/", "\\"),
      ),
      needsApproval: fc.boolean(),
    }),
    runs: 100,
    fixedSeeds: [1],
    states: ["quoted name", "plain name", "long path", "closes a comment"],
    constructed: [
      {
        name: "a name with a dash",
        enters: ["quoted name"],
        build: (base) => ({ ...base, name: "slow-sum" }),
      },
      {
        name: "a name with letters only",
        enters: ["plain name"],
        build: (base) => ({ ...base, name: "add" }),
      },
      {
        name: "a long path with dots",
        enters: ["long path", "plain name"],
        build: (base) => ({ ...base, server: longServer, name: `${"a".repeat(127)}z` }),
      },
      {
        name: "a long path with quotes",
        enters: ["long path", "quoted name"],
        build: (base) => ({ ...base, server: quotedServer, name: `${"a".repeat(126)}"z` }),
      },
      {
        name: "a description that closes the comment",
        enters: ["closes a comment"],
        build: (base) => ({ ...base, description: "ends */ here" }),
      },
    ],
  },
  reached: ({ server, name, description }) =>
    [
      /^[a-z]+$/iu.test(name) ? "plain name" : "quoted name",
      ...(server.length === 48 && name.length >= 128 ? ["long path"] : []),
      ...(description.includes("*/") ? ["closes a comment"] : []),
    ].filter((state) => state !== "quoted name" || /[^\w$]/u.test(name)),
  model: ({ server, name, needsApproval }) => ({
    calls: [[server, name]],
    needsApproval,
    dotted: /^[a-z_$][\w$]*$/iu.test(name),
  }),
  driver: ({ server, name, description, needsApproval }, observe) => {
    let declaration = "";
    attempt(observe, () => {
      declaration = declareTool({ server, name, description, inputSchema: {}, needsApproval });
    });
    const path = declaration.slice(0, declaration.lastIndexOf("(args?: unknown)"));
    const calls: Array<ReadonlyArray<string>> = [];
    // Records which tool the expression reads.
    const tools = new Proxy(
      {},
      {
        get: (_, from) =>
          new Proxy({}, { get: (__, tool) => calls.push([String(from), String(tool)]) }),
      },
    );
    attempt(observe, () => {
      // oxlint-disable-next-line typescript/no-implied-eval -- The law is about what this text means as JavaScript.
      new Function("tools", `return (${path}\n);`)(tools);
    });
    observe("calls", calls);
    observe("dotted", path.endsWith(`.${name}`));
    observe("needs approval", declaration.includes("(A person approves every call.) */"));
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "call path", seen.get("error"), undefined) ??
      differs("calls", "call path", seen.get("calls"), expected.calls) ??
      differs("dotted", "call path", seen.get("dotted"), expected.dotted) ??
      differs("needs approval", "call path", seen.get("needs approval"), expected.needsApproval) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a path to another tool",
      law: "call path",
      history: { constructed: "a name with a dash" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "calls" ? { ...entry, value: [["github", "slow"]] } : entry,
        ),
    },
    {
      name: "a path missing the last character of the tool name",
      law: "call path",
      history: { constructed: "a long path with quotes" },
      corrupt: (trace, { server, name }) =>
        trace.map((entry) =>
          entry.checkpoint === "calls" ? { ...entry, value: [[server, name.slice(0, -1)]] } : entry,
        ),
    },
  ],
});

// "description". A program reads the text of the server as a comment.

const SAID = ["Creates", "an", "issue.", "a*b", "https://x.dev/a", "日本語"] as const;
const DESCRIPTION_LIMITS = { tool: 1200, argument: 300 } as const;
const said = fc.array(fc.constantFrom(...SAID), { maxLength: 400 });

oracleProperty({
  id: "declarations/description",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every description, the declaration has its words in one comment on one line, up to 1,200 characters for a tool and 300 for an argument. Without words there is no comment.",
    authority: 'docs/security.md, "Limits": the descriptions in an answer of `search`.',
    limits: "Words without `*/`. The property `declarations/call-path` has the ones with it.",
  },
  histories: {
    arbitrary: fc.record({
      words: said,
      between: fc.constantFrom(" ", "\n", " \t\r\n "),
      of: fc.constantFrom("tool" as const, "argument" as const),
    }),
    runs: 60,
    fixedSeeds: [1],
    states: ["no words", "several lines", "too long"],
    constructed: [
      {
        name: "a tool with an empty description",
        enters: ["no words"],
        build: (base) => ({ ...base, words: [], of: "tool" as const }),
      },
      {
        name: "an argument with an empty description",
        enters: ["no words"],
        build: (base) => ({ ...base, words: [], of: "argument" as const }),
      },
      {
        name: "two lines",
        enters: ["several lines"],
        build: (base) => ({
          ...base,
          words: ["an" as const, "issue." as const],
          between: "\n" as const,
        }),
      },
      ...(["tool", "argument"] as const).map((of) => ({
        name: `a long description of ${of === "tool" ? "a tool" : "an argument"}`,
        enters: ["too long"],
        build: (base: { between: " " | "\n" | " \t\r\n " }) => ({
          ...base,
          words: Array.from({ length: 300 }, () => "issue." as const),
          of,
        }),
      })),
    ],
  },
  reached: ({ words, between, of }) => [
    ...(words.length === 0 ? ["no words"] : []),
    ...(words.length > 1 && between !== " " ? ["several lines"] : []),
    ...(words.join(" ").length > DESCRIPTION_LIMITS[of] ? ["too long"] : []),
  ],
  model: ({ words, of }) =>
    words.length === 0 ? [] : [`/** ${words.join(" ").slice(0, DESCRIPTION_LIMITS[of])} */`],
  driver: ({ words, between, of }, observe) => {
    const description = `${between}${words.join(between)}${between}`;
    attempt(observe, () => {
      const declaration = declareTool({
        server: "s",
        name: "t",
        needsApproval: false,
        ...(of === "tool"
          ? { description, inputSchema: {} }
          : {
              inputSchema: { type: "object", properties: { p: { type: "string", description } } },
            }),
      });
      observe(
        "comments",
        declaration
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.startsWith("/*")),
      );
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "description", seen.get("error"), undefined) ??
      differs("comments", "description", seen.get("comments"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a comment without the second word",
      law: "description",
      history: { constructed: "two lines" },
      corrupt: () => [{ checkpoint: "comments", value: ["/** an */"] }],
    },
  ],
});

// "found by words". The words come from several scripts, because people write in them.

const WORDS = ["issue", "Create", "repo2", "задача", "Übersicht", "検索", "café", "हिन्दी"] as const;
const words = fc.array(fc.constantFrom(...WORDS), { maxLength: 3 });

oracleProperty({
  id: "declarations/found-by-words",
  owns: ["src/core/declarations.ts#matches"],
  law: {
    statement:
      "For every query, a tool scores 3 for each word of the query in its name and 1 for each in its description, whatever the case and the script, and nothing else.",
    authority:
      'The `search` tool: "Find the MCP tools that you may call", with the query "What you want to do".',
    limits: "Words with a letter or a digit. The order of tools with the same score is open.",
  },
  histories: {
    arbitrary: fc.record({
      query: words,
      between: fc.constantFrom(" ", ", ", "_", " - ", "\n", "🚀", "/"),
      name: words,
      description: words,
      loud: fc.boolean(),
    }),
    runs: 100,
    fixedSeeds: [1],
    states: ["another script", "several words", "repeated in both fields", "accented"],
    constructed: [
      {
        name: "one accented word twice, in both the name and description",
        enters: ["repeated in both fields", "accented"],
        build: (base) => ({
          ...base,
          query: ["café" as const, "café" as const],
          between: "🚀" as const,
          name: ["café" as const],
          description: ["café" as const],
          loud: true,
        }),
      },
      {
        name: "a query in another script",
        enters: ["another script"],
        build: (base) => ({
          ...base,
          query: ["задача" as const],
          description: ["задача" as const],
        }),
      },
      {
        name: "two words",
        enters: ["several words"],
        build: (base) => ({ ...base, query: ["issue" as const, "Create" as const] }),
      },
    ],
  },
  reached: ({ query, name, description }) => [
    ...(query.some((word) => /[^\w]/u.test(word) && [...name, ...description].includes(word))
      ? ["another script"]
      : []),
    ...(query.length > 1 ? ["several words"] : []),
    ...(query.some(
      (word, index) =>
        query.indexOf(word) < index && name.includes(word) && description.includes(word),
    )
      ? ["repeated in both fields"]
      : []),
    ...(query.some(
      (word) => word.normalize("NFD") !== word && [...name, ...description].includes(word),
    )
      ? ["accented"]
      : []),
  ],
  // The words are data here, so the model never has to split a text.
  model: ({ query, name, description }) =>
    query.reduce(
      (score, word) => score + (name.includes(word) ? 3 : 0) + (description.includes(word) ? 1 : 0),
      0,
    ),
  driver: ({ query, between, name, description, loud }, observe) => {
    const asked = loud ? query.join(between).toUpperCase() : query.join(between);
    attempt(observe, () => {
      const title = name.join("_");
      const details = description.join(" ");
      observe("score", matches(asked, title, details));
      observe("query in NFD", matches(asked.normalize("NFD"), title, details));
      observe("tool in NFD", matches(asked, title.normalize("NFD"), details.normalize("NFD")));
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "found by words", seen.get("error"), undefined) ??
      differs("score", "found by words", seen.get("score"), expected) ??
      differs("query in NFD", "found by words", seen.get("query in NFD"), expected) ??
      differs("tool in NFD", "found by words", seen.get("tool in NFD"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a word that nobody finds",
      law: "found by words",
      history: { constructed: "a query in another script" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "score" ? { ...entry, value: 0 } : entry)),
    },
    {
      name: "an accent counts only for composed characters",
      law: "found by words",
      history: { constructed: "one accented word twice, in both the name and description" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "query in NFD" ? { ...entry, value: 0 } : entry,
        ),
    },
  ],
});

// "wide". One type can have thousands of arguments itself.

interface Wide {
  readonly names: number;
  /** Where the names are. */
  readonly inside: "the arguments" | "an argument" | "allOf";
  readonly type: "string" | "boolean" | "list";
  readonly needed: boolean;
}

/** The lines of the names, where every type counts as 10 characters. */
const charactersOf = ({ names, needed }: Wide) =>
  Array.from({ length: names }, (_, at) =>
    needed && at === 0 ? "    p0: " : `    p${at}?: `,
  ).reduce((sum, start) => sum + start.length + 10, "  }".length);

/** The names that fit, when none is needed. */
const LAST_THAT_FITS = 956;

oracleProperty<
  Wide,
  {
    readonly atMost: number;
    readonly names: number | "open";
    readonly typed: number | "open";
    readonly optional: boolean;
  }
>({
  id: "declarations/wide",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every number of names in one type, the declaration has at most 20,000 characters, plus one line for each argument. The names of the arguments are always there. The ones inside an argument are there with their types when they fit, where each type counts as 10 characters. A call can leave out the arguments only when none is needed, also when they do not fit.",
    authority:
      'docs/security.md, "Limits": the types of a tool in an answer of `search`, and the text below the table.',
    limits: "At most 3,000 names. Arguments in `allOf` that do not fit are not named.",
  },
  histories: {
    arbitrary: fc.record({
      names: fc.oneof(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 500, max: 3000 })),
      inside: fc.constantFrom("the arguments" as const, "an argument" as const, "allOf" as const),
      type: fc.constantFrom("string" as const, "boolean" as const, "list" as const),
      needed: fc.boolean(),
    }),
    runs: 40,
    fixedSeeds: [1],
    states: [
      "too many inside an argument",
      "one too many inside an argument",
      "just fits",
      "too many in allOf",
      "many arguments",
      "fits",
    ],
    constructed: [
      {
        name: "1,500 names inside an argument",
        enters: ["too many inside an argument"],
        build: () => ({ names: 1500, inside: "an argument", type: "string", needed: false }),
      },
      {
        name: "as many names inside an argument as fit",
        enters: ["just fits"],
        build: () => ({
          names: LAST_THAT_FITS,
          inside: "an argument",
          type: "string",
          needed: false,
        }),
      },
      {
        name: "one more name inside an argument",
        enters: ["one too many inside an argument"],
        build: () => ({
          names: LAST_THAT_FITS + 1,
          inside: "an argument",
          type: "string",
          needed: false,
        }),
      },
      {
        name: "2,200 arguments in allOf",
        enters: ["too many in allOf"],
        build: () => ({ names: 2200, inside: "allOf", type: "string", needed: true }),
      },
      {
        name: "2,000 arguments",
        enters: ["many arguments"],
        build: () => ({ names: 2000, inside: "the arguments", type: "list", needed: true }),
      },
      {
        name: "20 names inside an argument",
        enters: ["fits"],
        build: () => ({ names: 20, inside: "an argument", type: "boolean", needed: true }),
      },
    ],
  },
  reached: ({ names, inside, needed }) => {
    if (names <= 100) return ["fits"];
    if (inside === "the arguments") return ["many arguments"];
    if (inside === "allOf") return names >= 2100 ? ["too many in allOf"] : [];
    if (needed) return [];
    if (names === LAST_THAT_FITS) return ["just fits"];
    if (names === LAST_THAT_FITS + 1) return ["one too many inside an argument"];
    return names >= 1400 ? ["too many inside an argument"] : [];
  },
  model: (wide) => {
    const { names, inside, type, needed } = wide;
    const allNamed = inside === "the arguments" || names <= 100;
    // The arguments and the argument count as types too.
    const fits = 10 + 10 + charactersOf(wide) <= MAX_CHARACTERS;
    return {
      atMost: MAX_CHARACTERS + (inside === "the arguments" ? names : 1) * 2 * LINE + CALL,
      names: inside === "an argument" ? (fits ? names : 0) : allNamed ? names : "open",
      typed: inside === "an argument" && type !== "list" ? (fits ? names : 0) : "open",
      optional: !needed,
    };
  },
  driver: ({ names, inside, type, needed }, observe) => {
    const of: JsonObject =
      type === "list" ? { type: "array", items: { type: "string" } } : { type };
    const wide: JsonObject = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: names }, (_, at) => [`p${at}`, of])),
      ...(needed ? { required: ["p0"] } : {}),
    };
    const schema: JsonObject =
      inside === "the arguments"
        ? wide
        : inside === "allOf"
          ? { type: "object", allOf: [wide] }
          : { type: "object", properties: { all: wide }, ...(needed ? { required: ["all"] } : {}) };
    attempt(observe, () => {
      const declaration = declare(schema);
      observe("characters", declaration.length);
      observe("names", [...declaration.matchAll(/^ +p\d+\??: /gmu)].length);
      observe("typed", [...declaration.matchAll(/^ +p\d+\??: (?!unknown)/gmu)].length);
      observe("optional", declaration.includes("(args?: "));
    });
  },
  check: (_, observations, { atMost, names, typed, optional }) => {
    const seen = byCheckpoint(observations);
    const error = differs("error", "wide", seen.get("error"), undefined);
    if (error) return error;
    const characters = Number(seen.get("characters"));
    if (!(characters <= atMost)) {
      return violation("characters", `${characters} is more than ${atMost}`, "wide");
    }
    return (
      (names === "open" ? undefined : differs("names", "wide", seen.get("names"), names)) ??
      (typed === "open" ? undefined : differs("typed", "wide", seen.get("typed"), typed)) ??
      differs("optional", "wide", seen.get("optional"), optional) ??
      pass
    );
  },
  calibrations: [
    {
      name: "needed arguments that a call can leave out",
      law: "wide",
      history: { constructed: "2,200 arguments in allOf" },
      corrupt: (trace) =>
        trace.map((entry) => (entry.checkpoint === "optional" ? { ...entry, value: true } : entry)),
    },
  ],
});

// "left out". Every part of a schema can need an argument, however it is written.

type Rule =
  | "an optional argument"
  | "a needed argument"
  | "a text"
  | "an object or text"
  | "a list or null"
  | "true schema"
  | "one of two objects"
  | "a constant object"
  | "an empty object"
  | "an object or an empty one"
  | "at least one argument"
  | "at least no argument"
  | "items for a list"
  | "a definition that is missing"
  | "anything"
  | "nothing at all"
  | "the whole schema"
  /** The same rule, so many levels further down. */
  | { readonly deep: Rule; readonly by: number }
  /** A definition that asks for itself again, next to the rule. */
  | { readonly loop: Rule; readonly itself: "first" | "last" }
  | { readonly all: ReadonlyArray<Rule> }
  | { readonly any: ReadonlyArray<Rule>; readonly as: "anyOf" | "oneOf" };

interface Rules {
  readonly rule: Rule;
  /** The parts are in `$defs`, and equal parts are there once. */
  readonly shared: boolean;
  /** So many times, the rule is in another `allOf`. */
  readonly levels: number;
  /** How often each of these levels names the next one. */
  readonly times: number;
}

const simpleRule = fc.constantFrom<Rule>(
  "an optional argument",
  "a needed argument",
  "a text",
  "an object or text",
  "a list or null",
  "true schema",
  "one of two objects",
  "a constant object",
  "an empty object",
  "an object or an empty one",
  "at least one argument",
  "at least no argument",
  "items for a list",
  "a definition that is missing",
  "anything",
  "nothing at all",
  "the whole schema",
);
const { rule: ruleArbitrary } = fc.letrec<{ rule: Rule; parts: ReadonlyArray<Rule> }>((tie) => ({
  parts: fc.array(tie("rule"), { minLength: 1, maxLength: 3 }),
  rule: fc.oneof(
    { maxDepth: 3 },
    {
      weight: 3,
      arbitrary: simpleRule,
    },
    { weight: 1, arbitrary: fc.record({ all: tie("parts") }) },
    {
      weight: 1,
      arbitrary: fc.record({ deep: tie("rule"), by: fc.integer({ min: 1, max: 25 }) }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        loop: tie("rule"),
        itself: fc.constantFrom("first" as const, "last" as const),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        any: tie("parts"),
        as: fc.constantFrom("anyOf" as const, "oneOf" as const),
      }),
    },
  ),
}));

const ONE_NAME: JsonObject = { type: "object", properties: { id: { type: "string" } } };

/** The empty name is a name too. */
const nameAt = (index: number) => (index === 0 ? "" : `${index}`);

const spellRules = ({ rule, shared, levels, times }: Rules): JsonObject => {
  const definitions = new Map<string, JsonObject>();
  const put = (schema: JsonObject): JsonObject => {
    if (!shared) return schema;
    const key = JSON.stringify(schema);
    definitions.set(key, schema);
    return { $ref: `#/$defs/${nameAt([...definitions.keys()].indexOf(key))}` };
  };
  const loops: Array<JsonObject> = [];
  const spell = (part: Rule): JsonObject | boolean => {
    if (typeof part !== "string") {
      if ("loop" in part) {
        const inner = spell(part.loop);
        const reference = { $ref: `#/$defs/loop${loops.length}` };
        loops.push({ allOf: part.itself === "first" ? [reference, inner] : [inner, reference] });
        return reference;
      }
      if ("deep" in part) {
        return Array.from({ length: part.by }).reduce<JsonObject | boolean>(
          (inner) => ({ allOf: [inner] }),
          spell(part.deep),
        );
      }
      return put(
        "all" in part ? { allOf: part.all.map(spell) } : { [part.as]: part.any.map(spell) },
      );
    }
    switch (part) {
      case "an optional argument":
        return put(ONE_NAME);
      case "a needed argument":
        return put({ ...ONE_NAME, required: ["id"] });
      case "true schema":
        return true;
      case "an object or text":
        return put({ type: ["string", "object"] });
      case "a list or null":
        return put({ type: ["null", "array"] });
      case "a text":
        return put({ type: "string" });
      case "one of two objects":
        return put({ enum: [{ id: "a" }, { id: "b" }] });
      case "a constant object":
        return put({ const: { id: "a" } });
      case "an empty object":
        return put({ const: {} });
      case "an object or an empty one":
        return put({ enum: [{ id: "a" }, {}] });
      case "at least one argument":
        return put({ minProperties: 1 });
      case "at least no argument":
        return put({ minProperties: 0 });
      // It says nothing about an object.
      case "items for a list":
        return put({ items: { type: "number" } });
      case "a definition that is missing":
        return put({ $ref: "#/$defs/missing" });
      case "nothing at all":
        return false;
      case "anything":
        return put({});
      case "the whole schema":
        return { $ref: "#" };
    }
  };
  const root = Array.from({ length: levels }).reduce<JsonObject>(
    (inner) => ({ allOf: Array.from({ length: times }, () => put(inner)) }),
    { allOf: [spell(rule)] },
  );
  const all = [...definitions.values()];
  return {
    ...root,
    $defs: Object.fromEntries([
      ...all.map((schema, index) => [nameAt(index), schema]),
      ...loops.map((schema, index) => [`loop${index}`, schema]),
    ]),
  };
};

/** Whether `{}` fits. A schema that asks for itself again does not ask for more. */
const allowsNothing = (rule: Rule): boolean => {
  if (typeof rule === "string") {
    return [
      "an optional argument",
      "an object or text",
      "true schema",
      "an empty object",
      "an object or an empty one",
      "at least no argument",
      "items for a list",
      "a definition that is missing",
      "anything",
      "the whole schema",
    ].includes(rule);
  }
  if ("deep" in rule) return allowsNothing(rule.deep);
  if ("loop" in rule) return allowsNothing(rule.loop);
  if ("all" in rule) return rule.all.every(allowsNothing);
  const fitting = rule.any.filter(allowsNothing).length;
  return rule.as === "oneOf" ? fitting === 1 : fitting > 0;
};

const single = (rule: Rule): Rules => ({ rule, shared: false, levels: 0, times: 1 });

oracleProperty<Rules, boolean>({
  id: "declarations/left-out",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every schema, a call can leave out the arguments exactly when `{}` fits, also when parts of the schema repeat, contain the schema itself, or are thousands of levels deep.",
    authority: 'README.md, "Over MCP": `search` "returns their TypeScript types".',
    limits:
      "A part that contains itself does so directly, and two parts that contain each other are not generated. `not`, `if`, `dependentRequired` and references to other documents are not generated.",
  },
  histories: {
    arbitrary: fc.oneof(
      fc.record({
        rule: ruleArbitrary,
        shared: fc.boolean(),
        levels: fc.constant(0),
        times: fc.constant(1),
      }),
      fc.record({
        rule: ruleArbitrary,
        shared: fc.constant(true),
        levels: fc.nat({ max: 4 }),
        times: fc.integer({ min: 1, max: 12 }),
      }),
      fc.record({
        rule: simpleRule,
        shared: fc.constant(false),
        levels: fc.oneof(fc.nat({ max: 25 }), fc.nat({ max: 5000 })),
        times: fc.constant(1),
      }),
    ),
    runs: 100,
    fixedSeeds: [1],
    states: ["needed", "not needed", "repeats", "contains itself", "loop", "deep", "on two levels"],
    constructed: [
      {
        name: "two alternatives allow an object",
        enters: ["needed"],
        build: () =>
          single({ any: ["true schema", "an object or text", "a list or null"], as: "oneOf" }),
      },
      {
        name: "only the object in a union allows an empty object",
        enters: ["not needed"],
        build: () =>
          single({ any: ["nothing at all", "an object or text", "a list or null"], as: "oneOf" }),
      },
      {
        name: "all of two parts, and one needs an argument",
        enters: ["needed"],
        build: () => single({ all: ["an optional argument", "a needed argument"] }),
      },
      {
        name: "one of two parts, and one needs an argument",
        enters: ["not needed"],
        build: () => single({ any: ["a needed argument", "an optional argument"], as: "anyOf" }),
      },
      {
        name: "exactly one of two parts that need nothing",
        enters: ["needed"],
        build: () => single({ any: ["an optional argument", "anything"], as: "oneOf" }),
      },
      {
        name: "exactly one of two parts, and one needs an argument",
        enters: ["not needed"],
        build: () => single({ any: ["an optional argument", "a needed argument"], as: "oneOf" }),
      },
      {
        name: "one of two objects",
        enters: ["needed"],
        build: () => single("one of two objects"),
      },
      { name: "a constant object", enters: ["needed"], build: () => single("a constant object") },
      { name: "a text", enters: ["needed"], build: () => single("a text") },
      {
        name: "one of two equal parts that need an argument",
        enters: ["repeats", "needed"],
        build: () => ({
          ...single({ any: ["a needed argument", "a needed argument"], as: "oneOf" }),
          shared: true,
        }),
      },
      {
        name: "each of four levels names the next one twelve times",
        enters: ["repeats"],
        build: () => ({ rule: "an optional argument", shared: true, levels: 4, times: 12 }),
      },
      {
        name: "the whole schema twice",
        enters: ["contains itself", "not needed"],
        build: () => single({ all: ["the whole schema", "the whole schema"] }),
      },
      ...(["a needed argument", "nothing at all", "at least one argument"] as const).map(
        (needed) => ({
          name: `one of two parts is ${needed}`,
          enters: ["needed"],
          build: () => single({ all: ["an optional argument", needed] }),
        }),
      ),
      ...(
        [
          "an empty object",
          "an object or an empty one",
          "at least no argument",
          "items for a list",
          "a definition that is missing",
        ] as const
      ).map((allowed) => ({
        name: `the value is ${allowed}`,
        enters: ["not needed"],
        build: () => single(allowed),
      })),
      ...([true, false] as const).map((first) => {
        const needed: Rule = { all: ["a needed argument"] };
        const deep: Rule = { deep: needed, by: 15 };
        return {
          name: `an argument is needed on two levels, ${first ? "the deep one first" : "the deep one last"}`,
          enters: ["on two levels", "needed"],
          build: (): Rules => ({
            ...single({
              all: first ? [deep, needed] : [needed, deep],
            }),
            shared: true,
          }),
        };
      }),
      {
        name: "a choice of a needed argument, and of the same one some levels down",
        enters: ["on two levels", "needed"],
        build: (): Rules => {
          const needed: Rule = { all: ["a needed argument"] };
          return {
            ...single({ any: [needed, { deep: needed, by: 3 }], as: "anyOf" }),
            shared: true,
          };
        },
      },
      ...(["first", "last"] as const).map((itself) => ({
        name: `a definition asks for itself ${itself}, and for an argument`,
        enters: ["loop", "needed"],
        build: (): Rules => single({ loop: "a needed argument", itself }),
      })),
      {
        name: "exactly one of two parts, and the one that needs an argument contains itself",
        enters: ["loop", "not needed"],
        build: () =>
          single({
            any: [{ loop: "a needed argument", itself: "first" }, "an optional argument"],
            as: "oneOf",
          }),
      },
      {
        name: "a part that contains the whole schema needs an argument",
        enters: ["contains itself", "needed"],
        build: () =>
          single({
            any: [{ all: ["the whole schema", "a needed argument"] }, "a text"],
            as: "anyOf",
          }),
      },
      ...(["first", "last"] as const).map((place) => ({
        name: `exactly one of the whole schema and an optional argument, ${place} of two parts, next to a loop that needs a text`,
        enters: ["contains itself", "loop", "needed"],
        build: (): Rules => {
          const twoFit: Rule = { any: ["the whole schema", "an optional argument"], as: "oneOf" };
          const loop: Rule = { loop: { all: ["a text", "an optional argument"] }, itself: "first" };
          return {
            ...single({ any: place === "first" ? [twoFit, loop] : [loop, twoFit], as: "anyOf" }),
            shared: true,
          };
        },
      })),
      {
        name: "an argument is needed 5,000 levels down",
        enters: ["deep", "needed"],
        build: () => ({ ...single("a needed argument"), levels: 5000 }),
      },
    ],
  },
  reached: ({ rule, shared, levels, times }) => [
    allowsNothing(rule) ? "not needed" : "needed",
    ...(levels > 20 ? ["deep"] : []),
    ...(shared && JSON.stringify(rule).includes(`"deep":{"all":["a needed`)
      ? ["on two levels"]
      : []),
    ...(shared && (levels > 0 ? times > 1 : JSON.stringify(rule).split("a needed").length > 2)
      ? ["repeats"]
      : []),
    ...(JSON.stringify(rule).includes("the whole schema") ? ["contains itself"] : []),
    ...(JSON.stringify(rule).includes('"loop":') ? ["loop"] : []),
  ],
  model: ({ rule }) => allowsNothing(rule),
  driver: (rules, observe) => {
    const schema = spellRules(rules);
    attempt(observe, () => {
      observe("optional", declare(schema).includes("(args?: "));
    });
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "left out", seen.get("error"), undefined) ??
      differs("optional", "left out", seen.get("optional"), expected) ??
      pass
    );
  },
  work: { ratio: 2 },
  calibrations: [
    {
      name: "needed arguments that a call can leave out",
      law: "left out",
      history: { constructed: "a text" },
      corrupt: () => [{ checkpoint: "optional", value: true }],
    },
  ],
});

// "repeated". Some types are longer than others, and one schema can have thousands of each.

const PIECES = {
  "an open object": { type: "object", additionalProperties: true },
  "an object with patterns": { type: "object", patternProperties: { "^x": {} } },
  "any object": { type: "object" },
  "every type": { type: ["string", "number", "boolean", "null", "array", "object"] },
  "one of two types": { type: ["boolean", "null"] },
  "a choice": { anyOf: [{ type: "boolean" }, { type: "null" }] },
  "a type or nothing": { anyOf: [{ type: "boolean" }, false] },
  "a list": { type: "array" },
  "a list of open objects": {
    type: "array",
    items: { type: "object", additionalProperties: true },
  },
  "a record": { type: "object", additionalProperties: { type: "boolean" } },
  "a record of anything": { type: "object", additionalProperties: {} },
  "an object with one name": { type: "object", properties: { a: { type: "null" } } },
} as const satisfies Record<string, JsonObject>;
/** The type of each piece, as TypeScript. */
const PIECE_TYPES: Readonly<Record<Piece, string>> = {
  "an open object": "{ [name: string]: unknown }",
  "an object with patterns": "{ [name: string]: unknown }",
  "any object": "Record<string, unknown>",
  "every type": "string | number | boolean | null | Array<unknown> | Record<string, unknown>",
  "one of two types": "boolean | null",
  "a choice": "boolean | null",
  "a type or nothing": "boolean | unknown",
  "a list": "Array<unknown>",
  "a list of open objects": "Array<{ [name: string]: unknown }>",
  "a record": "Record<string, boolean>",
  "a record of anything": "{ [name: string]: unknown }",
  "an object with one name": "{ a?: null; }",
};
type Piece = keyof typeof PIECES;
const PIECE_NAMES = Object.keys(PIECES).filter((name): name is Piece => name in PIECES);

interface Repeated {
  readonly piece: Piece;
  readonly times: number;
  readonly place:
    | "allOf"
    | "arguments"
    | "names in an argument"
    | "choices in an argument"
    | "fields of the result";
}

const spellRepeated = ({ piece, times, place }: Repeated): JsonObject => {
  const named = Array.from({ length: times }, (_, at): readonly [string, JsonObject] => [
    `p${at}`,
    PIECES[piece],
  ]);
  const members: JsonObject = { type: "object", properties: Object.fromEntries(named) };
  const argument = (schema: JsonObject): JsonObject => ({
    type: "object",
    properties: { p: schema },
  });
  switch (place) {
    case "allOf":
      return { allOf: named.map(([, schema]) => schema) };
    case "arguments":
    case "fields of the result":
      return members;
    case "names in an argument":
      return argument(members);
    case "choices in an argument":
      // Equal choices are there once.
      return argument({
        anyOf: named.map(([name, schema]) => ({ type: "object", properties: { [name]: schema } })),
      });
  }
};

oracleProperty<
  Repeated,
  { readonly atMost: number; readonly shown: number | "open"; readonly type: string }
>({
  id: "declarations/repeated",
  owns: ["src/core/declarations.ts"],
  law: {
    statement:
      "For every type, however long it is, and every number of times that a schema has it, the declaration has at most 20,000 characters, plus one line for each argument. It has the type each time when everything fits.",
    authority: 'docs/security.md, "Limits": the types of a tool in an answer of `search`.',
    limits: "At most 3,000 times. Equal parts of `allOf` are only counted for the limit.",
  },
  histories: {
    arbitrary: fc.record({
      piece: fc.constantFrom(...PIECE_NAMES),
      times: fc.oneof(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 500, max: 3000 })),
      place: fc.constantFrom(
        "allOf" as const,
        "arguments" as const,
        "names in an argument" as const,
        "choices in an argument" as const,
        "fields of the result" as const,
      ),
    }),
    runs: 100,
    fixedSeeds: [1],
    states: ["fits", ...PIECE_NAMES],
    constructed: PIECE_NAMES.flatMap((piece) => [
      {
        name: `2,000 times ${piece} in allOf`,
        enters: [piece],
        build: (): Repeated => ({ piece, times: 2000, place: "allOf" }),
      },
      {
        name: `600 times ${piece} in an argument`,
        enters: [piece],
        build: (): Repeated => ({ piece, times: 600, place: "names in an argument" }),
      },
      {
        name: `2,000 times ${piece} in the result`,
        enters: [piece],
        build: (): Repeated => ({ piece, times: 2000, place: "fields of the result" }),
      },
      {
        name: `40 times ${piece}`,
        enters: ["fits"],
        build: (): Repeated => ({ piece, times: 40, place: "arguments" }),
      },
    ]),
  },
  reached: ({ piece, times }) => [times > 60 ? piece : "fits"],
  model: ({ piece, times, place }) => ({
    atMost: MAX_CHARACTERS + (place === "arguments" ? times : 1) * LINE + CALL,
    shown: times <= 60 && place !== "allOf" ? times : "open",
    type: PIECE_TYPES[piece],
  }),
  driver: (plan, observe) => {
    attempt(observe, () => {
      const schema = spellRepeated(plan);
      const declaration =
        plan.place === "fields of the result"
          ? declareTool({
              server: "s",
              name: "t",
              inputSchema: {},
              outputSchema: schema,
              needsApproval: false,
            })
          : declare(schema);
      observe("characters", declaration.length);
      observe(
        "types",
        // Each type starts after its name, and an object has its names on more lines.
        declaration
          .replaceAll(/\s+/gu, " ")
          .split(/p\d+\?: /u)
          .slice(1),
      );
    });
  },
  check: (_, observations, { atMost, shown, type }) => {
    const seen = byCheckpoint(observations);
    const error = differs("error", "repeated", seen.get("error"), undefined);
    if (error) return error;
    const characters = Number(seen.get("characters"));
    if (!(characters <= atMost)) {
      return violation("characters", `${characters} is more than ${atMost}`, "repeated");
    }
    if (shown === "open") return pass;
    const types = seen.get("types");
    const right = Array.isArray(types)
      ? types.filter((shownType) => String(shownType).startsWith(`${type};`)).length
      : 0;
    return differs("types", "repeated", right, shown) ?? pass;
  },
  calibrations: [
    {
      name: "a declaration that is too long",
      law: "repeated",
      history: { constructed: "2,000 times any object in allOf" },
      corrupt: () => [{ checkpoint: "characters", value: 30_033 }],
    },
  ],
});
