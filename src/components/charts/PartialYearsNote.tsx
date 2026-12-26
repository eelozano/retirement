import { partialNote, partialYears } from "../../lib/partialYear";
import type { Plan } from "../../types/generated/Plan";

/** Under a chart or table of yearly figures: which of its years are not whole
 * ones (#262). Nothing for a plan of whole years. */
export function PartialYearsNote(props: { plan: Plan }) {
  const years = partialYears(props.plan);
  if (years.length === 0) return null;
  return <p className="card-note">{years.map(partialNote).join(" ")}</p>;
}
