import type { AccessRequest } from "@server/api/schema.ts";
import { useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";

import { ApprovalButtons, ApprovalCall, ApprovalStatus } from "@/components/approval.tsx";
import { Capability, Copy, Time } from "@/components/bits.tsx";
import { FormDialog } from "@/components/form.tsx";
import { GrantOptionFields, type GrantOptions } from "@/components/grant-options.tsx";
import { Empty, LinkRow, Page, Row, Rows, Section } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callApi } from "@/lib/api.ts";
import { formatMinutes, limitsText, pageTitle } from "@/lib/format.ts";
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
          <span className="font-medium">{request.agentName}</span> requests access
          {request.expiresInMinutes === null
            ? null
            : ` for ${formatMinutes(request.expiresInMinutes)}`}
        </p>
        <Capability value={request.capability} />
        {request.constraints ? (
          <div className="flex items-start gap-2">
            <code className="min-w-0 py-1 text-xs whitespace-pre-wrap text-muted-foreground">
              {limitsText(request.constraints)}
            </code>
            <Copy label="Copy requested limits" value={limitsText(request.constraints)} />
          </div>
        ) : null}
        <p className="max-w-prose text-muted-foreground">
          {request.reason ? `${request.reason} · ` : ""}
          <Time value={request.createdAt} />
        </p>
      </div>
      <div className="flex gap-2">
        <Button onClick={() => setGranting(true)}>Grant</Button>
        <Button variant="ghost" disabled={deny.isPending} onClick={() => deny.mutate()}>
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
              and your device asks you to confirm each approval.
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
              <LinkRow
                key={approval.id}
                to="/approvals/$id"
                params={{ id: approval.id }}
                title={
                  <span className="font-mono text-[0.8rem] font-normal break-all">
                    {approval.capability}
                  </span>
                }
                description={approval.agentName}
                meta={
                  <>
                    <span className="text-foreground sm:w-40">
                      <ApprovalStatus status={approval.status} />
                    </span>
                    <span className="sm:w-28 sm:text-right">
                      <Time value={approval.decidedAt ?? approval.createdAt} />
                    </span>
                  </>
                }
              />
            ))}
          </Rows>
        </Section>
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/approvals/")({
  head: () => pageTitle("Approvals"),
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(approvalsQuery("all")),
      queryClient.ensureQueryData(requestsQuery),
      queryClient.ensureQueryData(passkeysQuery),
      queryClient.ensureQueryData(setupQuery),
    ]),
  component: Approvals,
});
