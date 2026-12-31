import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link, type LinkProps } from "@tanstack/react-router";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Status, type Tone } from "@/components/bits.tsx";
import { Page, Row, Rows, Section } from "@/components/page.tsx";
import { pageTitle, plural } from "@/lib/format.ts";
import { meQuery, overviewQuery } from "@/lib/queries.ts";

const Step = ({
  done,
  to,
  title,
  children,
}: {
  readonly done: boolean;
  readonly to: LinkProps["to"];
  readonly title: string;
  readonly children: ReactNode;
}) => (
  <li>
    <Link to={to} className="group flex items-start gap-3 py-3 text-sm">
      <span
        className={`mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border ${done ? "border-transparent bg-foreground text-background" : ""}`}
      >
        {done ? <CheckIcon className="size-3" aria-label="Done" /> : null}
      </span>
      <span className="flex-1">
        <span className={done ? "text-muted-foreground" : "font-medium"}>{title}</span>
        {done ? null : <span className="block text-muted-foreground">{children}</span>}
      </span>
      <ChevronRightIcon
        className="mt-0.5 size-4 text-muted-foreground group-hover:text-foreground"
        aria-hidden="true"
      />
    </Link>
  </li>
);

const Attention = ({
  tone,
  children,
  ...link
}: {
  readonly tone: Tone;
  readonly children: ReactNode;
} & Pick<LinkProps, "to" | "search">) => (
  <Row>
    <Link {...link} className="flex w-full items-center justify-between gap-4 hover:underline">
      <Status tone={tone}>{children}</Status>
      <ChevronRightIcon className="size-4 text-muted-foreground" aria-hidden="true" />
    </Link>
  </Row>
);

const Overview = () => {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data } = useSuspenseQuery(overviewQuery);
  const isAdmin = me.organization?.role !== "member";
  const isReady = data.agentHasConnected && (!isAdmin || data.secrets + data.servers > 0);
  const waiting = data.pendingApprovals + data.pendingRequests;
  const needsAttention =
    (isAdmin && waiting > 0) || data.serversNeedingAttention > 0 || data.secretsExpiring > 0;
  const facts = [
    { label: "Secrets", value: data.secrets, to: "/secrets" },
    { label: "MCP servers", value: data.servers, to: "/servers" },
    { label: "Agents", value: data.agents, to: "/agents" },
    { label: "Calls in 24 hours", value: data.callsLastDay, to: isAdmin ? "/audit" : undefined },
  ] as const;
  return (
    <Page title={isReady ? "Overview" : `Welcome, ${me.name}`}>
      {isReady ? null : (
        <Section title="Get your first agent connected">
          <ol className="divide-y border-y">
            {isAdmin ? (
              <>
                <Step done={data.secrets > 0} to="/secrets" title="Store a secret">
                  An API key that a server or an agent needs. Values are encrypted.
                </Step>
                <Step done={data.servers > 0} to="/servers" title="Add an MCP server">
                  access-layer signs in to it, keeps the sign-in alive and passes its tools on.
                </Step>
              </>
            ) : null}
            {isAdmin ? (
              <Step done={data.agents > 0} to="/agents" title="Create an agent">
                Then grant it the secrets it may read and the tools it may call.
              </Step>
            ) : (
              <Step done={data.agents > 0} to="/agents" title="Create an agent">
                It asks for the access that it needs, and an administrator answers.
              </Step>
            )}
            <Step done={data.agentHasConnected} to="/agents" title="Connect the agent">
              Add one address to Claude, Cursor or Codex, or sign in from the command line.
            </Step>
            {isAdmin ? (
              <Step done={data.members > 1} to="/team" title="Invite your team">
                Members connect their own agents. Admins grant access and answer approvals.
              </Step>
            ) : null}
          </ol>
        </Section>
      )}
      {needsAttention ? (
        <Section title="Needs attention">
          <Rows>
            {isAdmin && waiting > 0 ? (
              <Attention tone="warn" to="/approvals">
                {plural(waiting, "request")} from agents {waiting === 1 ? "waits" : "wait"} for an
                answer
              </Attention>
            ) : null}
            {data.serversNeedingAttention > 0 ? (
              <Attention tone="bad" to="/servers">
                {plural(data.serversNeedingAttention, "MCP server")}{" "}
                {data.serversNeedingAttention === 1 ? "does" : "do"} not work
              </Attention>
            ) : null}
            {data.secretsExpiring > 0 ? (
              <Attention tone="warn" to="/secrets" search={{ expiring: true }}>
                {plural(data.secretsExpiring, "secret")} expired or{" "}
                {data.secretsExpiring === 1 ? "expires" : "expire"} within 14 days
              </Attention>
            ) : null}
          </Rows>
        </Section>
      ) : null}
      {isReady ? (
        <dl className="grid grid-cols-2 gap-6 sm:grid-cols-4">
          {facts.map(({ label, value, to }) => (
            <div key={label} className="group relative">
              <dt className="text-sm text-muted-foreground group-hover:has-[a]:underline">
                {to ? (
                  <Link to={to} className="after:absolute after:inset-0">
                    {label}
                  </Link>
                ) : (
                  label
                )}
              </dt>
              <dd className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/")({
  head: () => pageTitle("Overview"),
  loader: ({ context }) => context.queryClient.ensureQueryData(overviewQuery),
  component: Overview,
});
