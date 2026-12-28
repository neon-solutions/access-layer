import { CheckIcon, CopyIcon } from "lucide-react";
import { cn } from "cn";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatAbsolute, formatRelative } from "@/lib/format.ts";

export const Time = ({ value }: { readonly value: string }) => (
  <time dateTime={value} title={formatAbsolute(value)} className="whitespace-nowrap">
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
  <span className="inline-flex items-center gap-2 whitespace-nowrap">
    <span className={cn("size-1.5 rounded-full", TONES[tone])} aria-hidden="true" />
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
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
};

/** Something to paste elsewhere. */
export const Snippet = ({ children }: { readonly children: string }) => (
  <div className="flex min-w-0 items-start gap-2 rounded-lg bg-muted py-1.5 pr-1.5 pl-3">
    <pre className="min-w-0 flex-1 overflow-x-auto py-1.5 font-mono text-[0.8rem] leading-relaxed">
      {children}
    </pre>
    <Copy value={children} />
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
}: {
  readonly id?: string;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
  readonly options: ReadonlyArray<Option<Value>>;
  readonly disabled?: boolean;
  /** For screen readers, when there is no visible label. */
  readonly label?: string;
}) => (
  <Select
    items={options}
    value={value}
    disabled={disabled ?? false}
    onValueChange={(next) => {
      const chosen = options.find((option) => option.value === next);
      if (chosen) onChange(chosen.value);
    }}
  >
    <SelectTrigger id={id} aria-label={label}>
      <SelectValue />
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
