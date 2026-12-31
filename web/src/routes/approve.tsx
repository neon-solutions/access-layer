import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Schema } from "effect";
import { useState } from "react";

import { Code } from "@/components/bits.tsx";
import { PlainForm, text, TextField } from "@/components/form.tsx";
import { DurationField } from "@/components/grant-options.tsx";
import { Centered } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callApi } from "@/lib/api.ts";
import { messageOf } from "@/lib/format.ts";
import { claimQuery } from "@/lib/queries.ts";
import { requireUser } from "@/lib/session.ts";
import { useAction } from "@/lib/use-action.ts";

const Approve = () => {
  const { agent_id: agentId, code } = Route.useSearch();
  const { me } = Route.useRouteContext();
  const { data: claim } = useSuspenseQuery(claimQuery(agentId, code));
  const [answer, setAnswer] = useState<"approve" | "deny">();
  const [minutes, setMinutes] = useState<number | null>(null);
  const decide = useAction({
    inlineError: true,
    run: (payload: {
      readonly decision: "approve" | "deny";
      readonly name?: string;
      readonly expiresInMinutes?: number;
    }) =>
      callApi(({ agents }) =>
        agents.decideClaim({ params: { agentId }, payload: { code, ...payload } }),
      ),
    onDone: () => undefined,
  });
  if (answer && decide.isSuccess) {
    return answer === "approve" ? (
      <Centered
        title={`${claim.name} is connected`}
        description="Go back to where you started. The agent has no access until somebody grants it."
      >
        <Button
          size="lg"
          nativeButton={false}
          render={<Link to="/agents/$id" params={{ id: agentId }} />}
        >
          Open the agent
        </Button>
      </Centered>
    ) : (
      <Centered title="Denied" description={`${claim.name} cannot connect.`} />
    );
  }
  return (
    <Centered
      title={`Connect ${claim.name}?`}
      description={
        <>
          A program{claim.hostName ? ` on ${claim.hostName}` : ""} wants to become an agent of{" "}
          {me.organization?.name}, under your name. Continue only if you started this and see the
          code <Code>{code}</Code> there.
        </>
      }
    >
      {claim.capabilities.length > 0 ? (
        <div className="space-y-2 text-sm">
          <p className="text-muted-foreground">It will ask an administrator for this access:</p>
          <ul className="space-y-1.5">
            {claim.capabilities.map((capability) => (
              <li key={capability}>
                <Code>{capability}</Code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <PlainForm
        submit="Connect"
        pending={decide.isPending}
        error={decide.error}
        onSubmit={(data) => {
          setAnswer("approve");
          decide.mutate({
            decision: "approve",
            name: text(data, "name"),
            ...(minutes === null ? {} : { expiresInMinutes: minutes }),
          });
        }}
      >
        <TextField label="Name" name="name" required maxLength={80} defaultValue={claim.name} />
        <DurationField forever="Until deleted" value={minutes} onChange={setMinutes} />
      </PlainForm>
      <Button
        variant="ghost"
        disabled={decide.isPending}
        onClick={() => {
          setAnswer("deny");
          decide.mutate({ decision: "deny" });
        }}
      >
        Deny
      </Button>
    </Centered>
  );
};

export const Route = createFileRoute("/approve")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({ agent_id: Schema.String, code: Schema.String }),
  ),
  beforeLoad: async ({ context, location }) => ({
    me: await requireUser(context.queryClient, location.href),
  }),
  loaderDeps: ({ search }) => search,
  loader: ({ context, deps }) =>
    context.queryClient.ensureQueryData(claimQuery(deps.agent_id, deps.code)),
  errorComponent: ({ error }) => (
    <Centered
      title="This link does not work"
      description={`${messageOf(error)}. Links work for a few minutes. Start again in your terminal.`}
    />
  ),
  component: Approve,
});
