import type { Project, Secret } from "@server/api/schema.ts";
import { cn } from "cn";
import { useId, useState } from "react";

import { Choice } from "@/components/bits.tsx";
import { FormDialog, text, TextField } from "@/components/form.tsx";
import { ProjectDialog } from "@/components/project-dialog.tsx";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { callApi } from "@/lib/api.ts";
import { useAction } from "@/lib/use-action.ts";

/** `2027-01-31T09:00` in the time zone of the browser. */
const toLocalInput = (iso: string) => {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

export const SecretDialog = ({
  secret,
  projects,
  project: initialProject,
  onClose,
}: {
  /** Changes this secret, or creates one. */
  readonly secret?: Secret | undefined;
  readonly projects: ReadonlyArray<Project>;
  readonly project?: string | undefined;
  readonly onClose: () => void;
}) => {
  const [project, setProject] = useState(initialProject ?? "default");
  const [added, setAdded] = useState<ReadonlyArray<Project>>([]);
  const names = new Map(
    // The server creates `default` with its first secret, and loading `projects` again can fail.
    [{ slug: "default", name: "Default" }, ...added, ...projects].map(({ slug, name }) => [
      slug,
      name,
    ]),
  );
  const isShared = (label: string) =>
    [...names.values()].filter((name) => name === label).length > 1;
  const [isAddingProject, setIsAddingProject] = useState(false);
  const valueId = useId();
  const [isVisible, setIsVisible] = useState(false);
  const [hasBlankEnd, setHasBlankEnd] = useState(false);
  const save = useAction({
    inlineError: true,
    run: async (data: FormData) => {
      const value = data.get("value");
      const expires = text(data, "expires");
      const details = {
        note: text(data, "note"),
        tags: text(data, "tags")
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean),
        expiresAt: expires === "" ? null : new Date(expires).toISOString(),
      };
      return callApi(({ vault }) =>
        secret
          ? vault.updateSecret({
              params: { project: secret.project, name: secret.name },
              payload: { ...details, ...(value ? { value: String(value) } : {}) },
            })
          : vault.createSecret({
              payload: { ...details, project, name: text(data, "name"), value: String(value) },
            }),
      );
    },
    done: ({ name }) => `Saved ${name}`,
    onDone: onClose,
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={secret ? `${secret.project}/${secret.name}` : "Add a secret"}
      submit="Save"
      pending={save.isPending}
      error={save.error}
      onSubmit={save.mutate}
    >
      {secret ? null : (
        <>
          <TextField
            label="Name"
            name="name"
            required
            autoFocus
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
            placeholder="STRIPE_API_KEY"
            pattern="[A-Za-z_][A-Za-z0-9_]*"
            title="Letters, digits and underscores"
          />
          <Field>
            <div className="flex items-center justify-between">
              <FieldLabel htmlFor="project">Project</FieldLabel>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="-my-1 text-muted-foreground max-md:h-9 max-md:px-3 max-md:text-sm"
                onClick={() => setIsAddingProject(true)}
              >
                New project
              </Button>
            </div>
            <Choice
              id="project"
              value={project}
              onChange={setProject}
              options={[...names].map(([value, label]) => ({
                value,
                label: isShared(label) ? `${label} (${value})` : label,
              }))}
            />
          </Field>
          {isAddingProject ? (
            <ProjectDialog
              onSaved={(saved) => {
                setAdded([...added, saved]);
                setProject(saved.slug);
              }}
              onClose={() => setIsAddingProject(false)}
            />
          ) : null}
        </>
      )}
      <Field>
        <div className="flex items-center justify-between">
          <FieldLabel htmlFor={valueId}>{secret ? "New value" : "Value"}</FieldLabel>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-my-1 text-muted-foreground max-md:h-9 max-md:px-3 max-md:text-sm"
            aria-pressed={isVisible}
            onClick={() => setIsVisible(!isVisible)}
          >
            {isVisible ? "Hide" : "Show"}
          </Button>
        </div>
        <Textarea
          id={valueId}
          name="value"
          required={!secret}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          className={cn("max-h-40 font-mono", !isVisible && "masked")}
          placeholder={secret ? "Leave empty to keep the current value" : ""}
          onChange={({ target: { value } }) => setHasBlankEnd(value !== value.trim())}
        />
        {hasBlankEnd ? (
          <FieldDescription>
            It starts or ends with a space or a line break. That becomes part of the value.
          </FieldDescription>
        ) : null}
      </Field>
      <TextField
        label="Note"
        name="note"
        multiline
        maxLength={4000}
        defaultValue={secret?.note ?? ""}
        hint="What it is for and how to renew it. Agents that may use the secret read this."
      />
      <TextField
        label="Tags"
        name="tags"
        defaultValue={secret?.tags.join(", ") ?? ""}
        placeholder="production, read-only"
      />
      <TextField
        label="Expires"
        name="expires"
        type="datetime-local"
        defaultValue={secret?.expiresAt ? toLocalInput(secret.expiresAt) : ""}
        hint="When the credential stops working. Nobody gets it after that."
      />
    </FormDialog>
  );
};
