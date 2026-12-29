import { queryOptions } from "@tanstack/react-query";

import { callApi } from "./api.ts";

/** Often enough that an agent does not wait long for somebody who has the page open. */
const LIVE_MS = 4_000;

export const setupQuery = queryOptions({
  queryKey: ["setup"],
  queryFn: () => callApi(({ setup }) => setup.status()),
});
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: () => callApi(({ account }) => account.me()),
  staleTime: 60_000,
});
export const passkeysQuery = queryOptions({
  queryKey: ["passkeys"],
  queryFn: () => callApi(({ account }) => account.passkeys()),
});
export const overviewQuery = queryOptions({
  queryKey: ["overview"],
  queryFn: () => callApi(({ account }) => account.overview()),
  refetchInterval: LIVE_MS,
});
export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: () => callApi(({ vault }) => vault.projects()),
});
export const secretsQuery = queryOptions({
  queryKey: ["secrets"],
  queryFn: () => callApi(({ vault }) => vault.secrets()),
});
export const serversQuery = queryOptions({
  queryKey: ["servers"],
  queryFn: () => callApi(({ servers }) => servers.list()),
});
export const serverQuery = (id: string) =>
  queryOptions({
    queryKey: ["servers", id],
    queryFn: () => callApi(({ servers }) => servers.get({ params: { id } })),
  });
export const agentsQuery = queryOptions({
  queryKey: ["agents"],
  queryFn: () => callApi(({ agents }) => agents.list()),
});
export const agentQuery = (id: string) =>
  queryOptions({
    queryKey: ["agents", id],
    queryFn: () => callApi(({ agents }) => agents.get({ params: { id } })),
  });
export const claimQuery = (agentId: string, code: string) =>
  queryOptions({
    queryKey: ["claims", agentId, code],
    queryFn: () => callApi(({ agents }) => agents.claim({ params: { agentId }, query: { code } })),
    staleTime: Number.POSITIVE_INFINITY,
  });
export const requestsQuery = queryOptions({
  queryKey: ["requests"],
  queryFn: () => callApi(({ access }) => access.requests()),
  refetchInterval: LIVE_MS,
});
export const approvalsQuery = (status: "pending" | "all") =>
  queryOptions({
    queryKey: ["approvals", status],
    queryFn: () => callApi(({ access }) => access.approvals({ query: { status } })),
    refetchInterval: LIVE_MS,
  });
export const approvalQuery = (id: string) =>
  queryOptions({
    queryKey: ["approvals", "one", id],
    queryFn: () => callApi(({ access }) => access.approval({ params: { id } })),
    refetchInterval: LIVE_MS,
  });
export const membersQuery = queryOptions({
  queryKey: ["members"],
  queryFn: () => callApi(({ team }) => team.members()),
});
export const invitationsQuery = queryOptions({
  queryKey: ["invitations"],
  queryFn: () => callApi(({ team }) => team.invitations()),
});
export const invitationQuery = (id: string) =>
  queryOptions({
    queryKey: ["invitations", id],
    queryFn: () => callApi(({ setup }) => setup.invitation({ params: { id } })),
  });
