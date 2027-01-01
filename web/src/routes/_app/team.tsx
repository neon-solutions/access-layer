import type { Role } from "@server/api/schema.ts";
import { useQuery, useSuspenseQueries } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { Choice, Copy, type Option, Snippet, Time } from "@/components/bits.tsx";
import { ConfirmButton, FormDialog, text, TextField } from "@/components/form.tsx";
import { ItemRow, Page, Row, Rows, Section } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { callAuth } from "@/lib/api.ts";
import { pageTitle } from "@/lib/format.ts";
import { invitationsQuery, membersQuery, meQuery, setupQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const ROLES: ReadonlyArray<Option<Role>> = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin" },
  { value: "owner", label: "Owner" },
];

const Team = () => {
  const [{ data: me }, { data: members }, { data: status }] = useSuspenseQueries({
    queries: [meQuery, membersQuery, setupQuery],
  });
  const role = me.organization?.role ?? "member";
  const isAdmin = role !== "member";
  const { data: invitations = [] } = useQuery({ ...invitationsQuery, enabled: isAdmin });
  const [inviting, setInviting] = useState(false);
  const [invitedRole, setInvitedRole] = useState<Role>("member");
  const [link, setLink] = useState<{ readonly email: string; readonly url: string }>();
  const assignable = ROLES.filter(({ value }) => role === "owner" || value !== "owner");

  const invite = useAction({
    inlineError: true,
    run: async (data: FormData) => {
      const email = text(data, "email");
      const { id } = await callAuth("/organization/invite-member", { email, role: invitedRole });
      return { email, url: `${window.location.origin}/invite/${String(id)}` };
    },
    done: ({ email }) => (status.emailDelivery ? `Sent an invitation to ${email}` : undefined),
    onDone: (created) => {
      setInviting(false);
      if (!status.emailDelivery) setLink(created);
    },
  });
  const cancel = useAction({
    run: (invitationId: string) => callAuth("/organization/cancel-invitation", { invitationId }),
    done: "Revoked the invitation",
  });
  const changeRole = useAction({
    run: (input: { readonly memberId: string; readonly role: Role }) =>
      callAuth("/organization/update-member-role", input),
    done: "Changed the role",
  });
  const remove = useAction({
    run: (memberIdOrEmail: string) => callAuth("/organization/remove-member", { memberIdOrEmail }),
    done: "Removed the member",
  });

  return (
    <Page
      title="Team"
      action={
        isAdmin ? (
          <Button onClick={() => setInviting(true)}>
            <PlusIcon /> Invite
          </Button>
        ) : null
      }
    >
      <Section title="Members">
        <Rows>
          {members.map((member) => {
            const canChange =
              isAdmin && member.userId !== me.id && (role === "owner" || member.role !== "owner");
            return (
              <Row key={member.id}>
                <span className="min-w-0 flex-1 basis-56">
                  <span className="font-medium">{member.name}</span>
                  {member.userId === me.id ? (
                    <span className="text-muted-foreground"> (you)</span>
                  ) : null}
                  <span className="block text-muted-foreground">{member.email}</span>
                </span>
                {canChange ? (
                  <>
                    <Choice
                      label={`Role of ${member.name}`}
                      value={member.role}
                      disabled={changeRole.isPending}
                      onChange={(next) => changeRole.mutate({ memberId: member.id, role: next })}
                      options={assignable}
                    />
                    <ConfirmButton
                      label="Remove"
                      title={`Remove ${member.name}?`}
                      description="They lose access right away, and so do their agents."
                      pending={remove.isPending}
                      onConfirm={() => remove.mutate(member.id)}
                    />
                  </>
                ) : (
                  <span className="text-muted-foreground">
                    {ROLES.find(({ value }) => value === member.role)?.label}
                  </span>
                )}
              </Row>
            );
          })}
        </Rows>
      </Section>
      {invitations.length > 0 ? (
        <Section title="Invitations">
          <Rows>
            {invitations.map((invitation) => (
              <ItemRow
                key={invitation.id}
                action={
                  <div className="flex items-center gap-1">
                    <Copy value={invitation.url} label={`Copy the link for ${invitation.email}`} />
                    <ConfirmButton
                      label="Revoke"
                      title={`Revoke the invitation for ${invitation.email}?`}
                      description="The link stops working."
                      pending={cancel.isPending}
                      onConfirm={() => cancel.mutate(invitation.id)}
                    />
                  </div>
                }
              >
                <span className="block font-medium">{invitation.email}</span>
                <span className="text-muted-foreground">
                  {ROLES.find(({ value }) => value === invitation.role)?.label} · ends{" "}
                  <Time value={invitation.expiresAt} />
                </span>
              </ItemRow>
            ))}
          </Rows>
        </Section>
      ) : null}

      {inviting ? (
        <FormDialog
          open
          onOpenChange={setInviting}
          title="Invite somebody"
          submit={status.emailDelivery ? "Send the invitation" : "Create the link"}
          pending={invite.isPending}
          error={invite.error}
          onSubmit={invite.mutate}
        >
          <TextField label="Email" name="email" type="email" required autoFocus />
          <Field>
            <FieldLabel htmlFor="invite-role">Role</FieldLabel>
            <Choice
              id="invite-role"
              value={invitedRole}
              onChange={setInvitedRole}
              options={assignable}
            />
            <FieldDescription>
              {invitedRole === "member"
                ? "Members connect their own agents. They see the names of secrets, but no values."
                : "Admins see and change everything: secrets, servers, agents, approvals and the team."}
            </FieldDescription>
          </Field>
        </FormDialog>
      ) : null}
      {link ? (
        <Dialog open onOpenChange={() => setLink(undefined)}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Invitation link</DialogTitle>
              <DialogDescription>
                Anyone with this link can join as{" "}
                <strong className="font-medium text-foreground">{link.email}</strong>. It works once
                and expires in 7 days.
              </DialogDescription>
            </DialogHeader>
            <Snippet label="Copy invitation link">{link.url}</Snippet>
          </DialogContent>
        </Dialog>
      ) : null}
    </Page>
  );
};

export const Route = createFileRoute("/_app/team")({
  head: () => pageTitle("Team"),
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(membersQuery),
      queryClient.ensureQueryData(setupQuery),
    ]),
  component: Team,
});
