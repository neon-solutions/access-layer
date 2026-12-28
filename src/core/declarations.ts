import { Predicate } from "effect";

/** Types are printed for schemas that a server wrote, and a schema can contain itself. */
const MAX_CHARACTERS = 20_000;
const MAX_DEPTH = 20;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export const propertyName = (name: string) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

export const memberAccess = (object: string, name: string) =>
  IDENTIFIER.test(name) ? `${object}.${name}` : `${object}[${JSON.stringify(name)}]`;

/** A comment on one line. The server writes the texts, so they must not end the comment. */
const commentOf = (texts: ReadonlyArray<string>) => {
  const line = texts.filter(Boolean).join(" ");
  return line === "" ? "" : `/** ${line} */\n`;
};
const shorten = (text: unknown, characters: number) =>
  Predicate.isString(text)
    ? text.replaceAll(/\s+/gu, " ").replaceAll("*/", "* /").trim().slice(0, characters)
    : "";

const isObject = Predicate.isReadonlyObject;

interface Printed {
  /** The alternatives, which ` | ` joins. */
  readonly types: ReadonlyArray<string>;
  /** Whether `{}` fits. A program can then leave the arguments out. */
  readonly empty: boolean;
}

interface Place {
  readonly root: unknown;
  /** The characters that are left for all types of the tool. */
  readonly budget: { left: number };
  readonly depth: number;
  readonly indent: string;
  /** The references that led here. One that comes up again would never end. */
  readonly inside: ReadonlyArray<unknown>;
}

const UNKNOWN: Printed = { types: ["unknown"], empty: true };
/** Says nothing next to another type, because each of them is an object. */
const ANY_OBJECT: Printed = { types: ["Record<string, unknown>"], empty: true };
/** The schema says that it allows more than the names it lists. */
const OPEN_OBJECT: Printed = { types: ["{ [name: string]: unknown }"], empty: true };

/** Each schema costs at least a short type and the ` | ` before it. */
const SHORT_TYPE = 10;
/** What does not fit costs something too, or a schema could offer it again and again. */
const REFUSED = 200;

const fits = ({ budget }: Place, characters: number) => {
  const enough = characters <= budget.left;
  budget.left -= enough ? characters : REFUSED;
  return enough;
};

const textOf = ({ types }: Printed) => types.join(" | ");

const unionOf = (parts: ReadonlyArray<Printed>): Printed => {
  const types = [...new Set(parts.flatMap((part) => part.types))];
  return types.length === 0 ? UNKNOWN : { types, empty: parts.some(({ empty }) => empty) };
};

const intersectionOf = (parts: ReadonlyArray<Printed>): Printed => {
  const known = parts.filter((type) => textOf(type) !== textOf(UNKNOWN));
  const precise = known.filter((type) => textOf(type) !== textOf(ANY_OBJECT));
  const [first = known[0] ?? UNKNOWN, ...others] = precise;
  if (others.length === 0) return first;
  const texts = precise.map((type) => (type.types.length > 1 ? `(${textOf(type)})` : textOf(type)));
  return { types: [texts.join(" & ")], empty: precise.every(({ empty }) => empty) };
};

/** Puts a type inside another one, like `Array<` and `>`. */
const wrap = (start: "Array<" | "Record<string, ", schema: unknown, place: Place): Printed =>
  fits(place, start.length)
    ? { types: [`${start}${textOf(print(schema, place))}>`], empty: start !== "Array<" }
    : UNKNOWN;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    // A server that did not encode its names writes `%` as it is.
    return part;
  }
};

/** Follows a reference like `#/$defs/issue`. References to other documents lead nowhere. */
const targetOf = (reference: string, root: unknown) =>
  reference.startsWith("#")
    ? reference
        .slice(1)
        .split("/")
        .filter(Boolean)
        .map((part) => decoded(part).replaceAll("~1", "/").replaceAll("~0", "~"))
        .reduce<unknown>(
          (value, key) =>
            typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined,
          root,
        )
    : undefined;

const printReference = (reference: string, place: Place) => {
  const target = targetOf(reference, place.root);
  return place.inside.includes(target)
    ? UNKNOWN
    : print(target, { ...place, inside: [...place.inside, target] });
};

const printLiterals = (values: ReadonlyArray<unknown>, place: Place) => {
  const literals = { types: values.map((value) => JSON.stringify(value)), empty: false };
  return fits(place, textOf(literals).length) ? unionOf([literals]) : UNKNOWN;
};

const descriptionOf = (property: unknown, indent: string) => {
  const comment = isObject(property) ? commentOf([shorten(property["description"], 300)]) : "";
  return comment === "" ? "" : `${indent}${comment}`;
};

const lengthOf = (texts: ReadonlyArray<string>) =>
  texts.reduce((sum, text) => sum + text.length, 0);

const printObject = (schema: Readonly<Record<string, unknown>>, place: Place): Printed => {
  const properties = isObject(schema["properties"]) ? schema["properties"] : {};
  const required = new Set(
    Array.isArray(schema["required"]) ? schema["required"].filter(Predicate.isString) : [],
  );
  const others = schema["additionalProperties"];
  const open = others === true || isObject(others) || isObject(schema["patternProperties"]);
  const names = [...new Set([...Object.keys(properties), ...required])];
  if (names.length === 0) {
    const values = isObject(others) ? wrap("Record<string, ", others, place) : ANY_OBJECT;
    return open && textOf(values) === textOf(ANY_OBJECT) ? OPEN_OBJECT : values;
  }
  const indent = `${place.indent}  `;
  const comments = names.map((name) => descriptionOf(properties[name], indent));
  const starts = names.map(
    (name) => `${indent}${propertyName(name)}${required.has(name) ? "" : "?"}: `,
  );
  const end = `${open ? `${indent}[name: string]: unknown;\n` : ""}${place.indent}}`;
  const bare = lengthOf([...starts, end]);
  // The arguments of a tool are always listed. Everything inside them has to fit.
  const described = place.depth === 1 || fits(place, bare + lengthOf(comments));
  if (!described && !fits(place, bare)) return UNKNOWN;
  const lines = names.map((name, index) => {
    const type = textOf(print(properties[name], { ...place, indent }));
    return `${described ? (comments[index] ?? "") : ""}${starts[index] ?? ""}${type};\n`;
  });
  return { types: [`{\n${lines.join("")}${end}`], empty: required.size === 0 };
};

const printType = (
  type: unknown,
  schema: Readonly<Record<string, unknown>>,
  place: Place,
): Printed => {
  switch (type) {
    case "string":
    case "boolean":
    case "null":
      return { types: [type], empty: false };
    case "number":
    case "integer":
      return { types: ["number"], empty: false };
    case "array":
      return wrap("Array<", "prefixItems" in schema ? undefined : schema["items"], place);
    case "object":
      return printObject(schema, place);
    default:
      return UNKNOWN;
  }
};

const OBJECT_KEYWORDS = ["properties", "required", "additionalProperties", "patternProperties"];

/** The `type` of a schema, or the one that its other keywords are about. */
const typesOf = (schema: Readonly<Record<string, unknown>>): ReadonlyArray<unknown> => {
  const { type } = schema;
  if (type !== undefined) return Array.isArray(type) ? [...new Set(type)] : [type];
  if (OBJECT_KEYWORDS.some((key) => key in schema)) {
    return ["object"];
  }
  return "items" in schema || "prefixItems" in schema ? ["array"] : [];
};

const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** Everything that a schema says has to hold at the same time, so its parts are joined with `&`. */
const print = (schema: unknown, outer: Place): Printed => {
  const place = { ...outer, depth: outer.depth + 1 };
  if (!isObject(schema) || place.depth > MAX_DEPTH || !fits(place, SHORT_TYPE)) {
    return UNKNOWN;
  }
  if (Array.isArray(schema["enum"])) return printLiterals(schema["enum"], place);
  if ("const" in schema) return printLiterals([schema["const"]], place);
  const reference = schema["$ref"];
  return intersectionOf([
    unionOf(typesOf(schema).map((type) => printType(type, schema, place))),
    ...(typeof reference === "string" ? [printReference(reference, place)] : []),
    ...listOf(schema["allOf"]).map((part) => print(part, place)),
    ...[schema["anyOf"], schema["oneOf"]].map((variants) =>
      unionOf(listOf(variants).map((variant) => print(variant, place))),
    ),
  ]);
};

/** TypeScript types for JSON Schemas. What they can't express becomes `unknown`. */
const typePrinter = () => {
  const budget = { left: MAX_CHARACTERS };
  return (schema: unknown) =>
    print(schema, { root: schema, budget, depth: 0, indent: "", inside: [schema] });
};

export interface DeclaredTool {
  readonly server: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
  readonly needsApproval: boolean;
}

/** How a program calls the tool, as TypeScript. */
export const declareTool = (tool: DeclaredTool) => {
  const comment = commentOf([
    shorten(tool.description, 1200),
    tool.needsApproval ? "(A person approves every call.)" : "",
  ]);
  const typeOf = typePrinter();
  const input = typeOf(tool.inputSchema);
  const output = textOf(tool.outputSchema === undefined ? UNKNOWN : typeOf(tool.outputSchema));
  const call = memberAccess(memberAccess("tools", tool.server), tool.name);
  return `${comment}${call}(args${input.empty ? "?" : ""}: ${textOf(input)}): Promise<${output}>`;
};

const comparable = (text: string) => text.normalize("NFC").toLowerCase();

/** Ranks by how many words of the query are in the name, then in the description. */
export const matches = (query: string, name: string, description: string) => {
  const words = comparable(query)
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
  const inName = comparable(name);
  const inDescription = comparable(description);
  return words.reduce(
    (score, word) =>
      score + (inName.includes(word) ? 3 : 0) + (inDescription.includes(word) ? 1 : 0),
    0,
  );
};
