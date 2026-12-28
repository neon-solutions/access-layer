import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { callAuth } from "@/lib/api.ts";

const NAMES: Readonly<Record<string, string>> = { github: "GitHub", google: "Google" };

export const SocialButtons = ({
  providers,
  next,
}: {
  readonly providers: ReadonlyArray<string>;
  readonly next: () => string | undefined;
}) => {
  const signIn = useMutation({
    mutationFn: async (provider: string) => {
      const { url } = await callAuth("/sign-in/social", {
        provider,
        callbackURL: new URL(next() ?? "/", window.location.origin).href,
        errorCallbackURL: new URL("/sign-in", window.location.origin).href,
      });
      window.location.assign(String(url));
    },
    onError: (error) => toast.error(error.message),
  });
  if (providers.length === 0) return null;
  return (
    <div className="grid gap-2">
      {providers.map((provider) => (
        <Button
          key={provider}
          variant="outline"
          size="lg"
          disabled={signIn.isPending}
          onClick={() => signIn.mutate(provider)}
        >
          Continue with {NAMES[provider] ?? provider}
        </Button>
      ))}
    </div>
  );
};
