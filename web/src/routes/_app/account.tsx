import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Page, Section } from "@/components/page.tsx";
import { Passkeys } from "@/components/passkeys.tsx";
import { callAuth } from "@/lib/api.ts";
import { pageTitle } from "@/lib/format.ts";
import { meQuery, passkeysQuery, setupQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const Account = () => {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: server } = useSuspenseQuery(setupQuery);
  const rename = useAction({
    inlineError: true,
    run: (data: FormData) => callAuth("/update-user", { name: text(data, "name") }),
    done: "Saved your name",
  });
  const changePassword = useAction({
    inlineError: true,
    run: (data: FormData) =>
      callAuth("/change-password", {
        currentPassword: data.get("current"),
        newPassword: data.get("new"),
        revokeOtherSessions: true,
      }),
    done: "Changed your password and signed you out everywhere else",
  });
  return (
    <Page title="Your account" description={me.email}>
      <div className="max-w-sm">
        <PlainForm
          submit="Save"
          pending={rename.isPending}
          error={rename.error}
          onSubmit={rename.mutate}
        >
          <TextField label="Name" name="name" required autoComplete="name" defaultValue={me.name} />
        </PlainForm>
      </div>
      <Section title="Password">
        <div className="mt-4 max-w-sm">
          <PlainForm
            submit="Change the password"
            pending={changePassword.isPending}
            error={changePassword.error}
            onSubmit={changePassword.mutate}
          >
            <TextField
              label="Current password"
              name="current"
              type="password"
              required
              autoComplete="current-password"
            />
            <TextField
              label="New password"
              name="new"
              type="password"
              required
              minLength={10}
              maxLength={128}
              autoComplete="new-password"
              hint="At least 10 characters"
            />
          </PlainForm>
        </div>
      </Section>
      {server.passkeys ? <Passkeys /> : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/account")({
  head: () => pageTitle("Your account"),
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(setupQuery),
      queryClient.ensureQueryData(passkeysQuery),
    ]),
  component: Account,
});
