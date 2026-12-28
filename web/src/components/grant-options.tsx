import type { ApprovalMode } from "@server/api/schema.ts";

import { Choice, type Option } from "@/components/bits.tsx";
import { Field, FieldLabel } from "@/components/ui/field";
import { formatMinutes } from "@/lib/format.ts";

const APPROVAL: ReadonlyArray<Option<ApprovalMode>> = [
  { value: "auto", label: "Not needed" },
  { value: "required", label: "For each call" },
];

const HOUR = 60;
const DAY = 24 * HOUR;
const DURATIONS = [HOUR, 8 * HOUR, DAY, 7 * DAY, 30 * DAY];

export interface GrantOptions {
  readonly approval: ApprovalMode;
  /** `null` lasts until somebody revokes it. */
  readonly minutes: number | null;
}

export const GrantOptionFields = ({
  value,
  onChange,
  asked = null,
}: {
  readonly value: GrantOptions;
  readonly onChange: (value: GrantOptions) => void;
  /** How long the agent asked for. */
  readonly asked?: number | null;
}) => {
  const durations = [...new Set([...DURATIONS, ...(asked === null ? [] : [asked])])];
  return (
    <div className="grid gap-5 sm:grid-cols-2">
      <Field>
        <FieldLabel htmlFor="grant-approval">Approval</FieldLabel>
        <Choice
          id="grant-approval"
          value={value.approval}
          onChange={(approval) => onChange({ ...value, approval })}
          options={APPROVAL}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="grant-duration">Duration</FieldLabel>
        <Choice
          id="grant-duration"
          value={value.minutes === null ? "" : String(value.minutes)}
          onChange={(minutes) =>
            onChange({ ...value, minutes: minutes === "" ? null : Number(minutes) })
          }
          options={[
            { value: "", label: "Until revoked" },
            ...durations
              .toSorted((left, right) => left - right)
              .map((minutes) => ({ value: String(minutes), label: formatMinutes(minutes) })),
          ]}
        />
      </Field>
    </div>
  );
};
