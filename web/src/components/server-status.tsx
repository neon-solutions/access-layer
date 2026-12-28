import type { McpServer } from "@server/api/schema.ts";

import { Status } from "@/components/bits.tsx";

export const ServerStatus = ({ server }: { readonly server: McpServer }) => {
  if (!server.enabled) return <Status tone="off">Paused</Status>;
  switch (server.status) {
    case "connected":
      return <Status tone="good">Connected</Status>;
    case "needs_auth":
      return <Status tone="warn">Needs a sign-in</Status>;
    case "error":
      return <Status tone="bad">Not working</Status>;
    case "unknown":
      return <Status tone="off">Not checked</Status>;
  }
};
