import type { Project, Secret } from "@server/api/schema.ts";
import { useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Schema } from "effect";
import { MoreHorizontalIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Choice, Code, Copy, Filter, Snippet, Status, Time } from "@/components/bits.tsx";
import { Empty, ItemRow, Page, Rows, Section } from "@/components/page.tsx";
import { ProjectDialog } from "@/components/project-dialog.tsx";
import { SecretDialog } from "@/components/secret-dialog.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { callApi } from "@/lib/api.ts";
import { EXPIRING_SOON_MS, includes, pageTitle } from "@/lib/format.ts";
import { meQuery, projectsQuery, secretsQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const REVEAL_MS = 30_000;
/** Not a possible name of a project. */
const EXPIRING = "?expiring";

type Open =
  | { readonly type: "secret"; readonly secret?: Secret; readonly project?: string }
  | { readonly type: "project"; readonly project?: Project }
  | { readonly type: "delete"; readonly secret: Secret }
  | { readonly type: "delete-project"; readonly project: Project };

const Expiry = ({ value }: { readonly value: string }) => {
  const left = Date.parse(value) - Date.now();
  if (left <= 0) return <Status tone="bad">Expired</Status>;
  return left < EXPIRING_SOON_MS ? (
    <Status tone="warn">
      Expires <Time value={value} />
    </Status>
  ) : (
    <span>
      Expires <Time value={value} />
    </span>
  );
};

interface RevealedSecret {
  readonly path: string;
  readonly value: string;
}

const Revealed = ({
  secret,
  onClose,
}: {
  readonly secret: RevealedSecret;
  readonly onClose: () => void;
}) => {
  useEffect(() => {
    const timer = setTimeout(onClose, REVEAL_MS);
    return () => clearTimeout(timer);
  }, [onClose]);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{secret.path}</DialogTitle>
        </DialogHeader>
        <Snippet label="Copy secret value" preClassName="max-h-60">
          {secret.value}
        </Snippet>
        <p className="text-muted-foreground">
          The audit log has an entry about this. The dialog closes after 30 seconds.
        </p>
      </DialogContent>
    </Dialog>
  );
};

const DeleteDialog = ({
  title,
  description,
  run,
  onClose,
}: {
  readonly title: string;
  readonly description: string;
  readonly run: () => Promise<unknown>;
  readonly onClose: () => void;
}) => {
  const remove = useAction({ run, onDone: onClose });
  return (
    <AlertDialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const SecretRow = ({
  secret,
  isAdmin,
  onReveal,
  onOpen,
}: {
  readonly secret: Secret;
  readonly isAdmin: boolean;
  readonly onReveal: () => void;
  readonly onOpen: (open: Open) => void;
}) => (
  <ItemRow
    meta={
      secret.expiresAt ? (
        <Expiry value={secret.expiresAt} />
      ) : (
        <span>
          Changed <Time value={secret.updatedAt} />
        </span>
      )
    }
    action={
      isAdmin ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${secret.name}`} />
            }
          >
            <MoreHorizontalIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onReveal}>Show the value</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onOpen({ type: "secret", secret })}>
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onClick={() => onOpen({ type: "delete", secret })}
            >
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null
    }
  >
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="inline-flex min-w-0 items-center gap-1">
        <code className="min-w-0 text-[0.8rem] font-medium wrap-anywhere">{secret.name}</code>
        <Copy
          value={`${secret.project}/${secret.name}`}
          label={`Copy secret path ${secret.project}/${secret.name}`}
        />
      </span>
      {secret.tags.map((tag) => (
        <Badge
          key={tag}
          variant="secondary"
          className="h-auto max-w-full rounded-lg wrap-anywhere whitespace-normal"
        >
          {tag}
        </Badge>
      ))}
    </div>
    {secret.note ? (
      <p className="line-clamp-2 max-w-prose wrap-anywhere text-muted-foreground">{secret.note}</p>
    ) : null}
    {secret.usedBy.length > 0 ? (
      <p className="text-muted-foreground">Used by {secret.usedBy.join(", ")}</p>
    ) : null}
  </ItemRow>
);

/** `LOG_2` before `LOG_10`. */
const byName = new Intl.Collator("en", { numeric: true });

const expiresSoon = ({ expiresAt }: Secret) =>
  expiresAt !== null && Date.parse(expiresAt) - Date.now() < EXPIRING_SOON_MS;

const Secrets = () => {
  const [{ data: me }, { data: projects }, { data: secrets }] = useSuspenseQueries({
    queries: [meQuery, projectsQuery, secretsQuery],
  });
  const [open, setOpen] = useState<Open>();
  const [revealed, setRevealed] = useState<RevealedSecret>();
  const [query, setQuery] = useState("");
  const [closeReveal] = useState(() => () => setRevealed(undefined));
  const reveal = useAction({
    run: async ({ project, name }: Secret) => {
      const { value } = await callApi(({ vault }) =>
        vault.revealSecret({ params: { project, name } }),
      );
      // Returning it would keep it in memory after the dialog closes.
      setRevealed({ path: `${project}/${name}`, value });
    },
  });
  const close = () => setOpen(undefined);
  const isAdmin = me.organization?.role !== "member";
  const { project = "", expiring = false } = Route.useSearch();
  // The selector shows one of them.
  const only = expiring ? "" : project;
  const navigate = useNavigate({ from: Route.fullPath });
  const narrow = (search: { readonly project?: string; readonly expiring?: true }) =>
    navigate({ search, replace: true });
  const found = secrets
    .filter(
      (secret) =>
        includes(query, secret.project, secret.name, secret.note, ...secret.tags) &&
        (!expiring || expiresSoon(secret)),
    )
    .toSorted((left, right) => byName.compare(left.name, right.name));
  const isNarrowed = query !== "" || expiring;
  const shown = projects.filter(
    ({ slug }) =>
      (only === "" || slug === only) &&
      (!isNarrowed || found.some((secret) => secret.project === slug)),
  );
  return (
    <Page
      title="Secrets"
      description="Values are encrypted. Agents get the ones you grant, and MCP servers use them in their headers."
      action={
        isAdmin ? (
          <>
            <Button variant="outline" onClick={() => setOpen({ type: "project" })}>
              Add project
            </Button>
            <Button
              onClick={() =>
                setOpen({
                  type: "secret",
                  ...(projects.some(({ slug }) => slug === only) ? { project: only } : {}),
                })
              }
            >
              <PlusIcon /> Add secret
            </Button>
          </>
        ) : null
      }
    >
      {secrets.length > 5 || isNarrowed || only !== "" ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_14rem]">
          <Filter label="Search by name, project, tag or note" value={query} onChange={setQuery} />
          <Choice
            label="Which secrets"
            className="w-full"
            value={expiring ? EXPIRING : only}
            onChange={(value) =>
              narrow(
                value === EXPIRING ? { expiring: true } : value === "" ? {} : { project: value },
              )
            }
            options={[
              { value: "", label: "All projects" },
              { value: EXPIRING, label: "Expired or expiring soon" },
              ...projects.map(({ slug, name }) => ({ value: slug, label: name })),
            ]}
          />
        </div>
      ) : null}
      {shown.map((project) => {
        const mine = found.filter((secret) => secret.project === project.slug);
        return (
          <Section
            key={project.slug}
            title={
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 wrap-anywhere">{project.name}</span>
                {project.slug === project.name ? null : <Code>{project.slug}</Code>}
              </span>
            }
            description={project.note}
            action={
              <div className="flex shrink-0 items-center gap-1">
                <Copy value={project.slug} label={`Copy project slug ${project.slug}`} />
                {isAdmin ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Actions for the project ${project.name}`}
                        />
                      }
                    >
                      <MoreHorizontalIcon />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onClick={() => setOpen({ type: "secret", project: project.slug })}
                      >
                        Add secret
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setOpen({ type: "project", project })}>
                        Edit project
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={project.secrets > 0}
                        onClick={() => setOpen({ type: "delete-project", project })}
                      >
                        Delete project
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </div>
            }
          >
            {mine.length === 0 ? (
              <Empty>No secrets in this project.</Empty>
            ) : (
              <Rows>
                {mine.map((secret) => (
                  <SecretRow
                    key={secret.id}
                    secret={secret}
                    isAdmin={isAdmin}
                    onReveal={() => reveal.mutate(secret)}
                    onOpen={setOpen}
                  />
                ))}
              </Rows>
            )}
          </Section>
        );
      })}
      {shown.length === 0 ? (
        <Empty>
          {query !== ""
            ? `Nothing matches "${query}".`
            : expiring
              ? "No secret expires within 14 days."
              : only === ""
                ? "There are no secrets yet."
                : "There is no such project."}
        </Empty>
      ) : null}

      {revealed ? <Revealed secret={revealed} onClose={closeReveal} /> : null}
      {open?.type === "secret" ? (
        <SecretDialog
          secret={open.secret}
          project={open.project}
          projects={projects}
          onClose={close}
        />
      ) : null}
      {open?.type === "project" ? <ProjectDialog project={open.project} onClose={close} /> : null}
      {open?.type === "delete" ? (
        <DeleteDialog
          title={`Delete ${open.secret.name}?`}
          description="Nobody can restore the value. Agents and servers that use it stop working."
          onClose={close}
          run={() =>
            callApi(({ vault }) =>
              vault.removeSecret({
                params: { project: open.secret.project, name: open.secret.name },
              }),
            )
          }
        />
      ) : null}
      {open?.type === "delete-project" ? (
        <DeleteDialog
          title={`Delete the project ${open.project.name}?`}
          description="It has no secrets."
          onClose={close}
          run={() =>
            callApi(({ vault }) => vault.removeProject({ params: { slug: open.project.slug } }))
          }
        />
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/secrets")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({
      project: Schema.optionalKey(Schema.String),
      expiring: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  head: () => pageTitle("Secrets"),
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(projectsQuery),
      queryClient.ensureQueryData(secretsQuery),
    ]),
  component: Secrets,
});
