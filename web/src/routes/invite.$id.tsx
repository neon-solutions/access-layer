import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Centered } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { ApiError, callAuth } from "@/lib/api.ts";
import { messageOf } from "@/lib/format.ts";
import { invitationQuery, meQuery } from "@/lib/queries.ts";
import { enter } from "@/lib/session.ts";

const Invite = () => {
  const { id } = Route.useParams();
  const { invitation, me } = Route.useLoaderData();
  const queryClient = useQueryClient();
  const accept = async () => {
    await callAuth("/organization/accept-invitation", { invitationId: id });
    enter("/");
  };
  const join = useMutation({
    mutationFn: async (data: FormData | undefined) => {
      if (data) {
        await callAuth(
          invitation.hasAccount ? "/sign-in/email" : "/sign-up/email",
          {
            email: invitation.email,
            password: data.get("password"),
            ...(invitation.hasAccount ? {} : { name: text(data, "name") }),
          },
          { "x-access-layer-invitation": id },
        );
      }
      await accept();
    },
  });
  const signOut = useMutation({
    mutationFn: () => callAuth("/sign-out"),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: meQuery.queryKey });
      window.location.reload();
    },
  });

  const title = `Join ${invitation.organization}`;
  const description = `${invitation.inviter} invited ${invitation.email} as ${invitation.role}.`;
  if (me && me.email.toLowerCase() !== invitation.email.toLowerCase()) {
    return (
      <Centered title={title} description={`${description} You are signed in as ${me.email}.`}>
        <Button size="lg" disabled={signOut.isPending} onClick={() => signOut.mutate()}>
          Sign out and continue
        </Button>
      </Centered>
    );
  }
  return (
    <Centered title={title} description={description}>
      <PlainForm
        submit={me ? "Join" : invitation.hasAccount ? "Sign in and join" : "Create an account"}
        pending={join.isPending || join.isSuccess}
        error={join.error}
        onSubmit={(data) => join.mutate(me ? undefined : data)}
      >
        {me || invitation.hasAccount ? null : (
          <TextField label="Your name" name="name" required autoFocus autoComplete="name" />
        )}
        {me ? null : (
          <TextField
            label="Password"
            name="password"
            type="password"
            required
            minLength={invitation.hasAccount ? undefined : 10}
            maxLength={128}
            autoComplete={invitation.hasAccount ? "current-password" : "new-password"}
          />
        )}
      </PlainForm>
    </Centered>
  );
};

export const Route = createFileRoute("/invite/$id")({
  loader: async ({ context, params }) => {
    const [invitation, me] = await Promise.all([
      context.queryClient.fetchQuery(invitationQuery(params.id)),
      context.queryClient.fetchQuery(meQuery).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === "Unauthorized") return null;
        throw error;
      }),
    ]);
    return { invitation, me };
  },
  errorComponent: ({ error }) => (
    <Centered
      title="This invitation does not work"
      description={`${messageOf(error)}. Ask for a new link.`}
    >
      <Link to="/" className="text-sm underline underline-offset-4">
        Go to the overview
      </Link>
    </Centered>
  ),
  component: Invite,
});
