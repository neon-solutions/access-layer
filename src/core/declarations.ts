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
  /** Whether this is the schema for the arguments, and not for the result. */
  readonly isInput: boolean;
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

/** Every schema paid for a type as short as `unknown`. A longer one has to fit. */
const longer = (type: Printed, place: Place) =>
  fits(place, textOf(type).length - textOf(UNKNOWN).length) ? type : UNKNOWN;

const unionOf = (parts: ReadonlyArray<Printed>): Printed => {
  const types = [...new Set(parts.flat())];
  return types.length === 0 ? UNKNOWN : types;
};

/** Next to another type, several alternatives need parentheses. */
const choiceOf = (alternatives: ReadonlyArray<() => Printed>, place: Place) =>
  alternatives.length < 2 || fits(place, "()".length)
    ? unionOf(alternatives.map((printOne) => printOne()))
    : UNKNOWN;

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
  fits(place, `${start}>`.length) ? [`${start}${textOf(print(schema, place))}>`] : UNKNOWN;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    // A server that did not encode its names writes `%` as it is.
    return part;
  }
};

/** Follows a reference like `#/$defs/issue`. Other names and other documents lead nowhere. */
const targetOf = (reference: string, root: unknown) =>
  /^#(?:\/|$)/u.test(reference)
    ? reference
        .split("/")
        .slice(1)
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

/** Whether a value has at most so many lists and objects inside each other. */
const hasLevels = (value: unknown, levels: number): boolean =>
  typeof value !== "object" ||
  value === null ||
  (levels > 0 && Object.values(value).every((item) => hasLevels(item, levels - 1)));

const printLiterals = (values: ReadonlyArray<unknown>, place: Place) => {
  if (!values.every((value) => hasLevels(value, MAX_DEPTH - place.depth))) return UNKNOWN;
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
    if (!isObject(others)) return longer(open ? OPEN_OBJECT : ANY_OBJECT, place);
    const values = wrap("Record<string, ", others, place);
    return textOf(values) === textOf(ANY_OBJECT) ? OPEN_OBJECT : values;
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
  const isTool = place.isInput && place.depth === 1;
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
  if (place.depth > MAX_DEPTH || !(outer.paid || fits(place, SHORT_TYPE)) || !isObject(schema)) {
    return UNKNOWN;
  }
  if (Array.isArray(schema["enum"])) return printLiterals(schema["enum"], place);
  if ("const" in schema) return printLiterals([schema["const"]], place);
  const reference = schema["$ref"];
  const types = typesOf(schema);
  const parts: ReadonlyArray<(at: Place) => Printed> = [
    ...(typeof reference === "string" ? [(at: Place) => printReference(reference, at)] : []),
    ...listOf(schema["allOf"]).map((part) => (at: Place) => print(part, at)),
    ...[schema["anyOf"], schema["oneOf"]].map(
      (variants) => (at: Place) =>
        choiceOf(
          listOf(variants).map((variant, index) => () => print(variant, index === 0 ? at : place)),
          place,
        ),
    ),
  ];
  return intersectionOf([
    choiceOf(
      types.map(
        (type, index) => () =>
          index === 0 || fits(place, SHORT_TYPE) ? printType(type, schema, place) : UNKNOWN,
      ),
      place,
    ),
    // Without a type of its own, the schema only leads to others.
    ...parts.map((part, index) => part({ ...place, paid: types.length === 0 && index === 0 })),
  ]);
};

const isEmptyObject = (value: unknown) => isObject(value) && Object.keys(value).length === 0;

/** The schemas that say something about the same value as this one. */
const partsOf = (schema: unknown, root: unknown): ReadonlyArray<unknown> => {
  if (!isObject(schema)) return [];
  const reference = schema["$ref"];
  return [
    ...(typeof reference === "string" ? [targetOf(reference, root)] : []),
    ...["allOf", "anyOf", "oneOf"].flatMap((key) => listOf(schema[key])),
  ];
};

/**
 * Whether `{}` fits, so that a program can leave the arguments out. This is about the schema: its
 * type can leave out what does not fit into the answer. Each schema gets its answer after its
 * parts, without recursion, because a schema can have thousands of levels.
 */
const acceptsNothing = (root: unknown) => {
  const answers = new Map<unknown, boolean>();
  // A schema that contains itself asks for nothing more the second time.
  const fitsNothing = (part: unknown) => answers.get(part) ?? true;
  const judge = (schema: unknown) => {
    if (!isObject(schema)) return schema !== false;
    const { type } = schema;
    const reference = schema["$ref"];
    const [anyOf, oneOf] = [listOf(schema["anyOf"]), listOf(schema["oneOf"])];
    return (
      (!Array.isArray(schema["enum"]) || schema["enum"].some(isEmptyObject)) &&
      (!("const" in schema) || isEmptyObject(schema["const"])) &&
      (type === undefined || type === "object" || listOf(type).includes("object")) &&
      requiredBy(schema).length === 0 &&
      !(Number(schema["minProperties"]) > 0) &&
      (typeof reference !== "string" || fitsNothing(targetOf(reference, root))) &&
      listOf(schema["allOf"]).every(fitsNothing) &&
      (anyOf.length === 0 || anyOf.some(fitsNothing)) &&
      (oneOf.length === 0 || oneOf.filter(fitsNothing).length === 1)
    );
  };
  interface Node {
    readonly schema: unknown;
    /** The parts without an answer. */
    readonly waitsFor: Set<unknown>;
    readonly users: Array<Node>;
  }
  const nodes = new Map<unknown, Node>();
  const nodeOf = (schema: unknown) => {
    const known = nodes.get(schema);
    if (known) return known;
    const node: Node = { schema, waitsFor: new Set(), users: [] };
    nodes.set(schema, node);
    return node;
  };
  nodeOf(root);
  // These loops also visit what they add.
  for (const node of nodes.values()) {
    for (const part of partsOf(node.schema, root)) {
      node.waitsFor.add(part);
      nodeOf(part).users.push(node);
    }
  }
  const answer = (ready: Set<Node>) => {
    for (const { schema, users } of ready) {
      answers.set(schema, judge(schema));
      // Each user hears about it once.
      for (const user of users.splice(0)) {
        user.waitsFor.delete(schema);
        if (user.waitsFor.size === 0) ready.add(user);
      }
    }
  };
  const fromTheLast = [...nodes.values()].toReversed();
  answer(new Set(fromTheLast.filter(({ waitsFor }) => waitsFor.size === 0)));
  // Others wait for themselves. The last one of them is where a schema comes up again.
  for (const node of fromTheLast) answer(new Set([node]));
  return fitsNothing(root);
};

/** TypeScript types for JSON Schemas. What they can't express becomes `unknown`. */
const typePrinter = () => {
  const budget = { left: MAX_CHARACTERS };
  return (schema: unknown, isInput: boolean) =>
    print(schema, { isInput, root: schema, budget, depth: 0, indent: "", inside: [schema] });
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
  const input = typeOf(tool.inputSchema, true);
  const output = textOf(
    tool.outputSchema === undefined ? UNKNOWN : typeOf(tool.outputSchema, false),
  );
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
