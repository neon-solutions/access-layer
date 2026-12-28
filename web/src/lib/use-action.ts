import { type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

/** A change on the server. Everything on screen is loaded again afterwards. */
export const useAction = <Input = void, Output = unknown>(options: {
  readonly run: (input: Input) => Promise<Output>;
  readonly done?: string | ((output: Output) => string | undefined);
  readonly onDone?: (output: Output) => void | Promise<void>;
  /** Shown next to the form instead of in a toast. */
  readonly inlineError?: boolean;
  /** Data that is gone and must not be loaded again. */
  readonly remove?: QueryKey;
}) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: options.run,
    onSuccess: async (output) => {
      const { done } = options;
      const message = typeof done === "function" ? done(output) : done;
      if (message) toast.success(message);
      await options.onDone?.(output);
      if (options.remove) queryClient.removeQueries({ queryKey: options.remove });
      await queryClient.invalidateQueries();
    },
    onError: (error) => {
      if (!options.inlineError) toast.error(error.message);
    },
  });
};
