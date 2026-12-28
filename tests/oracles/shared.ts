import type { TestServices } from "./services.ts";

/**
 * Loads and starts the services with the first history, so that a server that does not start is an
 * error that the oracle observes.
 */
export const sharedServices = () => {
  let started: Promise<TestServices> | undefined;
  return {
    get: () => (started ??= import("./services.ts").then(({ startServices }) => startServices())),
    close: async () => {
      await (await started)?.close();
    },
  };
};
