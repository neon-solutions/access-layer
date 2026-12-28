import { Predicate } from "effect";

const MAX_DEPTH = 6;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export const propertyName = (name: string) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

export const memberAccess = (object: string, name: string) =>
  IDENTIFIER.test(name) ? `${object}.${name}` : `${object}[${JSON.stringify(name)}]`;

const oneLine = (text: string) => text.replaceAll(/\s+/gu, " ").replaceAll("*/", "* /").trim();

const isObject = Predicate.isReadonlyObject;

const union = (types: ReadonlyArray<string>) => [...new Set(types)].join(" | ") || "unknown";

/** A TypeScript type for a JSON Schema. What it can't express becomes `unknown`. */
export const typeOf = (schema: unknown, root: unknown = schema, depth = 0, indent = ""): string => {
  if (!isObject(schema) || depth > MAX_DEPTH) return "unknown";
  if (typeof schema["$ref"] === "string") {
    const target = schema["$ref"]
      .replace(/^#\/?/u, "")
      .split("/")
      .filter(Boolean)
      .reduce<unknown>(
        (value, key) =>
          isObject(value) ? value[key.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined,
        root,
      );
    return typeOf(target, root, depth + 1, indent);
  }
  if (Array.isArray(schema["enum"]))
    return union(schema["enum"].map((value) => JSON.stringify(value)));
  if ("const" in schema) return JSON.stringify(schema["const"]);
  const variants = schema["anyOf"] ?? schema["oneOf"];
  if (Array.isArray(variants)) {
    return union(variants.map((variant) => typeOf(variant, root, depth + 1, indent)));
  }
  if (Array.isArray(schema["allOf"])) {
    return schema["allOf"].map((part) => typeOf(part, root, depth + 1, indent)).join(" & ");
  }
  const { type } = schema;
  if (Array.isArray(type)) {
    return union(type.map((name) => typeOf({ ...schema, type: name }, root, depth + 1, indent)));
  }
  if (type === "string" || type === "boolean" || type === "null") return type;
  if (type === "number" || type === "integer") return "number";
  if (type === "array") {
    const item = typeOf(schema["items"], root, depth + 1, indent);
    return `Array<${item}>`;
  }
  const { properties } = schema;
  if (!isObject(properties) || Object.keys(properties).length === 0) {
    if (type !== "object" && !isObject(properties)) return "unknown";
    const values = schema["additionalProperties"];
    return `Record<string, ${isObject(values) ? typeOf(values, root, depth + 1, indent) : "unknown"}>`;
  }
  const required = new Set(Array.isArray(schema["required"]) ? schema["required"] : []);
  const inner = `${indent}  `;
  const lines = Object.entries(properties).map(([name, property]) => {
    const description =
      isObject(property) && typeof property["description"] === "string"
        ? `${inner}/** ${oneLine(property["description"]).slice(0, 300)} */\n`
        : "";
    return `${description}${inner}${propertyName(name)}${required.has(name) ? "" : "?"}: ${typeOf(property, root, depth + 1, inner)};`;
  });
  return `{\n${lines.join("\n")}\n${indent}}`;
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
  const notes = [
    ...(tool.description ? [oneLine(tool.description).slice(0, 1200)] : []),
    ...(tool.needsApproval ? ["(A person approves every call.)"] : []),
  ];
  const input = typeOf(tool.inputSchema);
  const args =
    input === "unknown" || input === "Record<string, unknown>"
      ? `args?: ${input}`
      : `args: ${input}`;
  const output = tool.outputSchema === undefined ? "unknown" : typeOf(tool.outputSchema);
  const call = memberAccess(memberAccess("tools", tool.server), tool.name);
  return `${notes.length > 0 ? `/** ${notes.join(" ")} */\n` : ""}${call}(${args}): Promise<${output}>`;
};

/** Ranks by how many words of the query are in the name, then in the description. */
export const matches = (query: string, name: string, description: string) => {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  const inName = name.toLowerCase();
  const inDescription = description.toLowerCase();
  return words.reduce(
    (score, word) =>
      score + (inName.includes(word) ? 3 : 0) + (inDescription.includes(word) ? 1 : 0),
    0,
  );
};
