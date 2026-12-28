import { useMutation } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Centered } from "@/components/page.tsx";
import { callAuth } from "@/lib/api.ts";

const ForgotPassword = () => {
  const send = useMutation({
    mutationFn: (data: FormData) =>
      callAuth("/request-password-reset", {
        email: text(data, "email"),
        redirectTo: `${window.location.origin}/reset-password`,
      }),
  });
  if (send.isSuccess) {
    return (
      <Centered
        title="Look at your inbox"
        description="If this address has an account, it gets a link that works for one hour."
      />
    );
  }
  return (
    <Centered title="Reset your password">
      <PlainForm
        submit="Send the link"
        pending={send.isPending}
        error={send.error}
        onSubmit={send.mutate}
      >
        <TextField
          label="Email"
          name="email"
          type="email"
          required
          autoFocus
          autoComplete="username"
        />
      </PlainForm>
    </Centered>
  );
};

export const Route = createFileRoute("/forgot-password")({ component: ForgotPassword });
