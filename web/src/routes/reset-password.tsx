import { useMutation } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Schema } from "effect";
import { toast } from "sonner";

import { PlainForm, TextField } from "@/components/form.tsx";
import { Centered } from "@/components/page.tsx";
import { callAuth } from "@/lib/api.ts";

const ResetPassword = () => {
  const { token } = Route.useSearch();
  const navigate = useNavigate();
  const reset = useMutation({
    mutationFn: (data: FormData) =>
      callAuth("/reset-password", { token, newPassword: data.get("password") }),
    onSuccess: async () => {
      toast.success("Your password is changed. Sign in with the new one.");
      await navigate({ to: "/sign-in" });
    },
  });
  if (token === undefined) {
    return (
      <Centered
        title="This link does not work any more"
        description="Reset links work once and for one hour. Ask for a new one."
      />
    );
  }
  return (
    <Centered title="Choose a new password">
      <PlainForm
        submit="Change the password"
        pending={reset.isPending}
        error={reset.error}
        onSubmit={reset.mutate}
      >
        <TextField
          label="New password"
          name="password"
          type="password"
          required
          autoFocus
          minLength={10}
          maxLength={128}
          autoComplete="new-password"
          hint="At least 10 characters. You are signed out everywhere else."
        />
      </PlainForm>
    </Centered>
  );
};

export const Route = createFileRoute("/reset-password")({
  validateSearch: Schema.toStandardSchemaV1(
    Schema.Struct({ token: Schema.optionalKey(Schema.String) }),
  ),
  component: ResetPassword,
});
