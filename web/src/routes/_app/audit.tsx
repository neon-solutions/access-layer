import type { AuditEntry } from "@server/api/schema.ts";
import { useInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Schema } from "effect";

import { Choice, Status, type Tone } from "@/components/bits.tsx";
import { Empty, Page } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callApi } from "@/lib/api.ts";
import { formatAbsolute } from "@/lib/format.ts";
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

const Entry = ({ entry }: { readonly entry: AuditEntry }) => {
  const [tone, label] = TONES[entry.outcome];
  return (
    <li>
      <details className="group py-2.5 text-sm">
        <summary className="grid cursor-pointer list-none grid-cols-[1fr_auto] items-baseline gap-x-4 gap-y-0.5 sm:grid-cols-[11rem_1fr_5rem]">
          <time
            dateTime={entry.at}
            className="order-2 text-right text-muted-foreground tabular-nums sm:order-none sm:text-left"
          >
            {formatAbsolute(entry.at)}
          </time>
          <span className="min-w-0">
            <span className="font-medium">{entry.actorName}</span>{" "}
            <span className="font-mono text-[0.8rem] text-muted-foreground group-hover:underline">
              {entry.action}
            </span>{" "}
            <span className="font-mono text-[0.8rem] break-all">{entry.target}</span>
          </span>
          <span className="order-3 col-span-2 sm:col-span-1">
            <Status tone={tone}>{label}</Status>
          </span>
        </summary>
        <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
          {JSON.stringify({ entry: entry.seq, ...Object(entry.detail), hash: entry.hash }, null, 2)}
        </pre>
      </details>
    </li>
  );
};

const Audit = () => {
  const { outcome = "", agent = "" } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { data: agents } = useSuspenseQuery(agentsQuery);
  const entries = useInfiniteQuery({
    queryKey: ["audit", outcome, agent],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      callApi(({ audit }) =>
        audit.list({
          query: {
            limit: PAGE,
            ...(pageParam === undefined ? {} : { before: pageParam }),
            ...(outcome === "" ? {} : { outcome }),
            ...(agent === "" ? {} : { actorId: agent }),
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
  const filter = (changes: { readonly outcome?: string; readonly agent?: string }) =>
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
        <div className="mb-4 flex flex-wrap gap-2">
          <Choice
            label="Agent"
            value={agent}
            onChange={(value) => filter({ agent: value })}
            options={[
              { value: "", label: "Everybody" },
              ...agents.map(({ id, name }) => ({ value: id, label: name })),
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
          <ul className="divide-y border-y">
            {all.map((entry) => (
              <Entry key={entry.seq} entry={entry} />
            ))}
          </ul>
        ) : null}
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
    }),
  ),
  loader: ({ context }) => context.queryClient.ensureQueryData(agentsQuery),
  component: Audit,
});
