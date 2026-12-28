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

/** A function that replaces every occurrence of the given values, longest first. */
export const redactor = (values: ReadonlyArray<string>) => {
  const known = [...new Set(values)]
    .filter((value) => value.length >= 6)
    .toSorted((a, b) => b.length - a.length);
  return (text: string) =>
    known.reduce(
      (result, value) => (result.includes(value) ? result.replaceAll(value, "[redacted]") : result),
      text,
    );
};
