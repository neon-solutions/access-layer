import { finderOf, joined } from "./occurrences.ts";
import { JSON_STRING, readAs, type Reading } from "./readings.ts";

export const DEFAULT_PROJECT = "default";

export const secretPath = (project: string, name: string) => `${project}/${name}`;

/** Splits `project/NAME`. A name alone is in the default project. */
export const parseSecretPath = (path: string) => {
  const slash = path.indexOf("/");
  return slash === -1
    ? { project: DEFAULT_PROJECT, name: path }
    : { project: path.slice(0, slash), name: path.slice(slash + 1) };
};

/**
 * Secret references in server URLs and headers, written as `${secrets.NAME}` for the default
 * project and `${secrets.project.NAME}` for another one.
 */
const REFERENCE = /\$\{secrets\.(?:([a-z][a-z0-9_-]*)\.)?([A-Za-z_][A-Za-z0-9_]*)\}/gu;

/** The paths of all referenced secrets, such as `billing/STRIPE_KEY`. */
export const secretReferences = (values: ReadonlyArray<string>) => [
  ...new Set(
    values.flatMap((value) =>
      [...value.matchAll(REFERENCE)].map(([, project = DEFAULT_PROJECT, name = ""]) =>
        secretPath(project, name),
      ),
    ),
  ),
];

export const fillReferences = (value: string, secrets: ReadonlyMap<string, string>) =>
  value.replaceAll(
    REFERENCE,
    (reference, project: string | undefined, name: string) =>
      secrets.get(secretPath(project ?? DEFAULT_PROJECT, name)) ?? reference,
  );

/** Shorter values appear in ordinary text, so replacing them would garble it. */
export const SHORTEST_SECRET = 6;

/** Enough to tell most secrets apart, also URLs of the same server. */
const LONGEST_PREFIX = 64;

/**
 * A function that replaces every part of a text that belongs to one of the values. Many servers
 * answer with JSON in a text, so it also finds the values there.
 */
export const redactor = (values: ReadonlyArray<string>) => {
  const finders = new Map(
    [
      ...Map.groupBy(
        values.filter((value) => value.length >= SHORTEST_SECRET),
        (value) => value.slice(0, LONGEST_PREFIX),
      ),
    ].map(([prefix, group]) => [prefix, finderOf(group)]),
  );
  /** The prefixes can have different lengths. These are the ones for each start. */
  const lengths = new Map<string, Set<number>>();
  for (const prefix of finders.keys()) {
    const start = prefix.slice(0, SHORTEST_SECRET);
    lengths.set(start, (lengths.get(start) ?? new Set()).add(prefix.length));
  }
  /** An agent can read many secrets and send many small values, so most searches have to be short. */
  const find = (text: string) => {
    const possible = new Set<ReturnType<typeof finderOf>>();
    for (let at = text.length - SHORTEST_SECRET; at >= 0; at -= 1) {
      for (const length of lengths.get(text.slice(at, at + SHORTEST_SECRET)) ?? []) {
        const finder = finders.get(text.slice(at, at + length));
        if (finder) possible.add(finder);
      }
    }
    return [...possible].flatMap((finder) => finder(text).stretches);
  };
  const stretchesIn = (text: string) => {
    const readings: ReadonlyArray<Reading> = [
      { text, startOf: (index) => index },
      ...(text.includes("\\") ? [readAs(JSON_STRING, text)] : []),
    ];
    return joined(
      readings.flatMap((reading) =>
        find(reading.text).map(({ start, end }) => ({
          start: reading.startOf(start),
          end: reading.startOf(end),
        })),
      ),
    );
  };
  return (text: string) => {
    let at = 0;
    let result = "";
    for (const { start, end } of stretchesIn(text)) {
      result += `${text.slice(at, start)}[redacted]`;
      at = end;
    }
    return result + text.slice(at);
  };
};
