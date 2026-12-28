import type { Project, Secret } from "@server/api/schema.ts";
import { useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { MoreHorizontalIcon, PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Code, Copy, Status, Time } from "@/components/bits.tsx";
import { FormDialog, text, TextField } from "@/components/form.tsx";
import { Empty, Page, Row, Rows, Section } from "@/components/page.tsx";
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
import { Input } from "@/components/ui/input";
import { callApi } from "@/lib/api.ts";
import { EXPIRING_SOON_MS, toSlug } from "@/lib/format.ts";
import { meQuery, projectsQuery, secretsQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const REVEAL_MS = 30_000;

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

const Revealed = ({
  secret,
  onClose,
}: {
  readonly secret: Secret;
  readonly onClose: () => void;
}) => {
  const [value, setValue] = useState<string>();
  const [error, setError] = useState<string>();
  const { project, name } = secret;
  useEffect(() => {
    callApi(({ vault }) => vault.revealSecret({ params: { project, name } })).then(
      (answer) => setValue(answer.value),
      (cause: Error) => setError(cause.message),
    );
    const timer = setTimeout(onClose, REVEAL_MS);
    return () => clearTimeout(timer);
  }, [project, name, onClose]);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {project}/{name}
          </DialogTitle>
        </DialogHeader>
        {error ? (
          <p className="text-destructive">{error}</p>
        ) : (
          <div className="flex min-w-0 items-start gap-2 rounded-lg bg-muted p-2 pl-3">
            <pre className="max-h-60 min-h-7 flex-1 overflow-auto py-1 font-mono text-[0.8rem] break-all whitespace-pre-wrap">
              {value}
            </pre>
            {value === undefined ? null : <Copy value={value} />}
          </div>
        )}
        <p className="text-muted-foreground">
          The audit log has an entry about this. The dialog closes after 30 seconds.
        </p>
      </DialogContent>
    </Dialog>
  );
};

const ProjectDialog = ({
  project,
  onClose,
}: {
  readonly project?: Project | undefined;
  readonly onClose: () => void;
}) => {
  const save = useAction({
    inlineError: true,
    run: (data: FormData) => {
      const payload = { name: text(data, "name"), note: text(data, "note") };
      return project
        ? callApi(({ vault }) => vault.updateProject({ params: { slug: project.slug }, payload }))
        : callApi(({ vault }) =>
            vault.createProject({ payload: { ...payload, slug: toSlug(payload.name) } }),
          );
    },
    onDone: onClose,
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={project ? project.name : "Add a project"}
      description="Projects group secrets. You can grant an agent one project."
      submit="Save"
      pending={save.isPending}
      error={save.error}
      onSubmit={save.mutate}
    >
      <TextField label="Name" name="name" required autoFocus defaultValue={project?.name} />
      <TextField label="Note" name="note" multiline defaultValue={project?.note} />
    </FormDialog>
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
  <Row className="items-start">
    <div className="min-w-0 flex-1 basis-64 space-y-0.5">
      <div className="flex min-h-7 flex-wrap items-center gap-2">
        <span className="font-mono text-[0.8rem] font-medium break-all">{secret.name}</span>
        {secret.tags.map((tag) => (
          <Badge key={tag} variant="secondary">
            {tag}
          </Badge>
        ))}
      </div>
      {secret.note ? (
        <p className="line-clamp-2 max-w-prose text-muted-foreground">{secret.note}</p>
      ) : null}
      {secret.usedBy.length > 0 ? (
        <p className="text-muted-foreground">Used by {secret.usedBy.join(", ")}</p>
      ) : null}
    </div>
    <div className="flex min-h-7 items-center gap-3 text-muted-foreground">
      {secret.expiresAt ? (
        <Expiry value={secret.expiresAt} />
      ) : (
        <span>
          Changed <Time value={secret.updatedAt} />
        </span>
      )}
      {isAdmin ? (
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
      ) : null}
    </div>
  </Row>
);

const matches = (secret: Secret, query: string) =>
  [secret.project, secret.name, secret.note, ...secret.tags]
    .join(" ")
    .toLowerCase()
    .includes(query.toLowerCase());

const Secrets = () => {
  const [{ data: me }, { data: projects }, { data: secrets }] = useSuspenseQueries({
    queries: [meQuery, projectsQuery, secretsQuery],
  });
  const [open, setOpen] = useState<Open>();
  const [revealed, setRevealed] = useState<Secret>();
  const [query, setQuery] = useState("");
  const [closeReveal] = useState(() => () => setRevealed(undefined));
  const close = () => setOpen(undefined);
  const isAdmin = me.organization?.role !== "member";
  const found = secrets.filter((secret) => matches(secret, query));
  const shown = projects.filter(
    ({ slug }) => query === "" || found.some((secret) => secret.project === slug),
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
            <Button onClick={() => setOpen({ type: "secret" })}>
              <PlusIcon /> Add secret
            </Button>
          </>
        ) : null
      }
    >
      {secrets.length > 5 ? (
        <Input
          type="search"
          aria-label="Search secrets"
          placeholder="Search by name, project, tag or note"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="max-w-sm"
        />
      ) : null}
      {shown.map((project) => {
        const mine = found.filter((secret) => secret.project === project.slug);
        return (
          <Section
            key={project.slug}
            title={
              <span className="flex items-center gap-2">
                {project.name}
                {project.slug === project.name ? null : <Code>{project.slug}</Code>}
              </span>
            }
            description={project.note}
            action={
              isAdmin ? (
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
              ) : null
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
                    onReveal={() => setRevealed(secret)}
                    onOpen={setOpen}
                  />
                ))}
              </Rows>
            )}
          </Section>
        );
      })}
      {shown.length === 0 ? (
        <Empty>{query === "" ? "There are no secrets yet." : `Nothing matches "${query}".`}</Empty>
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
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(projectsQuery),
      queryClient.ensureQueryData(secretsQuery),
    ]),
  component: Secrets,
});
