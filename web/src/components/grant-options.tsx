import type { ApprovalMode } from "@server/api/schema.ts";

import { Choice, type Option } from "@/components/bits.tsx";
import { Field, FieldLabel } from "@/components/ui/field";

const APPROVAL: ReadonlyArray<Option<ApprovalMode>> = [
  { value: "auto", label: "Without asking" },
  { value: "required", label: "After approval of each call" },
];

const DURATIONS = [
  { value: "none", label: "Until revoked" },
  { value: "60", label: "1 hour" },
  { value: "480", label: "8 hours" },
  { value: "1440", label: "1 day" },
  { value: "10080", label: "7 days" },
  { value: "43200", label: "30 days" },
] as const;

export type Duration = (typeof DURATIONS)[number]["value"];

export interface GrantOptions {
  readonly approval: ApprovalMode;
  readonly duration: Duration;
}

export const toPayload = ({ approval, duration }: GrantOptions) => ({
  approval,
  ...(duration === "none" ? {} : { expiresInMinutes: Number(duration) }),
});

export const GrantOptionFields = ({
  value,
  onChange,
}: {
  readonly value: GrantOptions;
  readonly onChange: (value: GrantOptions) => void;
}) => (
  <div className="grid gap-5 sm:grid-cols-2">
    <Field>
      <FieldLabel htmlFor="grant-approval">Allowed</FieldLabel>
      <Choice
        id="grant-approval"
        value={value.approval}
        onChange={(approval) => onChange({ ...value, approval })}
        options={APPROVAL}
      />
    </Field>
    <Field>
      <FieldLabel htmlFor="grant-duration">For</FieldLabel>
      <Choice
        id="grant-duration"
        value={value.duration}
        onChange={(duration) => onChange({ ...value, duration })}
        options={DURATIONS}
      />
    </Field>
  </div>
);
