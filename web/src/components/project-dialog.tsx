import type { Project } from "@server/api/schema.ts";

import { FormDialog, text, TextField } from "@/components/form.tsx";
import { callApi } from "@/lib/api.ts";
import { toSlug } from "@/lib/format.ts";
import { useAction } from "@/lib/use-action.ts";

export const ProjectDialog = ({
  project,
  onSaved,
  onClose,
}: {
  /** Changes this project, or creates one. */
  readonly project?: Project | undefined;
  readonly onSaved?: (project: Project) => void;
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
      onSubmit={(data) =>
        // Unlike `onDone`, this waits for the new list of projects, and a canceled dialog skips it.
        save.mutate(data, {
          onSuccess: (saved) => {
            onSaved?.(saved);
            onClose();
          },
        })
      }
    >
      <TextField label="Name" name="name" required autoFocus defaultValue={project?.name} />
      <TextField label="Note" name="note" multiline defaultValue={project?.note} />
    </FormDialog>
  );
};
