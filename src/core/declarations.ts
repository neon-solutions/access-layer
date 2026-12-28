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

/** The alternatives of a type, which ` | ` joins. */
type Printed = ReadonlyArray<string>;

interface Place {
  readonly root: unknown;
  /** The characters that are left for all types of the tool. */
  readonly budget: { left: number };
  readonly depth: number;
  readonly indent: string;
  /** The schema around this one paid for a short type, and does not need it itself. */
  readonly paid?: boolean;
  /** The references that led here. One that comes up again would never end. */
  readonly inside: ReadonlyArray<unknown>;
}

const UNKNOWN: Printed = ["unknown"];
/** Says nothing next to another type, because each of them is an object. */
const ANY_OBJECT: Printed = ["Record<string, unknown>"];
/** The schema says that it allows more than the names it lists. */
const OPEN_OBJECT: Printed = ["{ [name: string]: unknown }"];

/** Each schema costs at least a short type and the ` | ` before it. */
const SHORT_TYPE = 10;
/** What does not fit costs something too, or a schema could offer it again and again. */
const REFUSED = 200;

const fits = ({ budget }: Place, characters: number) => {
  const enough = characters <= budget.left;
  budget.left -= enough ? characters : REFUSED;
  return enough;
};

const textOf = (type: Printed) => type.join(" | ");

const unionOf = (parts: ReadonlyArray<Printed>): Printed => {
  const types = [...new Set(parts.flat())];
  return types.length === 0 ? UNKNOWN : types;
};

const intersectionOf = (parts: ReadonlyArray<Printed>): Printed => {
  const known = parts.filter((type) => textOf(type) !== textOf(UNKNOWN));
  const precise = known.filter((type) => textOf(type) !== textOf(ANY_OBJECT));
  const [first = known[0] ?? UNKNOWN, ...others] = precise;
  if (others.length === 0) return first;
  const texts = precise.map((type) => (type.length > 1 ? `(${textOf(type)})` : textOf(type)));
  return [texts.join(" & ")];
};

/** Puts a type inside another one, like `Array<` and `>`. */
const wrap = (start: "Array<" | "Record<string, ", schema: unknown, place: Place): Printed =>
  fits(place, start.length) ? [`${start}${textOf(print(schema, place))}>`] : UNKNOWN;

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
  const literals = values.map((value) => JSON.stringify(value));
  return fits(place, textOf(literals).length) ? unionOf([literals]) : UNKNOWN;
};

const descriptionOf = (property: unknown, indent: string) => {
  const comment = isObject(property) ? commentOf([shorten(property["description"], 300)]) : "";
  return comment === "" ? "" : `${indent}${comment}`;
};

const lengthOf = (texts: ReadonlyArray<string>) =>
  texts.reduce((sum, text) => sum + text.length, 0);

const listOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const requiredBy = (schema: Readonly<Record<string, unknown>>) =>
  listOf(schema["required"]).filter(Predicate.isString);

const printObject = (schema: Readonly<Record<string, unknown>>, place: Place): Printed => {
  const properties = isObject(schema["properties"]) ? schema["properties"] : {};
  const required = new Set(requiredBy(schema));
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
  // Every name has a type, so the object pays for a short one with each name.
  const bare = lengthOf([...starts, end]) + names.length * SHORT_TYPE;
  // The arguments of a tool are always listed. Everything inside them has to fit.
  const isTool = place.depth === 1;
  const described = isTool || fits(place, bare + lengthOf(comments));
  if (!described && !fits(place, bare)) return UNKNOWN;
  const lines = names.map((name, index) => {
    const type = textOf(print(properties[name], { ...place, indent, paid: !isTool }));
    return `${described ? (comments[index] ?? "") : ""}${starts[index] ?? ""}${type};\n`;
  });
  return [`{\n${lines.join("")}${end}`];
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
      return [type];
    case "number":
    case "integer":
      return ["number"];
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

/** Everything that a schema says has to hold at the same time, so its parts are joined with `&`. */
const print = (schema: unknown, outer: Place): Printed => {
  const place = { ...outer, depth: outer.depth + 1, paid: false };
  if (!isObject(schema) || place.depth > MAX_DEPTH || !(outer.paid || fits(place, SHORT_TYPE))) {
    return UNKNOWN;
  }
  if (Array.isArray(schema["enum"])) return printLiterals(schema["enum"], place);
  if ("const" in schema) return printLiterals([schema["const"]], place);
  const reference = schema["$ref"];
  const types = typesOf(schema);
  const parts: ReadonlyArray<(at: Place) => Printed> = [
    ...(typeof reference === "string" ? [(at: Place) => printReference(reference, at)] : []),
    ...listOf(schema["allOf"]).map((part) => (at: Place) => print(part, at)),
    ...[schema["anyOf"], schema["oneOf"]].map((variants) => (at: Place) => {
      const [first, ...others] = listOf(variants);
      return unionOf([
        ...(first === undefined ? [] : [print(first, at)]),
        ...others.map((variant) => print(variant, place)),
      ]);
    }),
  ];
  return intersectionOf([
    unionOf(types.map((type) => printType(type, schema, place))),
    // Without a type of its own, the schema only leads to others.
    ...parts.map((part, index) => part({ ...place, paid: types.length === 0 && index === 0 })),
  ]);
};

/**
 * Whether `{}` fits, so that a program can leave the arguments out. This is about the schema: its
 * type can leave out what does not fit into the answer.
 */
const acceptsNothing = (root: unknown) => {
  const known = new Map<unknown, boolean>();
  const accepts = (schema: unknown, depth: number): boolean => {
    if (!isObject(schema) || depth > MAX_DEPTH) return true;
    const answer = known.get(schema);
    if (answer !== undefined) return answer;
    // A schema that contains itself asks for nothing more the second time.
    known.set(schema, true);
    const types = typesOf(schema);
    const fitsNothing = (part: unknown) => accepts(part, depth + 1);
    const reference = schema["$ref"];
    const [anyOf, oneOf] = [listOf(schema["anyOf"]), listOf(schema["oneOf"])];
    const result =
      !Array.isArray(schema["enum"]) &&
      !("const" in schema) &&
      (types.length === 0 || (types.includes("object") && requiredBy(schema).length === 0)) &&
      (typeof reference !== "string" || fitsNothing(targetOf(reference, root))) &&
      listOf(schema["allOf"]).every(fitsNothing) &&
      (anyOf.length === 0 || anyOf.some(fitsNothing)) &&
      (oneOf.length === 0 || oneOf.filter(fitsNothing).length === 1);
    known.set(schema, result);
    return result;
  };
  return accepts(root, 1);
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
  return `${comment}${call}(args${acceptsNothing(tool.inputSchema) ? "?" : ""}: ${textOf(input)}): Promise<${output}>`;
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
