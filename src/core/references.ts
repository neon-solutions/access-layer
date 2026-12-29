import { finderOf, joined } from "./occurrences.ts";
import { JSON_STRING, readAs, readPlain, type Reading } from "./readings.ts";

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
const LONGEST_START = 64;

/** A tree of the characters that the values start with. */
interface Start {
  readonly next: Map<number, Start>;
  /** Finds all values with this start, when it is as long as they are or as a start gets. */
  find?: ReturnType<typeof finderOf>;
}

/**
 * The searches for the values that a text can contain. An agent can read many secrets and send many
 * small values, so a text is not searched for all of them.
 */
const makeLookup = (values: ReadonlyArray<string>) => {
  const root: Start = { next: new Map() };
  for (const [start, group] of Map.groupBy(values, (value) => value.slice(0, LONGEST_START))) {
    let last = root;
    for (let at = 0; at < start.length; at += 1) {
      const code = start.charCodeAt(at);
      const next = last.next.get(code) ?? { next: new Map() };
      last.next.set(code, next);
      last = next;
    }
    last.find = finderOf(group);
  }
  return (text: string) => {
    const possible = new Set<ReturnType<typeof finderOf>>();
    for (const from of Array(text.length).keys()) {
      let start = root.next.get(text.charCodeAt(from));
      for (let at = from + 1; start; at += 1) {
        if (start.find) possible.add(start.find);
        start = start.next.get(text.charCodeAt(at));
      }
    }
    return [...possible];
  };
};

/**
 * A function that replaces every part of a text that belongs to one of the values. Many servers
 * answer with JSON in a text, so it also finds the values there.
 */
export const redactor = (values: ReadonlyArray<string>) => {
  const lookup = makeLookup(values.filter((value) => value.length >= SHORTEST_SECRET));
  const stretchesIn = (text: string) => {
    const readings: ReadonlyArray<Reading> = [
      readPlain(text),
      ...(text.includes("\\") ? [readAs(JSON_STRING, text)] : []),
    ];
    return joined(
      readings.flatMap((reading) =>
        lookup(reading.text)
          .flatMap((find) => find(reading.text).stretches)
          .map(({ start, end }) => ({
            start: reading.startOf(start),
            end: reading.endOf(end),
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
