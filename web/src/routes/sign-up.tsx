import { useMutation } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { Schema } from "effect";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Centered } from "@/components/page.tsx";
import { SocialButtons } from "@/components/social-buttons.tsx";
import { callAuth } from "@/lib/api.ts";
import { setupQuery } from "@/lib/queries.ts";
import { enter } from "@/lib/session.ts";

const SignUp = () => {
  const { next } = Route.useSearch();
  const { socialProviders } = Route.useLoaderData();
  const signUp = useMutation({
    mutationFn: (data: FormData) =>
      callAuth("/sign-up/email", {
        name: text(data, "name"),
        email: text(data, "email"),
        password: data.get("password"),
      }),
    onSuccess: () => enter(next),
  });
  return (
    <Centered title="Create an account">
      <PlainForm
        submit="Create the account"
        pending={signUp.isPending || signUp.isSuccess}
        error={signUp.error}
        onSubmit={signUp.mutate}
      >
        <TextField label="Your name" name="name" required autoFocus autoComplete="name" />
        <TextField label="Email" name="email" type="email" required autoComplete="username" />
        <TextField
          label="Password"
          name="password"
          type="password"
          required
          minLength={10}
          maxLength={128}
          autoComplete="new-password"
          hint="At least 10 characters"
        />
      </PlainForm>
      <SocialButtons providers={socialProviders} next={() => next} />
      <Link to="/sign-in" className="text-sm text-muted-foreground hover:text-foreground">
        I have an account
      </Link>
    </Centered>
  );
};

export const Route = createFileRoute("/sign-up")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({ next: Schema.optionalKey(Schema.String) }),
  ),
  loader: async ({ context }) => {
    const status = await context.queryClient.fetchQuery(setupQuery);
    if (status.needsSetup) throw redirect({ to: "/setup" });
    if (status.signups !== "open") throw redirect({ to: "/sign-in" });
    return status;
  },
  component: SignUp,
});
