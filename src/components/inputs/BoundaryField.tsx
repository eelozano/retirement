import {
  boundaryDateHint,
  boundaryToChoice,
  choiceToBoundary,
} from "../../lib/streamBoundary";
import type { Plan } from "../../types/generated/Plan";
import type { StreamBoundary } from "../../types/generated/StreamBoundary";
import { BoundaryDetail } from "./BoundaryDetail";
import { SelectField } from "./fields";

/**
 * One edge of a window — "Starts", "Ends" or "Lands": the choice, the month it
 * comes to in a tooltip, and the month or age field the choice needs.
 */
export function BoundaryField(props: {
  plan: Plan;
  label: string;
  /** Names the field under it, e.g. "Start" → "Start month" / "Start age". */
  detailLabel: string;
  boundary: StreamBoundary;
  options: { value: string; label: string }[];
  hint?: string;
  /** Takes how to change the boundary rather than the new one, so that it is
   * worked out on the plan the edit is applied to. */
  onChange: (change: (was: StreamBoundary) => StreamBoundary) => void;
}) {
  const { plan, boundary, onChange } = props;
  return (
    <>
      <SelectField
        label={props.label}
        value={boundaryToChoice(boundary)}
        options={props.options}
        hint={props.hint}
        tooltip={boundaryDateHint(boundary, plan)}
        onChange={(choice) => onChange((was) => choiceToBoundary(choice, was))}
      />
      <BoundaryDetail
        label={props.detailLabel}
        boundary={boundary}
        onChange={(next) => onChange(() => next)}
      />
    </>
  );
}
