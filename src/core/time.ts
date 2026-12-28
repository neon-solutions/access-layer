const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;
const TIME = String.raw`\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})`;
const INSTANT = new RegExp(`^${DATE}T${TIME}$`, "u");
const DAY = new RegExp(`^${DATE}$`, "u");

/** `Date.parse` accepts 30 February and means 2 March. */
const parse = (pattern: RegExp, text: string) => {
  const [, year, month, day] = pattern.exec(text) ?? [];
  const lastDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  return Number(day) <= lastDay ? Date.parse(text) : Number.NaN;
};

/** Milliseconds of an ISO 8601 time with a time zone, or `NaN`. */
export const parseInstant = (text: string) => parse(INSTANT, text);

/** Milliseconds of the start of a day in UTC, or `NaN`. */
export const parseDay = (text: string) => parse(DAY, text);
