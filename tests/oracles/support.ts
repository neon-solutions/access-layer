import type { Observation } from "@tanstack/oracles";
import * as fc from "fast-check";

export type Observe = (checkpoint: string, value: unknown) => void;

/** An error that production throws is an observation like any other, so a law decides about it. */
export const attempt = (observe: Observe, run: () => void) => {
  try {
    run();
  } catch (error) {
    observe("error", String(error));
  }
};

export const attemptAsync = async (observe: Observe, run: () => Promise<void>) => {
  try {
    await run();
  } catch (error) {
    observe("error", String(error));
  }
};

export const byCheckpoint = (observations: ReadonlyArray<Observation>) =>
  new Map(observations.map(({ checkpoint, value }) => [checkpoint, value]));

/** Text that often looks like the start of an escape in JSON or in a URL, and has no secret. */
export const almostEscapes = fc.string({
  unit: fc.constantFrom(
    "\\",
    "\\",
    "%",
    "+",
    "u",
    "U",
    "T",
    "n",
    '"',
    "/",
    "d",
    "D",
    "8",
    "3",
    " ",
  ),
  maxLength: 12,
});
