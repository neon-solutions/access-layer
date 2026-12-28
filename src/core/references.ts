import { finderOf } from "./occurrences.ts";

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

/** The value inside of a JSON string, without the quotes. */
export const inJson = (value: string) => JSON.stringify(value).slice(1, -1);

/**
 * A function that replaces every part of a text that belongs to one of the values. Many servers
 * answer with JSON in a text, so it also finds the values there.
 */
export const redactor = (values: ReadonlyArray<string>) => {
  const find = finderOf(
    values.flatMap((value) => (value.length >= SHORTEST_SECRET ? [value, inJson(value)] : [])),
  );
  return (text: string) => {
    let at = 0;
    let result = "";
    for (const { start, end } of find(text).stretches) {
      result += `${text.slice(at, start)}[redacted]`;
      at = end;
    }
    return result + text.slice(at);
  };
};
