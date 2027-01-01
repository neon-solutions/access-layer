import type { Approval } from "@server/api/schema.ts";
import { ChevronDownIcon } from "lucide-react";

import { Capability, Copy, Status, Time, type Tone } from "@/components/bits.tsx";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { callApi } from "@/lib/api.ts";
import { argumentName, argumentsText, blockText } from "@/lib/format.ts";
import { useAction } from "@/lib/use-action.ts";

const STATES: Readonly<Record<Approval["status"], readonly [Tone, string]>> = {
  pending: ["warn", "Waits for an answer"],
  approved: ["good", "Approved"],
  used: ["good", "Approved and done"],
  denied: ["bad", "Denied"],
  expired: ["off", "Nobody answered"],
};

export const ApprovalStatus = ({ status }: { readonly status: Approval["status"] }) => {
  const [tone, label] = STATES[status];
  return <Status tone={tone}>{label}</Status>;
};

interface Answer {
  readonly decision: "approve" | "deny";
  readonly allowForMinutes?: number;
}

const Value = ({ children }: { readonly children: string }) => (
  <pre className="font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">
    {children}
  </pre>
);

/** Text with several lines looks like the text that it is. Everything else is JSON. */
const Arguments = ({ value }: { readonly value: Approval["arguments"] }) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return <Value>{argumentsText(value)}</Value>;
  }
  return (
    <dl className="space-y-3">
      {Object.entries(value).map(([name, argument]) => (
        <div key={name} className="space-y-1">
          <dt className="font-mono text-xs break-all whitespace-pre-wrap text-muted-foreground">
            {argumentName(name)}
          </dt>
          <dd>
            {typeof argument === "string" && argument.includes("\n") ? (
              // Without the line, a text could look like the next argument.
              <p className="border-l-2 pl-3 wrap-anywhere whitespace-pre-wrap">
                {blockText(argument)}
              </p>
            ) : (
              <Value>{argumentsText(argument)}</Value>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
};

/** What the agent wants to do, in full, because the answer covers exactly this call. */
export const ApprovalCall = ({ approval }: { readonly approval: Approval }) => {
  const isEmpty =
    typeof approval.arguments === "object" &&
    approval.arguments !== null &&
    Object.keys(approval.arguments).length === 0;
  return (
    <div className="space-y-2">
      <p>
        <span className="font-medium">{approval.agentName}</span> requested this call
        {approval.status === "pending" ? (
          <span className="text-muted-foreground">
            {" "}
            <Time value={approval.createdAt} />
          </span>
        ) : null}
      </p>
      <Capability value={approval.capability} />
      {isEmpty ? null : (
        // Without a scroll area, so nobody misses the end of it before the buttons.
        <div className="rounded-lg bg-muted p-3">
          <div className="mb-2 flex items-center justify-between gap-2 border-b pb-2">
            <span className="font-medium">Arguments</span>
            <Copy label="Copy arguments as JSON" value={argumentsText(approval.arguments)} />
          </div>
          <Arguments value={approval.arguments} />
        </div>
      )}
    </div>
  );
};

export const ApprovalButtons = ({ approval }: { readonly approval: Approval }) => {
  const answer = useAction({
    run: (payload: Answer) =>
      callApi(({ access }) => access.decideApproval({ params: { id: approval.id }, payload })),
    done: ({ status }) => (status === "denied" ? "Denied" : "Approved"),
  });
  const approveFor = (allowForMinutes: number) =>
    answer.mutate({ decision: "approve", allowForMinutes });
  return (
    <div className="flex flex-wrap items-center gap-2 max-sm:*:grow">
      <Button disabled={answer.isPending} onClick={() => answer.mutate({ decision: "approve" })}>
        Approve once
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" disabled={answer.isPending} />}>
          Approve for a while <ChevronDownIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Approve every use for</DropdownMenuLabel>
            <DropdownMenuItem onClick={() => approveFor(15)}>15 minutes</DropdownMenuItem>
            <DropdownMenuItem onClick={() => approveFor(60)}>1 hour</DropdownMenuItem>
            <DropdownMenuItem onClick={() => approveFor(480)}>8 hours</DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        variant="outline"
        className="max-sm:w-full"
        disabled={answer.isPending}
        onClick={() => answer.mutate({ decision: "deny" })}
      >
        Deny
      </Button>
    </div>
  );
};
