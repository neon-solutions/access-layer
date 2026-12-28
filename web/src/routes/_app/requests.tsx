import { createFileRoute, redirect } from "@tanstack/react-router";

/** The address in the messages to agents. */
export const Route = createFileRoute("/_app/requests")({
  beforeLoad: () => {
    throw redirect({ to: "/approvals" });
  },
});
