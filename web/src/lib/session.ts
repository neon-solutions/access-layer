import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";

import { ApiError } from "./api.ts";
import { meQuery, setupQuery } from "./queries.ts";

/** Loads the signed-in user, or sends the visitor to the page that gets them signed in. */
export const requireUser = async (queryClient: QueryClient, href: string) => {
  try {
    return await queryClient.ensureQueryData(meQuery);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "Unauthorized") throw error;
    const { needsSetup } = await queryClient.fetchQuery(setupQuery);
    throw needsSetup
      ? redirect({ to: "/setup" })
      : redirect({ to: "/sign-in", search: { next: href } });
  }
};

/**
 * Loads `path` as a new page, because the signed-in user changed. Only paths on this server: `next`
 * comes from the address bar.
 */
export const enter = (path: string | undefined) => {
  const target = new URL(path ?? "/", window.location.origin);
  window.location.assign(target.origin === window.location.origin ? target.href : "/");
};
