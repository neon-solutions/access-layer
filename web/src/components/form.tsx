import { type ReactNode, useId, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export const text = (data: FormData, name: string) => {
  const value = data.get(name);
  return typeof value === "string" ? value.trim() : "";
};

export const TextField = ({
  label,
  hint,
  multiline,
  ...input
}: {
  readonly label: string;
  readonly hint?: ReactNode;
  readonly multiline?: boolean;
} & Pick<
  React.ComponentProps<"input">,
  | "autoComplete"
  | "autoFocus"
  | "className"
  | "defaultValue"
  | "disabled"
  | "maxLength"
  | "minLength"
  | "name"
  | "pattern"
  | "placeholder"
  | "required"
  | "spellCheck"
  | "title"
  | "type"
>) => {
  const id = useId();
  const { type, pattern, ...shared } = input;
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {multiline ? (
        <Textarea id={id} {...shared} />
      ) : (
        <Input id={id} type={type} pattern={pattern} {...shared} />
      )}
      {hint ? <FieldDescription>{hint}</FieldDescription> : null}
    </Field>
  );
};

/** The fields, the error of the last attempt, and one button. */
export const PlainForm = ({
  onSubmit,
  pending,
  error,
  submit,
  children,
}: {
  readonly onSubmit: (data: FormData) => void;
  readonly pending: boolean;
  readonly error?: Error | null;
  readonly submit: string;
  readonly children: ReactNode;
}) => (
  <form
    onSubmit={(event) => {
      event.preventDefault();
      onSubmit(new FormData(event.currentTarget));
    }}
  >
    <FieldGroup>
      {children}
      {error ? <FieldError>{error.message}</FieldError> : null}
      <Button type="submit" size="lg" disabled={pending}>
        {submit}
      </Button>
    </FieldGroup>
  </form>
);

export const FormDialog = ({
  open,
  onOpenChange,
  title,
  description,
  onSubmit,
  pending,
  error,
  submit,
  wide,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description?: ReactNode;
  readonly onSubmit: (data: FormData) => void;
  readonly pending: boolean;
  readonly error?: Error | null;
  readonly submit: string;
  readonly wide?: boolean;
  readonly children: ReactNode;
}) => (
  // A tap beside the form would throw away what somebody typed.
  <Dialog open={open} onOpenChange={onOpenChange} disablePointerDismissal>
    <DialogContent
      // The keyboard of a phone covers the lower half, so the form starts at the top there.
      className={`scroll-pb-24 max-sm:top-4 max-sm:translate-y-0 ${wide ? "sm:max-w-xl" : "sm:max-w-md"}`}
    >
      <form
        className="grid grid-cols-1 gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          // A dialog inside another dialog's form would submit both.
          event.stopPropagation();
          onSubmit(new FormData(event.currentTarget));
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        <FieldGroup className="gap-5">{children}</FieldGroup>
        <DialogFooter className="sticky -bottom-4 z-10 flex-wrap [@media(max-height:24rem)]:static bg-[color-mix(in_oklch,var(--muted)_50%,var(--popover))] max-sm:flex-row max-sm:*:flex-auto">
          {/* Somebody can save from the top of a long form, where its end is out of sight. */}
          {error ? (
            <FieldError className="max-h-24 basis-full! overflow-y-auto wrap-anywhere">
              {error.message}
            </FieldError>
          ) : null}
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending}>
            {submit}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
);

/** Asks before something that cannot be undone. */
export const ConfirmButton = ({
  label,
  title,
  description,
  onConfirm,
  pending,
  size = "sm",
}: {
  readonly label: string;
  readonly title: string;
  readonly description: ReactNode;
  readonly onConfirm: () => void;
  readonly pending?: boolean;
  readonly size?: "sm" | "default";
}) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size={size} disabled={pending} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              {label}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
