import type { AuditEntry } from "@server/api/schema.ts";
import { useInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Schema } from "effect";

import { Choice, Disclosure, Snippet, Status, type Tone } from "@/components/bits.tsx";
import { Empty, Page } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { callApi } from "@/lib/api.ts";
import { formatDay, formatTime, pageTitle } from "@/lib/format.ts";
import { agentsQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const PAGE = 50;

const OUTCOMES = [
  { value: "", label: "Every outcome" },
  { value: "ok", label: "Done" },
  { value: "denied", label: "Denied" },
  { value: "error", label: "Failed" },
  { value: "pending", label: "Waited for approval" },
] as const;

const TONES: Readonly<Record<AuditEntry["outcome"], readonly [Tone, string]>> = {
  ok: ["good", "Done"],
  denied: ["bad", "Denied"],
  error: ["bad", "Failed"],
  pending: ["warn", "Waited"],
};

/** What people look for among many reads and calls. */
const ACTIONS = [
  "tool.call",
  "secret.read",
  "secret.reveal",
  "secret.create",
  "secret.update",
  "secret.delete",
  "access.request",
  "access.approve",
  "access.deny",
  "approval.request",
  "approval.approve",
  "approval.deny",
  "grant.create",
  "grant.revoke",
  "agent.grant",
  "agent.create",
  "agent.revoke",
  "token.create",
  "token.revoke",
  "server.update",
  "member.join",
] as const;

const Entry = ({ entry }: { readonly entry: AuditEntry }) => {
  const [tone, label] = TONES[entry.outcome];
  return (
    <li>
      <details className="group py-2.5 text-sm">
        <summary className="grid cursor-pointer list-none grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 sm:grid-cols-[5rem_minmax(0,1fr)_5rem_auto] [&::-webkit-details-marker]:hidden">
          <time
            dateTime={entry.at}
            className="col-start-1 row-start-2 text-muted-foreground tabular-nums sm:row-start-1"
          >
            {formatTime(entry.at)}
          </time>
          <span className="col-span-2 col-start-1 row-start-1 min-w-0 sm:col-span-1 sm:col-start-2">
            <span className="font-medium">{entry.actorName}</span>{" "}
            <span className="font-mono text-[0.8rem] text-muted-foreground group-hover:underline">
              {entry.action}
            </span>{" "}
            <span className="font-mono text-[0.8rem] wrap-anywhere max-sm:block">
              {entry.target}
            </span>
          </span>
          <span className="col-start-2 row-start-2 sm:col-start-3 sm:row-start-1">
            <Status tone={tone}>{label}</Status>
          </span>
          <span className="col-start-3 row-start-1 sm:col-start-4">
            <Disclosure />
          </span>
        </summary>
        <Snippet
          label={`Copy details of audit entry ${entry.seq}`}
          className="mt-2"
          preClassName="max-h-96 text-xs"
        >
          {JSON.stringify(
            { entry: entry.seq, at: entry.at, ...Object(entry.detail), hash: entry.hash },
            null,
            2,
          )}
        </Snippet>
      </details>
    </li>
  );
};

/** The entries of each day, in the time zone of the browser. */
const byDay = (entries: ReadonlyArray<AuditEntry>) => {
  const days: Array<{ readonly day: string; readonly entries: Array<AuditEntry> }> = [];
  for (const entry of entries) {
    const day = formatDay(entry.at);
    const last = days.at(-1);
    if (last?.day === day) last.entries.push(entry);
    else days.push({ day, entries: [entry] });
  }
  return days;
};

const Audit = () => {
  const { outcome = "", agent = "", action = "" } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { data: agents } = useSuspenseQuery(agentsQuery);
  const entries = useInfiniteQuery({
    queryKey: ["audit", outcome, agent, action],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      callApi(({ audit }) =>
        audit.list({
          query: {
            limit: PAGE,
            ...(pageParam === undefined ? {} : { before: pageParam }),
            ...(outcome === "" ? {} : { outcome }),
            ...(agent === "" ? {} : { actorId: agent }),
            ...(action === "" ? {} : { action }),
          },
        }),
      ),
    getNextPageParam: (last) => (last.length < PAGE ? undefined : last.at(-1)?.seq),
  });
  const verify = useAction({
    run: () => callApi(({ audit }) => audit.verify()),
    done: ({ valid, entries: count, brokenAt }) =>
      valid
        ? `All ${count} entries are unchanged`
        : `Somebody changed the log at entry ${brokenAt}`,
  });
  const all = entries.data?.pages.flat() ?? [];
  const filter = (changes: {
    readonly outcome?: string;
    readonly agent?: string;
    readonly action?: string;
  }) =>
    navigate({
      search: (previous) =>
        Object.fromEntries(
          Object.entries({ ...previous, ...changes }).filter(([, value]) => value !== ""),
        ),
    });
  return (
    <Page
      title="Audit log"
      description="Every sign-in to a server, change, read and call. Each entry contains a hash of the one before it."
      action={
        <Button variant="outline" disabled={verify.isPending} onClick={() => verify.mutate()}>
          Verify the log
        </Button>
      }
    >
      <div>
        <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-3 [&>button]:w-full">
          <Choice
            label="Agent"
            value={agent}
            onChange={(value) => filter({ agent: value })}
            options={[
              { value: "", label: "Everybody" },
              ...agents.map(({ id, name }) => ({ value: id, label: name })),
              // The address can have somebody who is not in the list.
              ...(agent === "" || agents.some(({ id }) => id === agent)
                ? []
                : [{ value: agent, label: agent }]),
            ]}
          />
          <Choice
            label="Action"
            value={action}
            onChange={(value) => filter({ action: value })}
            options={[
              { value: "", label: "Every action" },
              // The address can have an action that is not in the list.
              ...[...new Set([...ACTIONS, ...(action === "" ? [] : [action])])].map((value) => ({
                value,
                label: value,
              })),
            ]}
          />
          <Choice
            label="Outcome"
            value={OUTCOMES.find(({ value }) => value === outcome)?.value ?? ""}
            onChange={(value) => filter({ outcome: value })}
            options={OUTCOMES}
          />
        </div>
        {entries.error ? <p className="text-sm text-destructive">{entries.error.message}</p> : null}
        {entries.isSuccess && all.length === 0 ? <Empty>No entry matches.</Empty> : null}
        {all.length > 0 ? (
          <div className="space-y-8">
            {byDay(all).map(({ day, entries: ofDay }) => (
              <section key={day}>
                <h2 className="mb-2 text-sm font-medium">{day}</h2>
                <ul className="divide-y border-y">
                  {ofDay.map((entry) => (
                    <Entry key={entry.seq} entry={entry} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ) : null}
        {entries.isPending ? <Skeleton className="h-60 w-full" aria-label="Loading" /> : null}
        {entries.hasNextPage ? (
          <Button
            variant="outline"
            className="mt-4"
            disabled={entries.isFetchingNextPage}
            onClick={() => entries.fetchNextPage()}
          >
            Load older entries
          </Button>
        ) : null}
      </div>
    </Page>
  );
};

export const Route = createFileRoute("/_app/audit")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({
      outcome: Schema.optionalKey(Schema.String),
      agent: Schema.optionalKey(Schema.String),
      action: Schema.optionalKey(Schema.String),
    }),
  ),
  head: () => pageTitle("Audit log"),
  loader: ({ context }) => context.queryClient.ensureQueryData(agentsQuery),
  component: Audit,
});
