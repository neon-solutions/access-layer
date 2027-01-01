import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { Time } from "@/components/bits.tsx";
import { FormDialog, text, TextField } from "@/components/form.tsx";
import { DurationField } from "@/components/grant-options.tsx";
import { Empty, LinkRow, Page, Rows } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callApi } from "@/lib/api.ts";
import { formatRelative, pageTitle, plural } from "@/lib/format.ts";
import { agentsQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const Agents = () => {
  const { data: agents } = useSuspenseQuery(agentsQuery);
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [minutes, setMinutes] = useState<number | null>(null);
  const create = useAction({
    inlineError: true,
    run: (data: FormData) =>
      callApi((api) =>
        api.agents.create({
          payload: {
            name: text(data, "name"),
            description: text(data, "description"),
            ...(minutes === null ? {} : { expiresInMinutes: minutes }),
          },
        }),
      ),
    onDone: ({ id }) => navigate({ to: "/agents/$id", params: { id } }),
  });
  const add = (
    <Button
      onClick={() => {
        setMinutes(null);
        setAdding(true);
      }}
    >
      <PlusIcon /> Add agent
    </Button>
  );
  return (
    <Page
      title="Agents"
      description="An agent starts without access. It gets the secrets and tools that somebody grants."
      action={agents.length > 0 ? add : null}
    >
      {agents.length === 0 ? (
        <Empty action={add}>
          There are no agents yet. Add one for each program or assistant, so that each gets only
          what it needs.
        </Empty>
      ) : (
        <Rows>
          {agents.map((agent) => (
            <LinkRow
              key={agent.id}
              to="/agents/$id"
              params={{ id: agent.id }}
              title={agent.name}
              description={[
                agent.ownerName,
                agent.expiresAt && `Expires ${formatRelative(agent.expiresAt)}`,
                agent.description,
              ]
                .filter(Boolean)
                .join(" · ")}
              meta={
                <>
                  <span className="tabular-nums sm:w-20 sm:text-right">
                    {plural(agent.activeGrants, "grant")}
                  </span>
                  <span className="sm:w-40 sm:text-right">
                    {agent.lastUsedAt ? (
                      <>
                        Used <Time value={agent.lastUsedAt} />
                      </>
                    ) : (
                      "Never used"
                    )}
                  </span>
                </>
              }
            />
          ))}
        </Rows>
      )}
      {adding ? (
        <FormDialog
          open
          onOpenChange={setAdding}
          title="Add an agent"
          submit="Add agent"
          pending={create.isPending}
          error={create.error}
          onSubmit={create.mutate}
        >
          <TextField
            label="Name"
            name="name"
            required
            autoFocus
            maxLength={80}
            placeholder="Claude on my laptop"
          />
          <TextField label="Description" name="description" maxLength={1000} />
          <DurationField forever="Until deleted" value={minutes} onChange={setMinutes} />
        </FormDialog>
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/agents/")({
  head: () => pageTitle("Agents"),
  loader: ({ context }) => context.queryClient.ensureQueryData(agentsQuery),
  component: Agents,
});
