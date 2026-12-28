import type { Observation } from "@tanstack/oracles";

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
