import { Effect } from "effect";

import { parseDay, parseInstant } from "../core/time.ts";
import { CliFailure } from "./failure.ts";

const UNITS: Readonly<Record<string, number>> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

const milliseconds = (text: string) => {
  const [, amount, unit = ""] = /^(\d{1,5})([mhdw])$/u.exec(text) ?? [];
  return amount ? Number(amount) * (UNITS[unit] ?? 0) : undefined;
};

/** `30m`, `1h`, `7d` or `2w`. */
export const parseMinutes = (text: string) => {
  const duration = milliseconds(text);
  return duration
    ? Effect.succeed(duration / 60_000)
    : Effect.fail(
        new CliFailure({
          message: `Not a duration: ${text}. Use minutes, hours, days or weeks, such as 30m, 1h, 7d or 2w.`,
        }),
      );
};

/** `2027-01-31`, a full ISO time, `30d`, or `never`, which gives `null`. */
export const parseExpiry = (text: string, now: number) => {
  if (text === "never") return Effect.succeed(null);
  const duration = milliseconds(text);
  const written = text.includes("T") ? parseInstant(text) : parseDay(text);
  const time = duration ? now + duration : written;
  return Number.isNaN(time)
    ? Effect.fail(
        new CliFailure({
          message: `Not an expiry: ${text}. Use 2027-01-31, 2027-01-31T09:00:00Z, 30d, 12h or never.`,
        }),
      )
    : Effect.succeed(new Date(time).toISOString());
};
