import type { Project, Secret } from "@server/api/schema.ts";
import { useState } from "react";

import { Choice } from "@/components/bits.tsx";
import { FormDialog, text, TextField } from "@/components/form.tsx";
import { Field, FieldLabel } from "@/components/ui/field";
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
  const [project, setProject] = useState(
    secret?.project ?? initialProject ?? projects[0]?.slug ?? "default",
  );
  const save = useAction({
    inlineError: true,
    run: (data: FormData) => {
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
            <FieldLabel htmlFor="project">Project</FieldLabel>
            <Choice
              id="project"
              value={project}
              onChange={setProject}
              options={projects.map(({ slug, name }) => ({ value: slug, label: name }))}
            />
          </Field>
        </>
      )}
      <TextField
        label={secret ? "New value" : "Value"}
        name="value"
        multiline
        required={!secret}
        spellCheck={false}
        autoComplete="off"
        className="masked max-h-40 font-mono"
        placeholder={secret ? "Leave empty to keep the current value" : ""}
      />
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
