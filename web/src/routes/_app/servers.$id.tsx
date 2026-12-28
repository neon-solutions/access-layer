import type { ServerTool } from "@server/api/schema.ts";
import { memberAccess } from "@server/core/declarations.ts";
import { useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Code, Time } from "@/components/bits.tsx";
import { ConfirmButton } from "@/components/form.tsx";
import { Empty, Page, Section } from "@/components/page.tsx";
import { ServerDialog } from "@/components/server-dialog.tsx";
import { ServerStatus } from "@/components/server-status.tsx";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { callApi } from "@/lib/api.ts";
import { plural } from "@/lib/format.ts";
import { meQuery, serverQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const Tool = ({ tool }: { readonly tool: ServerTool }) => (
  <li>
    <details className="group py-3 text-sm">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-[0.8rem] font-medium group-hover:underline">
          {tool.name}
        </span>
        {tool.readOnly ? <Badge variant="secondary">Read-only</Badge> : null}
        <span className="line-clamp-1 w-full text-muted-foreground group-open:line-clamp-none">
          {tool.description}
        </span>
      </summary>
      <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed">
        {JSON.stringify(tool.inputSchema, null, 2)}
      </pre>
    </details>
  </li>
);

const Server = () => {
  const { id } = Route.useParams();
  const [{ data: me }, { data: server }] = useSuspenseQueries({
    queries: [meQuery, serverQuery(id)],
  });
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const isAdmin = me.organization?.role !== "member";
  const params = { id };
  const check = useAction({ run: () => callApi(({ servers }) => servers.check({ params })) });
  const signIn = useAction({
    run: () => callApi(({ servers }) => servers.connect({ params })),
    onDone: ({ url }) => window.location.assign(url),
  });
  const signOut = useAction({
    run: () => callApi(({ servers }) => servers.disconnect({ params })),
  });
  const toggle = useAction({
    run: () =>
      callApi(({ servers }) => servers.update({ params, payload: { enabled: !server.enabled } })),
  });
  const remove = useAction({
    run: () => callApi(({ servers }) => servers.remove({ params })),
    done: `Deleted ${server.name}`,
    onDone: () => navigate({ to: "/servers" }),
    remove: serverQuery(id).queryKey,
  });
  const isSignedIn = server.auth === "oauth" && server.status === "connected";
  return (
    <Page
      title={server.name}
      description={
        <>
          {server.url} · <Code>{memberAccess("tools", server.slug)}</Code> in code
        </>
      }
      action={
        isAdmin ? (
          <>
            <Button variant="outline" onClick={() => setEditing(true)}>
              Edit
            </Button>
            {server.auth === "oauth" && !isSignedIn ? (
              <Button disabled={signIn.isPending} onClick={() => signIn.mutate()}>
                Sign in
              </Button>
            ) : null}
          </>
        ) : null
      }
    >
      <Section
        title="Connection"
        action={
          isAdmin ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={check.isPending}
              onClick={() => check.mutate()}
            >
              {check.isPending ? "Checking" : "Check now"}
            </Button>
          ) : null
        }
      >
        <div className="space-y-2 border-y py-4 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <ServerStatus server={server} />
            {server.checkedAt ? (
              <span className="text-muted-foreground">
                Checked <Time value={server.checkedAt} />
              </span>
            ) : null}
          </div>
          {server.statusMessage ? (
            <p className="max-w-prose text-muted-foreground">{server.statusMessage}</p>
          ) : null}
        </div>
      </Section>

      <Section title={server.tools.length === 0 ? "Tools" : plural(server.tools.length, "tool")}>
        {server.tools.length === 0 ? (
          <Empty>The tools appear here once the connection works.</Empty>
        ) : (
          <ul className="divide-y border-y">
            {server.tools.map((tool) => (
              <Tool key={tool.name} tool={tool} />
            ))}
          </ul>
        )}
      </Section>

      {isAdmin ? (
        <div className="flex flex-wrap gap-2">
          {isSignedIn ? (
            <ConfirmButton
              label="Sign out"
              title={`Sign out of ${server.name}?`}
              description="Agents cannot use its tools until somebody signs in again."
              onConfirm={() => signOut.mutate()}
            />
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            disabled={toggle.isPending}
            onClick={() => toggle.mutate()}
          >
            {server.enabled ? "Pause" : "Resume"}
          </Button>
          <ConfirmButton
            label="Delete"
            title={`Delete ${server.name}?`}
            description="Agents lose its tools. Grants for them stop working."
            onConfirm={() => remove.mutate()}
          />
        </div>
      ) : null}
      {editing ? <ServerDialog server={server} onClose={() => setEditing(false)} /> : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/servers/$id")({
  loader: ({ context, params }) => context.queryClient.ensureQueryData(serverQuery(params.id)),
  component: Server,
});
