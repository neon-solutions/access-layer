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

/** Postgres stores neither NUL nor half of a surrogate pair. */
export const storable = (text: string) => text.toWellFormed().replaceAll("\u0000", "\uFFFD");

/** Makes keys different that `change` made equal, so that no value replaces another one. */
const uniqueKeys = () => {
  const taken = new Set<string>();
  const counts = new Map<string, number>();
  return (key: string) => {
    let count = counts.get(key) ?? 1;
    let unique = key;
    while (taken.has(unique)) unique = `${key} (${(count += 1)})`;
    counts.set(key, count);
    taken.add(unique);
    return unique;
  };
};

/**
 * Applies `change` to every string in a JSON value, including the keys. Keys that become equal get
 * a number. A number becomes text when `change` changes its digits.
 */
export const mapStrings = (value: unknown, change: (text: string) => string): unknown => {
  if (typeof value === "string") return change(value);
  if (typeof value === "number") {
    const text = String(value);
    const changed = change(text);
    return changed === text ? value : changed;
  }
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change));
  if (!Predicate.isReadonlyObject(value)) return value;
  const unique = uniqueKeys();
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [unique(change(key)), mapStrings(item, change)]),
  );
};
