import type { AccessRequest } from "@server/api/schema.ts";
import { useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";

import { ApprovalButtons, ApprovalCall, ApprovalStatus } from "@/components/approval.tsx";
import { Code, Time } from "@/components/bits.tsx";
import { FormDialog } from "@/components/form.tsx";
import { GrantOptionFields, type GrantOptions } from "@/components/grant-options.tsx";
import { Empty, Page, Row, Rows, Section } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callApi } from "@/lib/api.ts";
import { formatMinutes, limitsText } from "@/lib/format.ts";
import { approvalsQuery, passkeysQuery, requestsQuery, setupQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const RequestRow = ({ request }: { readonly request: AccessRequest }) => {
  const [granting, setGranting] = useState(false);
  const [options, setOptions] = useState<GrantOptions>({
    approval: "auto",
    minutes: request.expiresInMinutes,
  });
  const params = { id: request.id };
  const grant = useAction({
    inlineError: true,
    run: () =>
      callApi(({ access }) =>
        access.decideRequest({
          params,
          payload: {
            decision: "approve",
            approval: options.approval,
            expiresInMinutes: options.minutes,
          },
        }),
      ),
    done: `Granted ${request.capability}`,
    onDone: () => setGranting(false),
  });
  const deny = useAction({
    run: () =>
      callApi(({ access }) => access.decideRequest({ params, payload: { decision: "deny" } })),
    done: "Denied",
  });
  return (
    <Row className="items-start py-4">
      <div className="min-w-0 flex-1 basis-72 space-y-1">
        <p>
          <span className="font-medium">{request.agentName}</span> asks for{" "}
          <Code>{request.capability}</Code>
          {request.expiresInMinutes === null
            ? null
            : ` for ${formatMinutes(request.expiresInMinutes)}`}
        </p>
        {request.constraints ? (
          <p className="font-mono text-xs break-all whitespace-pre-wrap text-muted-foreground">
            {limitsText(request.constraints)}
          </p>
        ) : null}
        <p className="max-w-prose text-muted-foreground">
          {request.reason ? `${request.reason} · ` : ""}
          <Time value={request.createdAt} />
        </p>
      </div>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => setGranting(true)}>
          Grant
        </Button>
        <Button size="sm" variant="ghost" disabled={deny.isPending} onClick={() => deny.mutate()}>
          Deny
        </Button>
      </div>
      {granting ? (
        <FormDialog
          open
          onOpenChange={setGranting}
          title={`Grant access to ${request.agentName}`}
          description={request.capability}
          submit="Grant"
          pending={grant.isPending}
          error={grant.error}
          onSubmit={() => grant.mutate()}
        >
          <GrantOptionFields
            value={options}
            onChange={setOptions}
            asked={request.expiresInMinutes}
          />
        </FormDialog>
      ) : null}
    </Row>
  );
};

const Approvals = () => {
  const [{ data: approvals }, { data: requests }, { data: passkeys }, { data: server }] =
    useSuspenseQueries({
      queries: [approvalsQuery("all"), requestsQuery, passkeysQuery, setupQuery],
    });
  const pending = approvals.filter(({ status }) => status === "pending");
  const answered = approvals.filter(({ status }) => status !== "pending");
  return (
    <Page
      title="Approvals"
      description={
        <>
          Calls that need a person each time, and agents that ask for more access.
          {server.passkeys && passkeys.length === 0 ? (
            <>
              {" "}
              <Link to="/account" className="underline underline-offset-4 hover:text-foreground">
                Add a passkey
              </Link>{" "}
              so that an agent in your browser cannot answer for you.
            </>
          ) : null}
        </>
      }
    >
      <Section title="Calls">
        {pending.length === 0 ? (
          <Empty>No call waits for an answer.</Empty>
        ) : (
          <ul className="divide-y border-y">
            {pending.map((approval) => (
              <li key={approval.id} className="space-y-3 py-4 text-sm">
                <ApprovalCall approval={approval} />
                <ApprovalButtons approval={approval} />
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Access requests">
        {requests.length === 0 ? (
          <Empty>No agent asks for more access.</Empty>
        ) : (
          <Rows>
            {requests.map((request) => (
              <RequestRow key={request.id} request={request} />
            ))}
          </Rows>
        )}
      </Section>
      {answered.length > 0 ? (
        <Section title="Answered calls">
          <Rows>
            {answered.map((approval) => (
              <Row key={approval.id}>
                <Link
                  to="/approvals/$id"
                  params={{ id: approval.id }}
                  className="group flex w-full flex-wrap items-center gap-x-4 gap-y-1"
                >
                  <span className="min-w-0 flex-1 basis-56">
                    <span className="font-mono text-[0.8rem] break-all group-hover:underline">
                      {approval.capability}
                    </span>
                    <span className="block text-muted-foreground">{approval.agentName}</span>
                  </span>
                  <span className="w-44">
                    <ApprovalStatus status={approval.status} />
                  </span>
                  <span className="w-28 text-muted-foreground">
                    <Time value={approval.decidedAt ?? approval.createdAt} />
                  </span>
                </Link>
              </Row>
            ))}
          </Rows>
        </Section>
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/approvals/")({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(approvalsQuery("all")),
      queryClient.ensureQueryData(requestsQuery),
      queryClient.ensureQueryData(passkeysQuery),
      queryClient.ensureQueryData(setupQuery),
    ]),
  component: Approvals,
});
