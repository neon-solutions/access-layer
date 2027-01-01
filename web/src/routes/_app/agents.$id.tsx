import type { Grant } from "@server/api/schema.ts";
import { useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { Suspense, useState } from "react";

import { Capability, Snippet, Status, Time, type Tone } from "@/components/bits.tsx";
import { ConnectAgent } from "@/components/connect-agent.tsx";
import { ConfirmButton, FormDialog, text, TextField } from "@/components/form.tsx";
import { GrantDialog } from "@/components/grant-dialog.tsx";
import { Empty, ItemRow, Page, Row, Rows, Section } from "@/components/page.tsx";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { callApi } from "@/lib/api.ts";
import { formatRelative, limitsText, pageTitle } from "@/lib/format.ts";
import { agentQuery, meQuery, projectsQuery, secretsQuery, serversQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const TONES: Readonly<Record<Grant["status"], Tone>> = {
  active: "good",
  pending: "warn",
  expired: "off",
  denied: "off",
  revoked: "off",
};

const LABELS: Readonly<Record<Grant["status"], string>> = {
  active: "Active",
  pending: "Requested",
  expired: "Expired",
  denied: "Denied",
  // Also for one that a newer one replaced.
  revoked: "Ended",
};

const GrantRow = ({
  grant,
  agentId,
  agentName,
  isAdmin,
}: {
  readonly grant: Grant;
  readonly agentId: string;
  readonly agentName: string;
  readonly isAdmin: boolean;
}) => {
  const revoke = useAction({
    run: () =>
      callApi(({ agents }) => agents.revokeGrant({ params: { id: agentId, grantId: grant.id } })),
    done: ({ stillAllowedBy }) =>
      stillAllowedBy.length > 0
        ? `Revoked. ${stillAllowedBy.join(", ")} still allows it.`
        : "Revoked",
  });
  return (
    <ItemRow
      meta={
        grant.status !== "active" ? (
          <Status tone={TONES[grant.status]}>{LABELS[grant.status]}</Status>
        ) : grant.expiresAt ? (
          <>
            Ends <Time value={grant.expiresAt} />
          </>
        ) : null
      }
      action={
        isAdmin && grant.status === "active" ? (
          <ConfirmButton
            label="Revoke"
            title={`Revoke ${grant.capability}?`}
            description={`This removes the grant right away. Other grants of ${agentName} can still allow the same access.`}
            pending={revoke.isPending}
            onConfirm={() => revoke.mutate()}
          />
        ) : isAdmin && grant.status === "pending" ? (
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={<Link to="/approvals" />}
          >
            Answer
          </Button>
        ) : null
      }
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Capability value={grant.capability} />
        {grant.approval === "required" ? <Badge variant="secondary">Asks each time</Badge> : null}
      </div>
      {grant.constraints ? (
        <p className="font-mono text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground">
          {limitsText(grant.constraints)}
        </p>
      ) : null}
      {grant.reason ? <p className="wrap-anywhere text-muted-foreground">{grant.reason}</p> : null}
    </ItemRow>
  );
};

const KINDS = [
  { prefix: "tools.", label: "Call tools" },
  { prefix: "secrets.read.", label: "Read secrets" },
  { prefix: "secrets.write.", label: "Change secrets" },
  { prefix: "agents.", label: "Give access to other agents" },
] as const;

const Agent = () => {
  const { id } = Route.useParams();
  const [{ data: me }, { data: agent }] = useSuspenseQueries({
    queries: [meQuery, agentQuery(id)],
  });
  const navigate = useNavigate();
  const [open, setOpen] = useState<"grant" | "token" | "edit">();
  const [showsOld, setShowsOld] = useState(false);
  const [token, setToken] = useState<string>();
  const isAdmin = me.organization?.role !== "member";
  const params = { id };
  const close = () => setOpen(undefined);

  const createToken = useAction({
    inlineError: true,
    run: (data: FormData) => {
      const days = text(data, "days");
      return callApi(({ agents }) =>
        agents.createToken({
          params,
          payload: {
            name: text(data, "name"),
            ...(days === "" ? {} : { expiresInDays: Number(days) }),
          },
        }),
      );
    },
    onDone: (created) => {
      close();
      setToken(created.token);
    },
  });
  const revokeToken = useAction({
    run: (tokenId: string) =>
      callApi(({ agents }) => agents.revokeToken({ params: { id, tokenId } })),
    done: "Revoked the token",
  });
  const update = useAction({
    inlineError: true,
    run: (data: FormData) =>
      callApi(({ agents }) =>
        agents.update({
          params,
          payload: { name: text(data, "name"), description: text(data, "description") },
        }),
      ),
    onDone: close,
  });
  const remove = useAction({
    run: () => callApi(({ agents }) => agents.remove({ params })),
    done: `Deleted ${agent.name}`,
    onDone: () => navigate({ to: "/agents" }),
    remove: agentQuery(id).queryKey,
  });

  const current = agent.grants.filter(({ status }) => status === "active" || status === "pending");
  const old = agent.grants.filter((grant) => !current.includes(grant));
  const sorted = current.toSorted((left, right) => left.capability.localeCompare(right.capability));
  const shown = showsOld ? [...sorted, ...old] : sorted;
  return (
    <Page
      title={agent.name}
      back={{ to: "/agents", label: "Agents" }}
      description={[
        agent.ownerName && `Belongs to ${agent.ownerName}`,
        agent.expiresAt && `Expires ${formatRelative(agent.expiresAt)}`,
        agent.description,
      ]
        .filter(Boolean)
        .join(" · ")}
      action={
        <Button variant="outline" onClick={() => setOpen("edit")}>
          Edit
        </Button>
      }
    >
      <Section
        title="Access"
        action={
          isAdmin ? (
            <Button size="sm" onClick={() => setOpen("grant")}>
              <PlusIcon /> Grant access
            </Button>
          ) : null
        }
      >
        {shown.length === 0 ? (
          <Empty>
            {isAdmin
              ? "This agent may not use anything yet."
              : "This agent may not use anything yet. It can ask an administrator with the tool request_access."}
          </Empty>
        ) : (
          <div className="space-y-6">
            {KINDS.map(({ prefix, label }) => {
              const grants = shown.filter(({ capability }) => capability.startsWith(prefix));
              return grants.length === 0 ? null : (
                <div key={prefix}>
                  <h3 className="mb-2 text-sm text-muted-foreground">{label}</h3>
                  <Rows>
                    {grants.map((grant) => (
                      <GrantRow
                        key={grant.id}
                        grant={grant}
                        agentId={id}
                        agentName={agent.name}
                        isAdmin={isAdmin}
                      />
                    ))}
                  </Rows>
                </div>
              );
            })}
          </div>
        )}
        {old.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="mt-2 -ml-2.5 text-muted-foreground"
            onClick={() => setShowsOld(!showsOld)}
          >
            {showsOld ? "Hide former access" : `Show former access (${old.length})`}
          </Button>
        ) : null}
      </Section>

      {agent.keypair ? null : (
        <Section title="Connect">
          <ConnectAgent />
        </Section>
      )}

      {agent.keypair ? (
        <Section title="Sign-in">
          <Empty>
            This agent signs its requests with a key pair that never leaves its machine. Delete the
            agent to end its access.
          </Empty>
        </Section>
      ) : (
        <Section
          title="Tokens"
          description="For programs and clients that cannot sign in through the browser."
          action={
            <Button variant="outline" size="sm" onClick={() => setOpen("token")}>
              Create token
            </Button>
          }
        >
          {agent.tokens.length === 0 ? (
            <Empty>There are no tokens.</Empty>
          ) : (
            <Rows>
              {agent.tokens.map((item) => {
                const [end] = [item.expiresAt, agent.expiresAt].filter((at) => at !== null).sort();
                return (
                  <Row key={item.id} className="items-start">
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      <span className="font-medium">{item.name}</span>{" "}
                      <span className="font-mono text-xs text-muted-foreground">
                        {item.prefix}…
                      </span>
                      <span className="block text-muted-foreground">
                        {end ? (
                          <>
                            Expires <Time value={end} />
                          </>
                        ) : (
                          "Does not expire"
                        )}
                        {" · "}
                        {item.lastUsedAt ? (
                          <>
                            Used <Time value={item.lastUsedAt} />
                          </>
                        ) : (
                          "Never used"
                        )}
                      </span>
                    </span>
                    <ConfirmButton
                      label="Revoke"
                      title={`Revoke ${item.name}?`}
                      description="Whatever uses this token loses access right away."
                      pending={revokeToken.isPending}
                      onConfirm={() => revokeToken.mutate(item.id)}
                    />
                  </Row>
                );
              })}
            </Rows>
          )}
        </Section>
      )}

      <ConfirmButton
        label="Delete agent"
        title={`Delete ${agent.name}?`}
        description="It loses its access and its tokens right away. The audit log keeps what it did."
        onConfirm={() => remove.mutate()}
      />

      {open === "grant" ? (
        <Suspense>
          <GrantDialog agent={agent} onClose={close} />
        </Suspense>
      ) : null}
      {open === "token" ? (
        <FormDialog
          open
          onOpenChange={close}
          title="Create a token"
          submit="Create token"
          pending={createToken.isPending}
          error={createToken.error}
          onSubmit={createToken.mutate}
        >
          <TextField label="Name" name="name" required autoFocus placeholder="CI" maxLength={80} />
          <TextField
            label="Days until it expires"
            name="days"
            pattern="[0-9]{1,4}"
            title="A number of days"
            defaultValue="90"
            hint="Leave it empty for a token without an end."
          />
        </FormDialog>
      ) : null}
      {open === "edit" ? (
        <FormDialog
          open
          onOpenChange={close}
          title={agent.name}
          submit="Save"
          pending={update.isPending}
          error={update.error}
          onSubmit={update.mutate}
        >
          <TextField label="Name" name="name" required maxLength={80} defaultValue={agent.name} />
          <TextField
            label="Description"
            name="description"
            maxLength={1000}
            defaultValue={agent.description}
          />
        </FormDialog>
      ) : null}
      {token ? (
        <Dialog open onOpenChange={() => setToken(undefined)}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Copy the token now</DialogTitle>
              <DialogDescription>
                It appears only once. MCP clients send it as a bearer token to{" "}
                {window.location.origin}/mcp. For the command line, set ACCESS_LAYER_TOKEN to it and
                ACCESS_LAYER_URL to {window.location.origin}.
              </DialogDescription>
            </DialogHeader>
            <Snippet label="Copy agent token">{token}</Snippet>
          </DialogContent>
        </Dialog>
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/agents/$id")({
  loader: async ({ context: { queryClient }, params }) => {
    // The grant dialog needs these.
    void queryClient.prefetchQuery(serversQuery);
    void queryClient.prefetchQuery(projectsQuery);
    void queryClient.prefetchQuery(secretsQuery);
    return queryClient.ensureQueryData(agentQuery(params.id));
  },
  head: ({ loaderData }) => pageTitle(loaderData?.name),
  component: Agent,
});
