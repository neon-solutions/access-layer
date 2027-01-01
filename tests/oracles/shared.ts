/**
 * Starts something with the first history and closes it at the end. The histories load the module
 * themselves, so a server that does not start is an error that the oracle observes.
 */
const once = <A extends { readonly close: () => Promise<void> }>(start: () => Promise<A>) => {
  let started: Promise<A> | undefined;
  return {
    get: () => (started ??= start()),
    close: async () => {
      await (await started)?.close();
    },
  };
};

export const sharedServices = (options?: { readonly withSinks: boolean }) =>
  once(async () => (await import("./services.ts")).startServices(options));

export const sharedPrograms = () =>
  once(async () => (await import("./programs.ts")).startPrograms());
