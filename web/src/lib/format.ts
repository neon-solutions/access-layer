const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const absolute = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

const UNITS = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
] as const;

export const formatRelative = (iso: string, now = Date.now()) => {
  const seconds = (Date.parse(iso) - now) / 1000;
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return seconds > 0 ? "in less than a minute" : "just now";
};

export const formatAbsolute = (iso: string) => absolute.format(new Date(iso));

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export const EXPIRING_SOON_MS = 14 * 24 * 3600 * 1000;

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** `github-eu` from `GitHub (EU)`, for capabilities. An underscore also works as a name in code. */
export const toSlug = (name: string, separator: "-" | "_" = "-") =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, separator)
    .replace(/^[^a-z]+/u, "")
    .slice(0, 48)
    .replace(/[-_]+$/u, "");

/** `90 minutes`, `8 hours` or `30 days`. */
export const formatMinutes = (minutes: number) => {
  if (minutes % 1440 === 0) return plural(minutes / 1440, "day");
  if (minutes % 60 === 0) return plural(minutes / 60, "hour");
  return plural(minutes, "minute");
};

const withEscapes = (json: string, characters: RegExp) =>
  json.replace(characters, (character) => {
    let escapes = "";
    for (let index = 0; index < character.length; index += 1) {
      escapes += `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`;
    }
    return escapes;
  });

const NOT_ASCII = /[^ -~]/gu;
const INVISIBLE =
  /(?! )[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Z}\p{Cn}\u007f-\u009f\u2800\ufffc]/gu;

/**
 * The limits of a grant as JSON in ASCII. An agent can ask for a limit on `repo` that is written
 * with a Cyrillic letter. It looks like a limit and holds for no argument of the tool.
 */
export const limitsText = (limits: object) => withEscapes(JSON.stringify(limits), NOT_ASCII);

/**
 * The arguments of a call as JSON. Their names are in ASCII for the same reason. The values can be
 * text in any language, so only invisible characters are escaped there. Many blank ones would move
 * the end of a value out of sight.
 */
export const argumentsText = (args: unknown) =>
  JSON.stringify(args, null, 2).replace(/"(?:[^"\\]+|\\.)*"(:?)/gu, (string, colon: string) =>
    withEscapes(string, colon === "" ? INVISIBLE : NOT_ASCII),
  );
