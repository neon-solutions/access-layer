import type { Approval } from "@server/api/schema.ts";
import { ChevronDownIcon } from "lucide-react";

import { Code, Status, Time, type Tone } from "@/components/bits.tsx";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { callApi } from "@/lib/api.ts";
import { argumentsText } from "@/lib/format.ts";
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

/** What the agent wants to do, in full, because the answer covers exactly this call. */
export const ApprovalCall = ({ approval }: { readonly approval: Approval }) => {
  const isEmpty =
    typeof approval.arguments === "object" &&
    approval.arguments !== null &&
    Object.keys(approval.arguments).length === 0;
  return (
    <div className="space-y-2">
      <p>
        <span className="font-medium">{approval.agentName}</span> wants to use{" "}
        <Code>{approval.capability}</Code>
      </p>
      {isEmpty ? null : (
        <pre className="max-h-96 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
          {argumentsText(approval.arguments)}
        </pre>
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
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        disabled={answer.isPending}
        onClick={() => answer.mutate({ decision: "approve" })}
      >
        Approve once
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button size="sm" variant="outline" disabled={answer.isPending} />}
        >
          Approve for a while <ChevronDownIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onClick={() => approveFor(15)}>15 minutes</DropdownMenuItem>
          <DropdownMenuItem onClick={() => approveFor(60)}>1 hour</DropdownMenuItem>
          <DropdownMenuItem onClick={() => approveFor(480)}>8 hours</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        size="sm"
        variant="ghost"
        disabled={answer.isPending}
        onClick={() => answer.mutate({ decision: "deny" })}
      >
        Deny
      </Button>
      <span className="text-sm text-muted-foreground">
        Asked <Time value={approval.createdAt} />
      </span>
    </div>
  );
};
