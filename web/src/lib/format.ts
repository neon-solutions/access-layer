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

const day = new Intl.DateTimeFormat("en", { dateStyle: "full" });
const time = new Intl.DateTimeFormat("en", { timeStyle: "short" });
export const formatDay = (iso: string) => day.format(new Date(iso));
export const formatTime = (iso: string) => time.format(new Date(iso));

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** Whether one of the texts contains what somebody typed into a search field. */
export const includes = (query: string, ...texts: ReadonlyArray<string | null | undefined>) => {
  const wanted = query.trim().toLowerCase();
  return texts.some((text) => text?.toLowerCase().includes(wanted));
};

/** For the `head` of a route. Tabs of different pages are easier to tell apart. */
export const pageTitle = (title: string | undefined) => ({
  meta: [{ title: title === undefined ? "access-layer" : `${title} · access-layer` }],
});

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
/** `JSON.stringify` escapes the control characters already, and here nothing did. */
const INVISIBLE_IN_BLOCK =
  /(?![ \n])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Z}\p{Cn}\p{Cc}\u2800\ufffc]/gu;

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

/**
 * Text with line breaks, such as an email, as somebody reads it. One blank line stays. More of them
 * would move the end of the text out of sight, so they appear as `\\n`, like other invisible
 * characters appear as escapes.
 */
export const blockText = (value: string) => {
  const lines: Array<string> = [];
  let blank = 0;
  // Two backslashes, as in JSON, so that a written `\u200b` differs from an escaped character.
  const text = withEscapes(
    // The usual line break of an email.
    value.replaceAll("\r\n", "\n").replaceAll("\\", "\\\\"),
    INVISIBLE_IN_BLOCK,
  );
  for (const line of text.split("\n")) {
    // A line of invisible characters is blank too.
    blank = line.replaceAll(/\\u[\da-f]{4}/gu, "").trim() === "" ? blank + 1 : 0;
    if (blank > 1) lines.push(`${lines.pop() ?? ""}\\n${line}`);
    else lines.push(line);
  }
  return lines.join("\n");
};

/** The name of an argument. A name with a blank or another unusual character stands in quotes. */
export const argumentName = (name: string) =>
  /^[\w$.-]+$/u.test(name) ? name : withEscapes(JSON.stringify(name), NOT_ASCII);
