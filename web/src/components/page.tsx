import { type ErrorComponentProps, Link, type LinkProps, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { messageOf } from "@/lib/format.ts";

export const Page = ({
  title,
  description,
  action,
  back,
  children,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
  /** The list that this page belongs to. */
  readonly back?: { readonly to: NonNullable<LinkProps["to"]>; readonly label: string };
  readonly children: ReactNode;
}) => (
  <main className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-8 sm:py-10">
    {back ? (
      <Link
        to={back.to}
        className="mb-3 -ml-1 inline-flex items-center gap-1 py-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ChevronLeftIcon className="size-4" aria-hidden="true" />
        {back.label}
      </Link>
    ) : null}
    <header className="mb-6 flex flex-wrap items-start justify-between gap-4 sm:mb-8 sm:flex-nowrap">
      <div className="min-w-0 space-y-1">
        <h1 className="text-xl font-semibold tracking-tight text-balance wrap-anywhere">{title}</h1>
        {description ? (
          <p className="max-w-prose wrap-anywhere text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {action ? <div className="flex shrink-0 gap-2">{action}</div> : null}
    </header>
    <div className="space-y-10">{children}</div>
  </main>
);

export const Section = ({
  title,
  description,
  action,
  children,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) => (
  <section>
    <div className="mb-2 flex min-h-8 flex-wrap items-center justify-between gap-3">
      <div className="space-y-0.5">
        <h2 className="text-sm font-medium">{title}</h2>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </div>
    {children}
  </section>
);

/** Rows between thin lines. */
export const Rows = ({ children }: { readonly children: ReactNode }) => (
  <ul className="divide-y border-y">{children}</ul>
);

export const Row = ({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) => (
  <li className={cn("flex flex-wrap items-center gap-x-4 gap-y-2 py-3 text-sm", className)}>
    {children}
  </li>
);

/**
 * A row of a list. What it is stands on the left. `meta` stands next to it, or below it on a
 * phone. `action` stays in the corner, so it is in the same place on every row.
 */
export const ItemRow = ({
  meta,
  action,
  children,
}: {
  readonly meta?: ReactNode;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) => (
  <li className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_auto_auto]">
    <div className="space-y-0.5">{children}</div>
    {meta ? (
      <div className="col-start-1 row-start-2 text-muted-foreground sm:col-start-2 sm:row-start-1 sm:py-1">
        {meta}
      </div>
    ) : null}
    {action ? (
      <div className="col-start-2 row-span-2 row-start-1 -mt-1 -mr-2 sm:col-start-3 sm:row-span-1 sm:mt-0 sm:mr-0">
        {action}
      </div>
    ) : null}
  </li>
);

/** A row that opens the page of the item. */
export const LinkRow = ({
  title,
  description,
  meta,
  ...link
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly meta: ReactNode;
} & Pick<LinkProps, "to" | "params">) => (
  <li className="text-sm">
    <Link
      {...link}
      className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
    >
      <span className="min-w-0">
        <span className="font-medium wrap-anywhere group-hover:underline">{title}</span>
        {description ? (
          <span className="block truncate text-muted-foreground">{description}</span>
        ) : null}
      </span>
      <span className="col-start-1 row-start-2 flex flex-wrap items-center gap-x-4 text-muted-foreground sm:col-start-2 sm:row-start-1">
        {meta}
      </span>
      <ChevronRightIcon
        className="col-start-2 row-span-2 row-start-1 size-4 text-muted-foreground group-hover:text-foreground sm:col-start-3 sm:row-span-1"
        aria-hidden="true"
      />
    </Link>
  </li>
);

export const Empty = ({
  children,
  action,
}: {
  readonly children: ReactNode;
  readonly action?: ReactNode;
}) => (
  <div className="flex flex-col items-start gap-4 border-y py-8 text-sm text-muted-foreground">
    <p className="max-w-prose">{children}</p>
    {action}
  </div>
);

/** The pages before and beside the app, such as sign-in. */
export const Centered = ({
  title,
  description,
  children,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly children?: ReactNode;
}) => (
  <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-6 px-4 py-12">
    <div className="space-y-2">
      <Logo className="mb-6 size-7" />
      <h1 className="text-xl font-semibold tracking-tight text-balance">{title}</h1>
      {description ? <div className="text-sm text-muted-foreground">{description}</div> : null}
    </div>
    {children}
  </main>
);

export const Logo = ({ className }: { readonly className?: string }) => (
  <svg viewBox="0 0 32 32" fill="none" className={className} aria-hidden="true">
    <rect width="32" height="32" rx="8" className="fill-foreground" />
    <path
      d="M16 7a5 5 0 0 0-2.6 9.27L12 25h8l-1.4-8.73A5 5 0 0 0 16 7Z"
      className="fill-background"
    />
  </svg>
);

export const PageLoading = () => (
  <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-10 sm:px-8" aria-label="Loading">
    <Skeleton className="h-6 w-40" />
    <Skeleton className="h-4 w-72" />
    <Skeleton className="mt-8 h-40 w-full" />
  </div>
);

export const PageError = ({ error, reset }: ErrorComponentProps) => {
  const router = useRouter();
  return (
    <Centered title="This page did not load" description={messageOf(error)}>
      <Button
        className="self-start"
        onClick={async () => {
          reset();
          await router.invalidate();
        }}
      >
        Try again
      </Button>
    </Centered>
  );
};
