import type { ApprovalMode } from "@server/api/schema.ts";
import { useId } from "react";

import { Choice, type Option } from "@/components/bits.tsx";
import { Field, FieldLabel } from "@/components/ui/field";
import { formatMinutes } from "@/lib/format.ts";

const APPROVAL: ReadonlyArray<Option<ApprovalMode>> = [
  { value: "auto", label: "Not needed" },
  { value: "required", label: "Each time" },
];

const HOUR = 60;
const DAY = 24 * HOUR;
const DURATIONS = [HOUR, 8 * HOUR, DAY, 7 * DAY, 30 * DAY];

/** How long a grant or an agent stays. `null` has no end. */
export const DurationField = ({
  label = "Duration",
  forever,
  value,
  onChange,
  asked = null,
}: {
  readonly label?: string;
  readonly forever: string;
  readonly value: number | null;
  readonly onChange: (minutes: number | null) => void;
  readonly asked?: number | null;
}) => {
  const id = useId();
  const durations = [...new Set([...DURATIONS, ...(asked === null ? [] : [asked])])];
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Choice
        id={id}
        value={value === null ? "" : String(value)}
        onChange={(minutes) => onChange(minutes === "" ? null : Number(minutes))}
        options={[
          { value: "", label: forever },
          ...durations
            .toSorted((left, right) => left - right)
            .map((minutes) => ({ value: String(minutes), label: formatMinutes(minutes) })),
        ]}
      />
    </Field>
  );
};

export interface GrantOptions {
  readonly approval: ApprovalMode;
  /** `null` lasts until somebody revokes it. */
  readonly minutes: number | null;
}

export const ApprovalField = ({
  value,
  onChange,
}: {
  readonly value: ApprovalMode;
  readonly onChange: (value: ApprovalMode) => void;
}) => (
  <Field>
    <FieldLabel htmlFor="grant-approval">Approval</FieldLabel>
    <Choice id="grant-approval" value={value} onChange={onChange} options={APPROVAL} />
  </Field>
);

export const GrantOptionFields = ({
  value,
  onChange,
  asked = null,
}: {
  readonly value: GrantOptions;
  readonly onChange: (value: GrantOptions) => void;
  /** How long the agent asked for. */
  readonly asked?: number | null;
}) => (
  <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
    <ApprovalField
      value={value.approval}
      onChange={(approval) => onChange({ ...value, approval })}
    />
    <DurationField
      forever="Until revoked"
      value={value.minutes}
      onChange={(minutes) => onChange({ ...value, minutes })}
      asked={asked}
    />
  </div>
);
