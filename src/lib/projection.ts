import type { Projection } from "../types/generated/Projection";

/** The year funds ran out, or `null` if the plan never depletes. */
export function depletionYear(projection: Projection): number | null {
  const depletion = projection.warnings.find(
    (w): w is { DepletedFunds: { period: number } } =>
      typeof w === "object" && "DepletedFunds" in w,
  );
  return depletion
    ? (projection.snapshots[depletion.DepletedFunds.period]?.period_start.year ?? null)
    : null;
}

/**
 * `year`, moved inside the projection's years. A year picked before the plan
 * was shortened, or before another scenario was opened, can lie outside them,
 * and no screen has anything to show for one that does (#263).
 */
export function yearInside(projection: Projection, year: number): number {
  const first = projection.snapshots[0]?.period_start.year;
  const last = projection.snapshots[projection.snapshots.length - 1]?.period_start.year;
  if (first === undefined || last === undefined) return year;
  return Math.min(last, Math.max(first, year));
}
