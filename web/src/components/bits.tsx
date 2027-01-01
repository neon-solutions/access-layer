import { CheckIcon, ChevronDownIcon, CopyIcon, SearchIcon } from "lucide-react";
import { cn } from "cn";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatAbsolute, formatRelative } from "@/lib/format.ts";

export const Time = ({ value }: { readonly value: string }) => (
  <time dateTime={value} title={formatAbsolute(value)} className="inline-block max-w-full">
    {formatRelative(value)}
  </time>
);

const TONES = {
  good: "bg-emerald-600 dark:bg-emerald-400",
  warn: "bg-amber-500",
  bad: "bg-destructive",
  off: "bg-muted-foreground/40",
} as const;

export type Tone = keyof typeof TONES;

export const Status = ({
  tone,
  children,
}: {
  readonly tone: Tone;
  readonly children: ReactNode;
}) => (
  <span className="inline-flex max-w-full items-center gap-2">
    <span className={cn("size-1.5 shrink-0 rounded-full", TONES[tone])} aria-hidden="true" />
    <span>{children}</span>
  </span>
);

export const Code = ({ children }: { readonly children: ReactNode }) => (
  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.8rem] break-all">
    {children}
  </code>
);

export const Copy = ({
  value,
  label = "Copy",
}: {
  readonly value: string;
  readonly label?: string;
}) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
        } catch {
          setCopied(false);
          toast.error("Could not copy. Check your browser's clipboard permissions.");
        }
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
};

export const Capability = ({ value }: { readonly value: string }) => (
  <span className="inline-flex max-w-full items-center gap-1">
    <code className="min-w-0 text-[0.8rem] wrap-anywhere">{value}</code>
    <Copy value={value} label={`Copy capability ${value}`} />
  </span>
);

/** Shows that a `<summary>` opens. */
export const Disclosure = () => (
  <ChevronDownIcon
    className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
    aria-hidden="true"
  />
);

/** Narrows a long list on the page. It never submits a form around it. */
export const Filter = ({
  label,
  value,
  onChange,
  className,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly className?: string;
}) => (
  <div className={cn("relative", className)}>
    <SearchIcon
      className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
      aria-hidden="true"
    />
    <Input
      type="search"
      aria-label={label}
      placeholder={label}
      autoComplete="off"
      spellCheck={false}
      className="pl-8"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.preventDefault();
      }}
    />
  </div>
);

/** Something to paste elsewhere. */
export const Snippet = ({
  children,
  label,
  className,
  preClassName,
}: {
  readonly children: string;
  readonly label?: string;
  readonly className?: string;
  readonly preClassName?: string;
}) => (
  <div
    className={cn(
      "flex min-w-0 items-start gap-2 rounded-lg bg-muted py-1.5 pr-1.5 pl-3",
      className,
    )}
  >
    <pre
      className={cn(
        "min-w-0 flex-1 overflow-y-auto py-1.5 font-mono text-[0.8rem] leading-relaxed wrap-anywhere whitespace-pre-wrap",
        preClassName,
      )}
    >
      {children}
    </pre>
    <Copy value={children} label={label} />
  </div>
);

export interface Option<Value extends string> {
  readonly value: Value;
  readonly label: string;
}

export const Choice = <Value extends string>({
  id,
  value,
  onChange,
  options,
  disabled,
  label,
  placeholder,
  className,
}: {
  readonly id?: string;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
  readonly options: ReadonlyArray<Option<Value>>;
  readonly disabled?: boolean;
  /** For screen readers, when there is no visible label. */
  readonly label?: string;
  /** Shown while no option has the value. */
  readonly placeholder?: string;
  readonly className?: string;
}) => (
  <Select
    items={options}
    value={options.some((option) => option.value === value) ? value : null}
    disabled={disabled ?? false}
    onValueChange={(next) => {
      const chosen = options.find((option) => option.value === next);
      if (chosen) onChange(chosen.value);
    }}
  >
    <SelectTrigger
      id={id}
      aria-label={label}
      className={cn(
        // An option without a value is a choice too.
        options.some((option) => option.value === value) && "data-placeholder:text-foreground",
        className,
      )}
    >
      <SelectValue placeholder={placeholder} />
    </SelectTrigger>
    <SelectContent>
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);
