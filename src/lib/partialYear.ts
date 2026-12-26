import type { Plan } from "../types/generated/Plan";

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
    };
  });
}

export function partialYear(plan: Plan, year: number): PartialYear | null {
  return partialYears(plan).find((p) => p.year === year) ?? null;
}

/** "Dec only", "Sep–Dec": beside a year, where there is no room for more. */
export function partialShort(p: PartialYear): string {
  return p.months === 1 ? `${p.span} only` : p.span;
}

/** A year as a heading or a table cell names it. */
export function yearLabel(plan: Plan, year: number): string {
  const part = partialYear(plan, year);
  return part ? `${year} · ${partialShort(part)}` : `${year}`;
}

/** The sentence that says it in full. */
export function partialNote(p: PartialYear): string {
  const months = `${p.months} month${p.months === 1 ? "" : "s"} (${p.span})`;
  return p.flowsOnly
    ? `Income and spending in ${p.year} cover ${months}. Growth and required withdrawals run to December.`
    : `${p.year} covers ${months}.`;
}
