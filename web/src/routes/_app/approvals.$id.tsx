import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { ApprovalButtons, ApprovalCall, ApprovalStatus } from "@/components/approval.tsx";
import { Time } from "@/components/bits.tsx";
import { Centered, Page, PageError } from "@/components/page.tsx";
import { ApiError } from "@/lib/api.ts";
import { approvalQuery } from "@/lib/queries.ts";

const Approval = () => {
  const { id } = Route.useParams();
  const { data: approval } = useSuspenseQuery(approvalQuery(id));
  return (
    <Page
      title={approval.status === "pending" ? "An agent waits for you" : "Approval"}
      description={<ApprovalStatus status={approval.status} />}
    >
      <div className="space-y-4 text-sm">
        <ApprovalCall approval={approval} />
        {approval.status === "pending" ? (
          <ApprovalButtons approval={approval} />
        ) : (
          <p className="text-muted-foreground">
            {approval.decidedBy ? `Answered by ${approval.decidedBy} ` : "Asked "}
            <Time value={approval.decidedAt ?? approval.createdAt} />
            {approval.reason ? `: ${approval.reason}` : ""}
          </p>
        )}
        <Link to="/approvals" className="inline-block text-muted-foreground hover:text-foreground">
          All approvals
        </Link>
      </div>
    </Page>
  );
};

export const Route = createFileRoute("/_app/approvals/$id")({
  loader: ({ context, params }) => context.queryClient.ensureQueryData(approvalQuery(params.id)),
  errorComponent: (props) =>
    props.error instanceof ApiError && props.error.code === "Forbidden" ? (
      <Centered
        title="An administrator has to answer this"
        description="Send this link to an owner or an admin of your organization."
      />
    ) : (
      <PageError {...props} />
    ),
  component: Approval,
});
