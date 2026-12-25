import { useEffect, useMemo, useRef, useState } from "react";
import { loadPlanNamed, type ProjectionResult, runProjections } from "../../lib/api";
import { yearMonth } from "../../lib/format";
import { resultInputs } from "../../lib/planResults";
import { usePlanStore } from "../../store/planStore";
import { useMonteCarloBatch } from "../../store/useMonteCarloBatch";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { ComparisonChart } from "../charts/ComparisonChart";
import { ComparisonTable } from "../charts/ComparisonTable";
import {
  comparedIds,
  compareRows,
  compareSeriesDefs,
  comparisonSummary,
  MAX_COMPARE,
  mergeActiveBand,
} from "../charts/compareData";

interface ScenarioResult {
  id: string;
  name: string;
  plan: Plan;
  projection: Projection | null;
  error: string | null;
}

export function ComparisonView() {
  const scenarios = usePlanStore((s) => s.scenarios);
  const activePlan = usePlanStore((s) => s.plan);
  const realDollars = usePlanStore((s) => s.realDollars);
  const monteCarloPaths = usePlanStore((s) => s.monteCarloPaths);
  const taxFigures = usePlanStore((s) => s.taxFiguresRevision);
  const household = usePlanStore((s) => s.householdRevision);

  // What was ticked, and in which household: only that household's scenarios
  // are offered, so a selection made in another one says nothing here.
  const [selection, setSelection] = useState<{ household: string; ids: string[] }>();
  const [results, setResults] = useState<ScenarioResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [showBand, setShowBand] = useState(false);

  const activeId = activePlan?.id;
  // The store replaces the plan object on every edit, so what is loaded again
  // goes by what the figures are worked out from: a rename moves none.
  const activeInputs = activePlan ? resultInputs(activePlan) : "";
  const latestActive = useRef(activePlan);
  latestActive.current = activePlan;
  // What a scenario's Monte Carlo answer is found by. It goes by the plan that
  // was loaded, which is the one the run is given, not by what the store holds
  // now: the two differ until the reload lands. By contents, not id, because a
  // new scenario can take a deleted one's.
  const keyFor = (r: ScenarioResult) => resultInputs(r.plan);

  // Scenarios are comparable because they share one household's people and
  // balances, so only the open one's household is offered (#266). The open
  // scenario is off the list for a moment while it is being deleted, and then
  // nothing is offered: what was last ticked may be another household's.
  const householdId = scenarios.find((s) => s.id === activeId)?.household_id;
  const offered = scenarios.filter((s) => s.household_id === householdId);
  const selectedIds =
    selection && selection.household === householdId ? selection.ids : [];

  // Default to the active scenario plus as many others as fit the cap —
  // set once per household, not on every list refresh, so a rename or a
  // duplicate made elsewhere doesn't silently change what's selected here.
  useEffect(() => {
    if (!activeId || !householdId || offered.length < 2 || selectedIds.length > 0) {
      return;
    }
    const others = offered.map((s) => s.id).filter((id) => id !== activeId);
    setSelection({
      household: householdId,
      ids: [activeId, ...others].slice(0, MAX_COMPARE),
    });
  }, [activeId, householdId, offered, selectedIds]);

  // `selectedIds` is what was ticked; `compared` is what of it still exists.
  // Keyed by the joined ids so a list refresh that changes nothing doesn't
  // rerun every projection. A lone scenario has nothing to be compared with.
  const offeredKey = offered.map((s) => s.id).join("\n");
  const comparedKey =
    activeId && offered.length > 1
      ? comparedIds(selectedIds, offeredKey.split("\n"), activeId).join("\n")
      : "";
  const compared = useMemo(
    () => (comparedKey ? comparedKey.split("\n") : []),
    [comparedKey],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `activeInputs` stands for the open plan, read through a ref. Nothing here reads `taxFigures` or `household`, but every projection is worked out under the figures, and the other scenarios are read again when their file is rewritten.
  useEffect(() => {
    const active = latestActive.current;
    if (!active || compared.length === 0) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const plans: Plan[] = await Promise.all(
          compared.map((id) => (id === active.id ? active : loadPlanNamed(id))),
        );
        const projections = await runProjections(plans);
        if (cancelled) return;
        const isOk = (r: ProjectionResult): r is { Ok: Projection } => "Ok" in r;
        setResults(
          plans.map((plan, i) => {
            const result = projections[i];
            return {
              id: plan.id,
              name: plan.name,
              plan,
              projection: result && isOk(result) ? result.Ok : null,
              error: result && !isOk(result) ? result.Err : null,
            };
          }),
        );
      } catch (e) {
        if (!cancelled) setError(String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeInputs, compared, taxFigures, household]);

  // Only what is still compared: after a switch of household the last one's
  // figures are still held until the new ones land. The open scenario's name
  // is as it is now, since renaming it loads nothing again.
  const named = results
    .filter((r) => compared.includes(r.id))
    .map((r) =>
      activePlan && r.id === activePlan.id ? { ...r, name: activePlan.name } : r,
    );
  const projectable = named.filter((r) => r.projection);

  // Monte Carlo runs only once the deterministic table is on screen: the
  // four deterministic columns are milliseconds of work and should not wait
  // behind seconds of sampling. Answers are kept per scenario, so ticking a
  // fifth runs that one only.
  const batch = useMonteCarloBatch(
    projectable.map((r) => ({ key: keyFor(r), plan: r.plan })),
    !loading,
  );
  const monteCarloFor = (id: string) => {
    const scenario = projectable.find((r) => r.id === id);
    return scenario ? batch.result(keyFor(scenario)) : null;
  };

  if (!activePlan || !householdId || offered.length < 2) return null;

  const toggle = (id: string, checked: boolean) => {
    if (checked) {
      if (!compared.includes(id) && compared.length < MAX_COMPARE) {
        setSelection({ household: householdId, ids: [...compared, id] });
      }
    } else {
      setSelection({ household: householdId, ids: compared.filter((x) => x !== id) });
    }
  };

  const ok = projectable;
  const series = compareSeriesDefs(ok);
  const baseMonteCarlo = monteCarloFor(activePlan.id);
  const bandOn = showBand && baseMonteCarlo !== null;
  const plainRows = compareRows(
    ok.map((r) => ({ id: r.id, projection: r.projection! })),
    realDollars,
  );
  const rows = bandOn
    ? mergeActiveBand(plainRows, baseMonteCarlo, realDollars)
    : plainRows;
  const summary = comparisonSummary(
    ok.map((r) => ({
      id: r.id,
      name: r.name,
      people: r.plan.people,
      projection: r.projection!,
      monteCarlo: monteCarloFor(r.id),
    })),
    activePlan.id,
    realDollars,
  );
  const failed = named.filter((r) => r.error);
  const baseFailed = failed.some((r) => r.id === activePlan.id);

  return (
    <section className="card compare-view">
      <div className="card-head">
        <h2>Compare scenarios</h2>
        {/* The chart and table are both in these; worded as on the other
            screens, since the switch is long scrolled past (#309). */}
        <span className="card-note">
          {realDollars ? "today's dollars · deflated" : "nominal dollars"}
        </span>
      </div>
      <p className="compare-hint">
        {baseFailed
          ? `${activePlan.name} is the base, but it can't be projected, so the others have nothing to be measured against.`
          : `${activePlan.name} is the base — other scenarios are shown relative to it.`}
        {offered.length > MAX_COMPARE && ` Up to ${MAX_COMPARE} at a time.`}
      </p>
      {/* Every scenario compared here is a projection of the same household's
          balances (#110) — a record of what the numbers were computed from,
          same as the report header. */}
      <p className="compare-hint">
        Balances as of {yearMonth(activePlan.sim_config.start)}
      </p>
      <div className="compare-picker">
        {offered.map((s) => {
          const checked = compared.includes(s.id);
          const isBase = s.id === activePlan.id;
          return (
            <label key={s.id}>
              <input
                type="checkbox"
                checked={checked}
                disabled={isBase || (!checked && compared.length >= MAX_COMPARE)}
                onChange={(e) => toggle(s.id, e.currentTarget.checked)}
              />
              {s.name}
            </label>
          );
        })}
      </div>

      {error && (
        <p role="alert" className="banner critical">
          {error}
        </p>
      )}
      {/* The open scenario's own reason is in the shell's banner. */}
      {failed
        .filter((f) => f.id !== activePlan.id)
        .map((f) => (
          <p role="alert" className="banner critical" key={f.id}>
            {f.name}: {f.error}
          </p>
        ))}

      {ok.length === 0 ? (
        <p className="empty-state">
          {loading
            ? "Projecting…"
            : failed.length > 0
              ? "None of these scenarios can be projected."
              : "Select at least one scenario to compare."}
        </p>
      ) : (
        <div className={loading ? "refreshing" : ""}>
          <div className="compare-controls">
            <label>
              <input
                type="checkbox"
                checked={showBand}
                disabled={baseMonteCarlo === null}
                onChange={(e) => setShowBand(e.currentTarget.checked)}
              />
              Show {activePlan.name}'s 10th–90th percentile range
            </label>
            {batch.progress ? (
              <span className="compare-run">
                <span
                  role="progressbar"
                  aria-label="Monte Carlo progress"
                  aria-valuenow={batch.progress.completed}
                  aria-valuemin={0}
                  aria-valuemax={batch.progress.total}
                >
                  {batch.progress.completed.toLocaleString()} of{" "}
                  {batch.progress.total.toLocaleString()} paths
                </span>
                <button type="button" className="tile-button" onClick={batch.cancel}>
                  Cancel
                </button>
              </span>
            ) : (
              batch.needsRun && (
                <span className="compare-run">
                  <span>
                    {monteCarloPaths !== null &&
                      `${(monteCarloPaths * batch.missing).toLocaleString()} paths across ${batch.missing} ${batch.missing === 1 ? "scenario" : "scenarios"}.`}
                  </span>
                  <button
                    type="button"
                    className="tile-button"
                    disabled={batch.waiting}
                    onClick={batch.run}
                  >
                    Run
                  </button>
                </span>
              )
            )}
          </div>
          <ComparisonChart rows={rows} series={series} showBand={bandOn} />
          <ComparisonTable rows={summary} monteCarloPending={batch.pending} />
        </div>
      )}
    </section>
  );
}
