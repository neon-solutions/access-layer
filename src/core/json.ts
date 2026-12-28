import { Predicate } from "effect";

/** JSON with sorted keys, so equal values have equal text and equal hashes. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
  if (Predicate.isReadonlyObject(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

export const truncate = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}… (${text.length - limit} more characters)` : text;
