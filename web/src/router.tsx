import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";

import { PageError, PageLoading } from "./components/page.tsx";
import { ApiError } from "./lib/api.ts";
import { routeTree } from "./routeTree.gen.ts";

export const getRouter = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        // The server answered already. Only a failed connection is worth another try.
        retry: (count, error) => !(error instanceof ApiError) && count < 2,
      },
    },
  });
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultPendingComponent: PageLoading,
    defaultErrorComponent: PageError,
    scrollRestoration: true,
  });
};

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
