import { Effect } from "effect";

import { CliFailure } from "./failure.ts";

const UNITS: Readonly<Record<string, number>> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/** `2027-01-31`, a full ISO time, `30d`, or `never`, which gives `null`. */
export const parseExpiry = (text: string, now: number) => {
  if (text === "never") return Effect.succeed(null);
  const [, amount, unit = ""] = /^(\d{1,5})([mhdw])$/u.exec(text) ?? [];
  const time = amount
    ? now + Number(amount) * (UNITS[unit] ?? 0)
    : /^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/u.test(text)
      ? Date.parse(text)
      : Number.NaN;
  return Number.isNaN(time)
    ? Effect.fail(
        new CliFailure({
          message: `Not an expiry: ${text}. Use 2027-01-31, 2027-01-31T09:00:00Z, 30d, 12h or never.`,
        }),
      )
    : Effect.succeed(new Date(time).toISOString());
};
