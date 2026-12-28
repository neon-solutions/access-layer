import { useMutation, useSuspenseQuery } from "@tanstack/react-query";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Centered } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callAuth } from "@/lib/api.ts";
import { toSlug } from "@/lib/format.ts";
import { setupQuery } from "@/lib/queries.ts";
import { enter } from "@/lib/session.ts";

export const NewOrganization = ({ email }: { readonly email: string }) => {
  const { data: status } = useSuspenseQuery(setupQuery);
  const create = useMutation({
    mutationFn: async (data: FormData) => {
      const name = text(data, "name");
      const slug = `${toSlug(name) || "team"}-${crypto.randomUUID().slice(0, 8)}`;
      const organization = await callAuth("/organization/create", { name, slug });
      await callAuth("/organization/set-active", { organizationId: organization["id"] });
    },
    onSuccess: () => enter("/"),
  });
  const signOut = useMutation({
    mutationFn: () => callAuth("/sign-out"),
    onSuccess: () => window.location.assign("/sign-in"),
  });
  const leave = (
    <Button
      variant={status.signups === "open" ? "ghost" : "outline"}
      className="self-start"
      onClick={() => signOut.mutate()}
    >
      Sign out
    </Button>
  );
  if (status.signups !== "open") {
    return (
      <Centered
        title="You are not a member of an organization"
        description={`Ask an administrator to invite ${email}, and open the link in the invitation.`}
      >
        {leave}
      </Centered>
    );
  }
  return (
    <Centered
      title="Create an organization"
      description={`${email} is not a member of one. If somebody invited you, open the link in the invitation instead.`}
    >
      <PlainForm
        submit="Create the organization"
        pending={create.isPending || create.isSuccess}
        error={create.error}
        onSubmit={create.mutate}
      >
        <TextField label="Name" name="name" required maxLength={80} autoFocus />
      </PlainForm>
      {leave}
    </Centered>
  );
};
