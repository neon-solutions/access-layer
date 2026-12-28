import { useMutation } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Schema } from "effect";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Centered, PageLoading } from "@/components/page.tsx";
import { callApi } from "@/lib/api.ts";
import { setupQuery } from "@/lib/queries.ts";
import { enter } from "@/lib/session.ts";

const Setup = () => {
  const { token } = Route.useSearch();
  const { setupTokenRequired } = Route.useLoaderData();
  const start = useMutation({
    mutationFn: (data: FormData) =>
      callApi(({ setup }) =>
        setup.start({
          payload: {
            organization: text(data, "organization"),
            name: text(data, "name"),
            email: text(data, "email"),
            password: String(data.get("password")),
            ...(token === undefined ? {} : { setupToken: token }),
          },
        }),
      ),
    onSuccess: () => enter("/"),
  });
  if (setupTokenRequired && token === undefined) {
    return (
      <Centered
        title="Open the setup link"
        description="Whoever runs this server creates the first account. Run this command with the server's environment and open the link that it prints:"
      >
        <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-[0.8rem]">
          npx access-layer setup-link
        </pre>
      </Centered>
    );
  }
  return (
    <Centered
      title="Set up access-layer"
      description="You become the owner of the organization. You can invite others afterwards."
    >
      <PlainForm
        submit="Create the organization"
        pending={start.isPending || start.isSuccess}
        error={start.error}
        onSubmit={start.mutate}
      >
        <TextField label="Organization" name="organization" required maxLength={80} autoFocus />
        <TextField label="Your name" name="name" required autoComplete="name" />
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
    </Centered>
  );
};

export const Route = createFileRoute("/setup")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({ token: Schema.optionalKey(Schema.String) }),
  ),
  loader: async ({ context }) => {
    const status = await context.queryClient.fetchQuery(setupQuery);
    if (!status.needsSetup) throw redirect({ to: "/" });
    return status;
  },
  pendingComponent: PageLoading,
  component: Setup,
});
