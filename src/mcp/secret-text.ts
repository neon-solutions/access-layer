import type { AgentAccess } from "../api/schema.ts";

type VisibleSecret = AgentAccess["secrets"][number];

const DAY_MS = 24 * 60 * 60_000;

const describeExpiry = (expiresAt: string, now: number) => {
  const days = Math.ceil((Date.parse(expiresAt) - now) / DAY_MS);
  const date = expiresAt.slice(0, 16).replace("T", " ");
  if (days <= 0) return `expired ${date} UTC, needs a new value`;
  return `expires ${date} UTC (in ${days} ${days === 1 ? "day" : "days"})`;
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
