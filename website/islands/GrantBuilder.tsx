import { useRef, useState } from "react";

function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState("");
  const timer = useRef<number | undefined>(undefined);

  async function copy() {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setStatus("Copied");
    } catch {
      setStatus("Select the text and copy it manually.");
    }
    timer.current = window.setTimeout(() => setStatus(""), 3000);
  }

  return (
    <button
      type="button"
      onClick={copy}
      aria-label={label}
      title={label}
      className="relative flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        className="size-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      >
        <rect x="7" y="7" width="10.5" height="10.5" rx="2" />
        <path d="M4 13H3.5A1.5 1.5 0 0 1 2 11.5v-8A1.5 1.5 0 0 1 3.5 2h8A1.5 1.5 0 0 1 13 3.5V4" />
      </svg>
      <span
        role="status"
        className="absolute right-0 bottom-full z-10 w-max max-w-52 rounded-blume bg-foreground px-3 py-1.5 text-xs text-background empty:sr-only"
      >
        {status}
      </span>
    </button>
  );
}

export function StartCommand() {
  const command = "npx access-layer serve";
  return (
    <div className="flex h-11 items-center gap-1 rounded-blume border border-border pr-1 pl-4 text-sm">
      <code className="font-mono">{command}</code>
      <CopyButton value={command} label="Copy server command" />
    </div>
  );
}

const field =
  "block h-10 w-full rounded-blume border border-border bg-background px-2 text-sm font-medium text-foreground";

export function GrantBuilder() {
  const [tool, setTool] = useState("issue_write");
  const [repo, setRepo] = useState("api");
  const [minutes, setMinutes] = useState(60);
  const [review, setReview] = useState(true);
  const grant = JSON.stringify(
    {
      capability: "tools.github." + tool,
      constraints: { owner: "acme", repo },
      approval: review ? "required" : "auto",
      expiresInMinutes: minutes,
    },
    null,
    2,
  );

  return (
    <section
      aria-labelledby="grant-title"
      className="overflow-hidden rounded-xl border border-border bg-background shadow-sm"
    >
      <div className="flex items-center justify-between border-b border-border px-5 py-4 sm:px-6">
        <h2
          className="flex items-center gap-2.5 text-base font-semibold tracking-tight"
          id="grant-title"
        >
          <svg
            aria-hidden="true"
            width="19"
            height="19"
            viewBox="0 0 24 24"
            className="text-accent"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          >
            <path d="M21 8a6 6 0 0 1-8.2 5.6L10.5 16H8v2.5H5.5V21H2v-4l7.4-7.4A6 6 0 1 1 21 8Z" />
            <circle cx="16.5" cy="6.5" r="1" />
          </svg>
          Build a grant
        </h2>
        <a
          href="/reference/grants"
          className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          API docs
        </a>
      </div>
      <div className="grid grid-cols-2 gap-4 px-5 py-5 sm:grid-cols-3 sm:px-6">
        <label className="col-span-2 grid gap-2 text-sm sm:col-span-1">
          GitHub tool
          <select className={field} value={tool} onChange={(event) => setTool(event.target.value)}>
            <option>issue_write</option>
            <option>issue_read</option>
            <option>list_issues</option>
          </select>
        </label>
        <label className="grid gap-2 text-sm">
          Repository
          <select className={field} value={repo} onChange={(event) => setRepo(event.target.value)}>
            <option value="api">acme/api</option>
            <option value="web">acme/web</option>
            <option value="docs">acme/docs</option>
          </select>
        </label>
        <label className="grid gap-2 text-sm">
          Duration
          <select
            className={field}
            value={minutes}
            onChange={(event) => setMinutes(Number(event.target.value))}
          >
            <option value="60">1 hour</option>
            <option value="480">8 hours</option>
            <option value="1440">1 day</option>
          </select>
        </label>
        <label className="col-span-full flex cursor-pointer items-center gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={review}
            onChange={(event) => setReview(event.target.checked)}
            className="size-4 accent-accent"
          />
          Require approval for each call
        </label>
      </div>
      <div className="border-t border-border bg-muted/40 px-5 pt-2 pb-5 sm:px-6">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-xs text-muted-foreground">grant.json</span>
          <CopyButton value={grant} label="Copy grant JSON" />
        </div>
        <pre
          className="m-0 font-mono text-[0.8125rem] leading-[1.65] whitespace-pre-wrap [overflow-wrap:anywhere]"
          aria-live="polite"
          aria-atomic="true"
        >
          <code>
            {grant.split(/("[^"]+"(?=,?\n)|\d+)/).map((part, index) =>
              index % 2 ? (
                <span key={index} className="text-accent">
                  {part}
                </span>
              ) : (
                part
              ),
            )}
          </code>
        </pre>
      </div>
    </section>
  );
}

export default GrantBuilder;
