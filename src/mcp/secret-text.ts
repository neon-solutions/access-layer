import type { AgentAccess } from "../api/schema.ts";

type VisibleSecret = AgentAccess["secrets"][number];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Rounds up, in a unit that is small enough for the time that is left. */
const describeTimeLeft = (left: number) => {
  const [unit, size]: readonly [string, number] =
    left < 2 * HOUR_MS
      ? ["minute", MINUTE_MS]
      : left < 2 * DAY_MS
        ? ["hour", HOUR_MS]
        : ["day", DAY_MS];
  const amount = Math.ceil(left / size);
  return `in ${amount} ${unit}${amount === 1 ? "" : "s"}`;
};

const describeExpiry = (expiresAt: string, now: number) => {
  const left = Date.parse(expiresAt) - now;
  const date = expiresAt.slice(0, 16).replace("T", " ");
  return left <= 0
    ? `expired ${date} UTC, needs a new value`
    : `expires ${date} UTC (${describeTimeLeft(left)})`;
};

const describeUse = ({ read, write }: VisibleSecret) => {
  const part = (name: string, mode: VisibleSecret["read"]) =>
    mode === null ? [] : [mode === "required" ? `${name} with approval` : name];
  return [...part("read", read), ...part("write", write)].join(", ");
};

/** One secret for an agent or a terminal: everything but the value. */
export const describeSecret = (secret: VisibleSecret, now: number) =>
  [
    `${secret.project}/${secret.name} [${describeUse(secret)}]`,
    ...(secret.expiresAt === null ? [] : [`  ${describeExpiry(secret.expiresAt, now)}`]),
    ...(secret.tags.length === 0 ? [] : [`  tags: ${secret.tags.join(", ")}`]),
    ...(secret.note === "" ? [] : [`  ${secret.note.replaceAll("\n", "\n  ")}`]),
  ].join("\n");
