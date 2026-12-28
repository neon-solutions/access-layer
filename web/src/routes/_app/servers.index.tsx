import { useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Schema } from "effect";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { Empty, Page, Row, Rows } from "@/components/page.tsx";
import { ServerDialog } from "@/components/server-dialog.tsx";
import { ServerStatus } from "@/components/server-status.tsx";
import { Button } from "@/components/ui/button";
import { plural } from "@/lib/format.ts";
import { meQuery, serversQuery } from "@/lib/queries.ts";

const Servers = () => {
  const [{ data: me }, { data: servers }] = useSuspenseQueries({
    queries: [meQuery, serversQuery],
  });
  const { error } = Route.useSearch();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const isAdmin = me.organization?.role !== "member";
  const add = (
    <Button onClick={() => setAdding(true)}>
      <PlusIcon /> Add server
    </Button>
  );
  return (
    <Page
      title="MCP servers"
      description="Agents reach the tools of these servers through access-layer, with the access that you grant."
      action={isAdmin && servers.length > 0 ? add : null}
    >
      {error ? (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          The sign-in did not work: {error}
        </p>
      ) : null}
      {servers.length === 0 ? (
        <Empty action={isAdmin ? add : null}>There are no MCP servers yet.</Empty>
      ) : (
        <Rows>
          {servers.map((server) => (
            <Row key={server.id}>
              <Link
                to="/servers/$id"
                params={{ id: server.id }}
                className="group flex w-full flex-wrap items-center gap-x-4 gap-y-1"
              >
                <span className="min-w-0 flex-1 basis-56">
                  <span className="font-medium group-hover:underline">{server.name}</span>
                  <span className="block truncate text-muted-foreground">{server.url}</span>
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {plural(server.tools.length, "tool")}
                </span>
                <span className="w-36">
                  <ServerStatus server={server} />
                </span>
              </Link>
            </Row>
          ))}
        </Rows>
      )}
      {adding ? (
        <ServerDialog
          onClose={() => setAdding(false)}
          onSaved={({ id }) => navigate({ to: "/servers/$id", params: { id } })}
        />
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/servers/")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({ error: Schema.optionalKey(Schema.String) }),
  ),
  loader: ({ context }) => context.queryClient.ensureQueryData(serversQuery),
  component: Servers,
});
