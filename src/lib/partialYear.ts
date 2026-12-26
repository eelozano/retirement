import type { Plan } from "../types/generated/Plan";
import type { StreamBoundary } from "../types/generated/StreamBoundary";

// A plan's first and last years need not be whole ones, and their figures look
// like a year's when they are a few months' (#262). Every screen that shows a
// year's flows gets its words for that here.

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export interface PartialYear {
  year: number;
  /** How many months of it the plan's income and spending cover. */
  months: number;
  /** Which ones: "Dec", "Sep–Dec", "Jan–Aug". */
  span: string;
  /** Whether only income and spending stop short, as in the plan's last year,
   * whose growth and tax still run to December (`Plan::end_month`). */
  flowsOnly: boolean;
  /** Whether some income or spending pays on past the last death, so that not
   * all of the year's stops with `span`. */
  runsOn: boolean;
}

/**
 * Whether a stream still pays between the last death and the December after
 * it. The engine stops a stream at its own end and not at the death
 * (`resolve_streams`), so a typed date, or an age nobody has reached by then,
 * carries it on. Months are counted since year 0.
 */
function paysPast(plan: Plan, end: number): boolean {
  const atAge = (id: string, age?: number) => {
    const p = plan.people.find((p) => p.id === id);
    return p && (p.birth.year + (age ?? p.life_expectancy_age)) * 12 + p.birth.month - 1;
  };
  const month = (m: { year: number; month: number }) => m.year * 12 + m.month - 1;
  const resolve = (b: StreamBoundary): number | undefined => {
    if (b === "PlanStart") return month(plan.sim_config.start);
    if (b === "PlanEnd") return end;
    if ("Date" in b) return month(b.Date);
    if ("AtAge" in b) return atAge(...b.AtAge);
    if ("AtDeath" in b) return atAge(b.AtDeath);
    const retiring = plan.people.find((p) => p.id === b.AtRetirement);
    return retiring && month(retiring.retirement);
  };
  const januaryAfter = (Math.floor(end / 12) + 1) * 12;

  return plan.streams.some((s) => {
    // A survivor share stops the full amount at the owner's death, and the
    // share that carries on ends with the plan.
    if (s.survivor_percentage !== null && s.owner !== null) return false;
    // So does someone's own pay that runs until they retire.
    const ownPay =
      s.direction === "Income" &&
      typeof s.end === "object" &&
      "AtRetirement" in s.end &&
      s.end.AtRetirement === s.owner;
    if (ownPay) return false;
    const from = resolve(s.start);
    const to = resolve(s.end);
    if (from === undefined || to === undefined) return false;
    return to > end && from < Math.min(to, januaryAfter);
  });
}

/**
 * The plan's part years, in order: none, one or two. Mirrors the engine's
 * calendar-year grid, which opens on the start month and closes streams at the
 * last death, the month of the death not counted.
 */
export function partialYears(plan: Plan): PartialYear[] {
  const start = plan.sim_config.start;
  // Months since year 0 of the last death, as in `Plan::end_month`.
  const end = Math.max(
    ...plan.people.map(
      (p) => (p.birth.year + p.life_expectancy_age) * 12 + p.birth.month - 1,
    ),
  );
  const endYear = Math.floor(end / 12);
  // The months of `year` that come before the last death.
  const through = (year: number) => (year === endYear && end % 12 > 0 ? end % 12 : 12);

  const years = [start.year];
  if (Number.isFinite(endYear) && endYear > start.year) years.push(endYear);
  return years.flatMap((year) => {
    const from = year === start.year ? start.month : 1;
    const to = through(year);
    if (from === 1 && to === 12) return [];
    return {
      year,
      months: to - from + 1,
      span: from === to ? MONTHS[from - 1] : `${MONTHS[from - 1]}–${MONTHS[to - 1]}`,
      flowsOnly: to < 12,
      runsOn: to < 12 && paysPast(plan, end),
    };
  });
}

export function partialYear(plan: Plan, year: number): PartialYear | null {
  return partialYears(plan).find((p) => p.year === year) ?? null;
}

/** "Dec only", "Sep–Dec", "part year": beside a year, where there is no room
 * for more. The last year names no months: it sits beside figures that cover
 * all of it, such as a required distribution or MAGI. */
export function partialShort(p: PartialYear): string {
  if (p.flowsOnly) return "part year";
  return p.months === 1 ? `${p.span} only` : p.span;
}

/** A year as a heading or a table cell names it. */
export function yearLabel(plan: Plan, year: number): string {
  const part = partialYear(plan, year);
  return part ? `${year} · ${partialShort(part)}` : `${year}`;
}

/** The year beside a figure the last death does not cut short: growth, or a
 * withdrawal that can be a whole year's required distribution. Only a part
 * first year marks it. */
export function wholeFigureYear(plan: Plan, year: number): string {
  return partialYear(plan, year)?.flowsOnly ? `${year}` : yearLabel(plan, year);
}

/** The sentence that says it in full. */
export function partialNote(p: PartialYear): string {
  const months = `${p.months} month${p.months === 1 ? "" : "s"} (${p.span})`;
  if (!p.flowsOnly) return `${p.year} covers ${months}.`;
  const flows = p.runsOn
    ? `Income and spending that end with the plan cover ${months} of ${p.year}.`
    : `Income and spending in ${p.year} cover ${months}.`;
  return `${flows} Growth and required withdrawals run to December.`;
}
