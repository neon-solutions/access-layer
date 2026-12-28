import { useMutation } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { Schema } from "effect";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Centered } from "@/components/page.tsx";
import { SocialButtons } from "@/components/social-buttons.tsx";
import { callAuth } from "@/lib/api.ts";
import { setupQuery } from "@/lib/queries.ts";
import { enter } from "@/lib/session.ts";

/** An MCP client that sent the browser here gets it back through the authorization endpoint. */
const destination = (search: { readonly next?: string; readonly client_id?: string }) =>
  search.client_id === undefined
    ? search.next
    : `/api/auth/oauth2/authorize${window.location.search}`;

const SignIn = () => {
  const search = Route.useSearch();
  const { signups, emailDelivery, socialProviders } = Route.useLoaderData();
  const signIn = useMutation({
    mutationFn: (data: FormData) =>
      callAuth("/sign-in/email", {
        email: text(data, "email"),
        password: data.get("password"),
      }),
    onSuccess: () => enter(destination(search)),
  });
  return (
    <Centered
      title="Sign in"
      description={
        search.client_id === undefined
          ? undefined
          : "An MCP client asks for access. Sign in to choose what it may use."
      }
    >
      <PlainForm
        submit="Sign in"
        pending={signIn.isPending || signIn.isSuccess}
        error={signIn.error}
        onSubmit={signIn.mutate}
      >
        <TextField
          label="Email"
          name="email"
          type="email"
          required
          autoFocus
          autoComplete="username"
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          required
          autoComplete="current-password"
        />
      </PlainForm>
      <SocialButtons providers={socialProviders} next={() => destination(search)} />
      <div className="flex justify-between text-sm text-muted-foreground">
        {emailDelivery ? (
          <Link to="/forgot-password" className="hover:text-foreground">
            Forgot your password?
          </Link>
        ) : (
          <span>Whoever runs this server can reset your password.</span>
        )}
        {signups === "open" ? (
          <Link to="/sign-up" search={search} className="hover:text-foreground">
            Create an account
          </Link>
        ) : null}
      </div>
    </Centered>
  );
};

export const Route = createFileRoute("/sign-in")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({
      next: Schema.optionalKey(Schema.String),
      client_id: Schema.optionalKey(Schema.String),
    }),
  ),
  loader: async ({ context }) => {
    const status = await context.queryClient.fetchQuery(setupQuery);
    if (status.needsSetup) throw redirect({ to: "/setup" });
    return status;
  },
  component: SignIn,
});
