import { balanceDivisor, flowDivisor } from "../../lib/deflate";
import { depletionYear } from "../../lib/projection";
import type { MonteCarloResult } from "../../types/generated/MonteCarloResult";
import type { Person } from "../../types/generated/Person";
import type { Projection } from "../../types/generated/Projection";
import { fanRows } from "./monteCarloData";
import { successMargin } from "./planData";

// Comparing net worth across scenarios, not accounts within one — a
// separate palette assignment from chartData.ts's per-account series, but
// the same fixed categorical color slots and the same "fold extras into
// Other" discipline (here: a hard cap instead, since scenarios are
// deliberately chosen one at a time rather than derived from a plan).
export const MAX_COMPARE = 5;

/** What is actually compared, given what was ticked: the ticked scenarios
 * among `scenarioIds`, which are those on offer, led by the active one, which
 * is always the base. The selection outlives the scenario list — deleting a
 * scenario (the active one included, which also hands "active" to another)
 * would otherwise leave an id behind that no longer loads. An empty list is
 * read as "not loaded yet", not "everything was deleted", so a list refresh
 * can't wipe the selection. */
export function comparedIds(
  selected: readonly string[],
  scenarioIds: readonly string[],
  activeId: string,
): string[] {
  if (selected.length === 0) return [];
  const exists = new Set(scenarioIds);
  const kept = selected.filter(
    (id) => id !== activeId && (scenarioIds.length === 0 || exists.has(id)),
  );
  return [activeId, ...kept].slice(0, MAX_COMPARE);
}

export interface CompareSeriesDef {
  key: string; // scenario id
  label: string; // scenario name
  color: string;
}

export function compareSeriesDefs(
  scenarios: readonly { id: string; name: string }[],
): CompareSeriesDef[] {
  return scenarios.map((s, i) => ({
    key: s.id,
    label: s.name,
    color: `var(--series-${i + 1})`,
  }));
}

export interface CompareRow {
  year: number;
  // null where a scenario's plan has already ended for that year — kept as
  // a gap rather than 0, so the line stops instead of dropping to the axis.
  [scenarioId: string]: number | null;
}

interface ScenarioProjection {
  id: string;
  projection: Projection;
}

/** One row per year across every scenario's simulated range (a year-keyed
 * outer join, not index alignment — scenarios can start or end in
 * different years). Each scenario is deflated by its own factors, since
 * scenarios can carry different inflation assumptions. */
export function compareRows(
  scenarios: readonly ScenarioProjection[],
  realDollars: boolean,
): CompareRow[] {
  const byYear = scenarios.map(({ id, projection }) => {
    const snapshots = new Map(projection.snapshots.map((s) => [s.period_start.year, s]));
    return { id, snapshots };
  });

  const years = new Set<number>();
  for (const { snapshots } of byYear) {
    for (const year of snapshots.keys()) years.add(year);
  }

  return [...years]
    .sort((a, b) => a - b)
    .map((year) => {
      const row: CompareRow = { year };
      for (const { id, snapshots } of byYear) {
        const snap = snapshots.get(year);
        row[id] = snap ? snap.net_worth / balanceDivisor(snap, realDollars) : null;
      }
      return row;
    });
}

/** Folds the *active* scenario's p10–p90 band into the comparison rows, by
 * year — `CompareRow`'s index signature already admits extra numeric series,
 * so the band rides along as two more keys, exactly as `mergeFan` does for
 * the projection chart.
 *
 * One scenario's band, not every scenario's: five overlapping translucent
 * ranges are a wash of color nobody can read a number out of. The base is the
 * scenario the others are being weighed against, so it is the one whose
 * spread is worth seeing.
 *
 * Merged by year rather than by index because `compareRows` is a year-keyed
 * outer join — scenarios can start and end in different years, and the band's
 * own scenario need not span the widest range.
 */
export function mergeActiveBand(
  rows: CompareRow[],
  monteCarlo: MonteCarloResult,
  realDollars: boolean,
): CompareRow[] {
  const band = new Map(fanRows(monteCarlo, realDollars).map((f) => [f.year, f]));
  return rows.map((row) => {
    const f = band.get(row.year);
    // Null, not 0, for a year the band does not cover: the area should stop,
    // not collapse onto the axis.
    return { ...row, bandBase: f?.outerBase ?? null, bandHeight: f?.outerBand ?? null };
  });
}

/** How the year a difference from the base is taken in was chosen: the two
 * plans' last, both ending in one month; the last year both cover in full; or,
 * with no full year in common, the last both reach, which only part covers. */
export type ComparedAs = "end" | "fullYear" | "partYear";

export interface ComparisonSummaryRow {
  id: string;
  name: string;
  isBase: boolean;
  /** Net worth at the end of this scenario's own plan. */
  finalNetWorth: number | null;
  /** The last year of this scenario's own plan, which `finalNetWorth` and
   * `p10AtEnd` are read at. */
  endYear: number | null;
  /** Net worth less the base's, both at `comparedYear`: not the difference of
   * the two `finalNetWorth`s when the plans end in different years. Null when
   * there is no base to measure against. */
  deltaVsBase: number | null;
  /** The year `deltaVsBase` is taken in (#265), chosen as `comparedAs` says.
   * Two plans of different lengths measured at their own ends would differ by
   * the years one of them has and the other hasn't. */
  comparedYear: number | null;
  comparedAs: ComparedAs | null;
  depletionYear: number | null;
  /** Income tax only; the early-withdrawal penalty is `lifetimePenalty`. */
  lifetimeTaxes: number;
  lifetimePenalty: number;
  /** Null where this scenario has no Monte Carlo result — the batch has not
   * landed yet, or this scenario's own run failed. The table shows "—", as
   * the headline tile does. */
  successRate: number | null;
  /** Sampling error on `successRate` at the path count behind it, from the
   * same Wilson interval the tile uses (`planData.successMargin`). */
  successMargin: number | null;
  /** Success rate minus the base's, as a fraction. Null for the base row and
   * wherever either side is missing.
   *
   * Deliberately carries no margin of its own. Every scenario in a batch runs
   * at the same seed, so the two rates are measured against the same draws and
   * this difference is far sharper than `successMargin` on either side would
   * suggest — printing ±2 pts beside a +4 pt delta would read as "no
   * difference" when there is one. The honest paired margin is not derivable
   * from two aggregate results, so none is claimed. */
  successDeltaVsBase: number | null;
  /** Net worth at plan end in the 10th-percentile path — the bad-but-not-
   * worst case the deterministic end balance cannot show. */
  p10AtEnd: number | null;
}

/** Net worth at the end of each year of a projection. */
function netWorthByYear(
  projection: Projection,
  realDollars: boolean,
): Map<number, number> {
  return new Map(
    projection.snapshots.map((s) => [
      s.period_start.year,
      s.net_worth / balanceDivisor(s, realDollars),
    ]),
  );
}

function lifetimeTaxes(projection: Projection, realDollars: boolean): number {
  return projection.snapshots.reduce(
    (sum, s) =>
      sum + (s.taxes - s.early_withdrawal_penalty) / flowDivisor(s, realDollars),
    0,
  );
}

function lifetimePenalty(projection: Projection, realDollars: boolean): number {
  return projection.snapshots.reduce(
    (sum, s) => sum + s.early_withdrawal_penalty / flowDivisor(s, realDollars),
    0,
  );
}

/** The 10th-percentile net worth at this scenario's own last period — "at
 * end" means each scenario's end, as for `finalNetWorth`; only the difference
 * from the base is taken in a year both have. Deflated by that period's own
 * end-of-period factor, since scenarios can carry different inflation
 * assumptions. */
function p10AtEnd(monteCarlo: MonteCarloResult, realDollars: boolean): number | null {
  const last = monteCarlo.percentiles[monteCarlo.percentiles.length - 1];
  if (!last) return null;
  return last.p10 / balanceDivisor(last, realDollars);
}

/** Mirrors the engine's `Plan::end_month`: the last death in the household,
 * which income and spending stop before. */
function planEndMonth(people: readonly Person[]): number {
  return Math.max(
    ...people.map((p) => (p.birth.year + p.life_expectancy_age) * 12 + p.birth.month - 1),
  );
}

/** The year two plans are compared in, out of those both reach, given the
 * month each ends. */
function comparedAt(
  shared: readonly number[],
  end: number,
  baseEnd: number,
): { year: number; as: ComparedAs } | null {
  if (shared.length === 0) return null;
  const last = Math.max(...shared);
  // Plans ending in one month cover the same months of their last year, so it
  // compares fairly though it may not be a whole one.
  if (end === baseEnd) return { year: last, as: "end" };
  // A year is covered in full when neither plan ends before the next January.
  // The first year counts, though it may begin mid-year: every scenario
  // compared starts in the household's as-of month, so both have the same
  // months of it.
  const full = shared.filter((year) => (year + 1) * 12 <= Math.min(end, baseEnd));
  return full.length > 0
    ? { year: Math.max(...full), as: "fullYear" }
    : { year: last, as: "partYear" };
}

interface ScenarioSummaryInput {
  id: string;
  name: string;
  /** The people of the plan `projection` was worked out from. */
  people: readonly Person[];
  projection: Projection;
  /** This scenario's Monte Carlo result, or null while the batch is still
   * running or if this scenario's run failed. The deterministic columns do
   * not wait on it. */
  monteCarlo: MonteCarloResult | null;
}

/** Per-scenario headline numbers for the comparison table, plus each
 * scenario's net worth and success rate relative to `baseId` — the plan the
 * user is weighing variants against, not necessarily the first or largest
 * one.
 *
 * Every figure covers the scenario's own whole plan except `deltaVsBase`,
 * which is taken in `comparedYear`. */
export function comparisonSummary(
  scenarios: readonly ScenarioSummaryInput[],
  baseId: string,
  realDollars: boolean,
): ComparisonSummaryRow[] {
  const base = scenarios.find((s) => s.id === baseId);
  const baseByYear = base ? netWorthByYear(base.projection, realDollars) : null;
  const baseSuccess = base?.monteCarlo?.success_rate ?? null;
  const baseEnd = base ? planEndMonth(base.people) : null;

  return scenarios.map((s) => {
    const byYear = netWorthByYear(s.projection, realDollars);
    const years = [...byYear.keys()];
    const endYear = years.length > 0 ? Math.max(...years) : null;
    const shared = years.filter((year) => baseByYear?.has(year));
    const compared =
      baseEnd === null ? null : comparedAt(shared, planEndMonth(s.people), baseEnd);
    const comparedYear = compared?.year ?? null;
    const at = (values: Map<number, number> | null, year: number | null) =>
      year === null ? undefined : values?.get(year);
    const own = at(byYear, comparedYear);
    const theirs = at(baseByYear, comparedYear);
    const mc = s.monteCarlo;
    const isBase = s.id === baseId;
    return {
      id: s.id,
      name: s.name,
      isBase,
      finalNetWorth: at(byYear, endYear) ?? null,
      endYear,
      deltaVsBase: own === undefined || theirs === undefined ? null : own - theirs,
      comparedYear,
      comparedAs: compared?.as ?? null,
      depletionYear: depletionYear(s.projection),
      lifetimeTaxes: lifetimeTaxes(s.projection, realDollars),
      lifetimePenalty: lifetimePenalty(s.projection, realDollars),
      successRate: mc ? mc.success_rate : null,
      successMargin: mc ? successMargin(mc.success_rate, mc.n_paths) : null,
      successDeltaVsBase:
        mc && baseSuccess !== null && !isBase ? mc.success_rate - baseSuccess : null,
      p10AtEnd: mc ? p10AtEnd(mc, realDollars) : null,
    };
  });
}
