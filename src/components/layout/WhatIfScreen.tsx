import { useEffect, useId, useMemo, useState } from "react";
import { runProjection } from "../../lib/api";
import { alreadyRetiredNote } from "../../lib/currentSpending";
import { resultInputs } from "../../lib/planResults";
import { depletionYear as computeDepletionYear } from "../../lib/projection";
import {
  SS_TRUST_FUND_DEPLETION_YEAR,
  SS_TRUSTEES_PAYABLE_FRACTION,
} from "../../lib/socialSecurity";
import {
  applyOverrides,
  applyOverridesTo,
  BASELINE,
  fitOverrides,
  isBaseline,
  lifeExpectancyShiftBounds,
  MAX_INFLATION_SHIFT_BP,
  MAX_RETURN_SHIFT_BP,
  MAX_SPENDING_MULTIPLIER,
  MAX_VOLATILITY_MULTIPLIER,
  MIN_SPENDING_MULTIPLIER,
  MIN_SS_PAYABLE,
  MIN_VOLATILITY_MULTIPLIER,
  overrideLabels,
  retirementShiftBounds,
  savedSsPayable,
  ssCutYear,
  suggestScenarioName,
  type WhatIfOverrides,
} from "../../lib/whatIf";
import { usePlanStore } from "../../store/planStore";
import { useMonteCarloBatch } from "../../store/useMonteCarloBatch";
import { useWhatIfStore } from "../../store/whatIfStore";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { ComparisonChart } from "../charts/ComparisonChart";
import { ComparisonTable } from "../charts/ComparisonTable";
import {
  compareRows,
  compareSeriesDefs,
  comparisonSummary,
  mergeActiveBand,
} from "../charts/compareData";
import { WhyPathsFail } from "../charts/WhyPathsFail";
import { InfoTooltip } from "../inputs/fields";
import { useFocusReturn } from "./useFocusReturn";

// The What-if destination: a hypothetical you can drag back.
//
// Everything on this screen is session state. The settings are held in memory
// by `store/whatIfStore.ts`, so they are still there after a visit to another
// screen (#306); the draft plan is built by a pure function (`lib/whatIf.ts`),
// and the results come from `runProjection` / `useMonteCarloBatch` — none of
// which can write a file. They are deliberately kept out of the plan store:
// `updatePlan` debounces into `savePlan`, so anything that reached it would be
// on disk 300 ms later, and the one thing this screen promises is that it
// isn't. The single path to disk is Save as scenario, which the user asks for
// by name and which lands as a *new* file (`promoteToScenario`).
//
// The readout is the comparison view's, reused wholesale: the draft is
// weighed against the saved plan exactly the way one scenario is weighed
// against another, and a success rate should not read one way here and
// another way there.

/** Both plans' Monte Carlo answers come from one batch at one seed and one
 * path count, so the two success rates are measured against the same draws
 * and their difference means something. The saved plan's is usually the Plan
 * screen's own, not run again (#269). Seed and path count are the store's,
 * not this screen's: Re-roll moves both sides together (`rerollSeed` re-runs
 * the saved plan; this screen's key changes with it), and the path count
 * stays the one setting the app has. */
const BASE_ID = "base";
const DRAFT_ID = "draft";

/** How long the sliders have to stop moving before the draft is rebuilt.
 * A drag fires a change per pixel; this is what makes "live on release"
 * out of a live control. */
const SETTLE_MS = 220;

/** What the engine made of the hypothetical. */
interface Draft {
  /** The scenario the knobs were applied to. */
  scenario: string | null;
  /** The hypothetical it was asked about. */
  asked: Plan | null;
  projection: Projection | null;
  error: string | null;
}

const NO_DRAFT: Draft = { scenario: null, asked: null, projection: null, error: null };

/** The value once it has stopped changing for `ms`, or at once when `scope`
 * changes: what one scenario was settling on is nothing to show in another. */
function useSettled<T>(value: T, ms: number, scope: string | undefined): T {
  const [settled, setSettled] = useState({ value, scope });
  useEffect(() => {
    const timer = setTimeout(() => setSettled({ value, scope }), ms);
    return () => clearTimeout(timer);
  }, [value, scope, ms]);
  return settled.scope === scope ? settled.value : value;
}

/** One slider, with the saved plan's value marked on the track — the knob is
 * only legible as a *change* if where it started is visible. */
function Knob(props: {
  label: string;
  /** What the current value means, in words: the slider's own number is a
   * position, not a figure anyone wants to read. */
  display: string;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
  value: number;
  baseline: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const locked = props.min === props.max;
  const span = props.max - props.min;
  const tick = span === 0 ? 50 : ((props.baseline - props.min) / span) * 100;

  return (
    <div className="knob">
      <div className="knob-head">
        <label htmlFor={id}>
          {props.label}
          {props.tooltip && <InfoTooltip text={props.tooltip} />}
        </label>
        <span
          className={`knob-value ${props.value === props.baseline ? "" : "knob-moved"}`}
        >
          {props.display}
        </span>
      </div>
      <div className="knob-track">
        <input
          id={id}
          type="range"
          // Named explicitly rather than relying on the wrapping label: a
          // tooltip lives inside the label too, and would otherwise become
          // part of the control's accessible name — see SelectField.
          aria-label={props.label}
          min={props.min}
          max={props.max}
          step={props.step}
          value={props.value}
          disabled={locked}
          aria-valuetext={props.display}
          onChange={(e) => props.onChange(Number(e.currentTarget.value))}
        />
        <span className="knob-baseline" style={{ left: `${tick}%` }} aria-hidden="true" />
      </div>
      {props.hint && <p className="knob-hint">{props.hint}</p>}
    </div>
  );
}

export function WhatIfScreen() {
  const plan = usePlanStore((s) => s.plan);
  const baseProjection = usePlanStore((s) => s.projection);
  const baseMonteCarlo = usePlanStore((s) => s.monteCarlo);
  const baseMonteCarloStale = usePlanStore((s) => s.monteCarloStale);
  const realDollars = usePlanStore((s) => s.realDollars);
  const monteCarloPaths = usePlanStore((s) => s.monteCarloPaths);
  const taxFigures = usePlanStore((s) => s.taxFiguresRevision);
  const rerollSeed = usePlanStore((s) => s.rerollSeed);
  const runMonteCarloNow = usePlanStore((s) => s.runMonteCarloNow);
  const promoteToScenario = usePlanStore((s) => s.promoteToScenario);

  // The saved plan can move underneath this screen in two ways, and they want
  // opposite things.
  //
  // A different scenario: the knobs were dialled against a plan that is no
  // longer here, so `whatIfStore` resets them. (This is also what a promotion
  // lands in — the sandbox reopens on the scenario it just created, at rest.)
  //
  // The same scenario, edited since the knobs were last shown: the draft
  // re-derives from the new plan with the same knobs, which is right but
  // startling. The notice is what keeps "I didn't touch retirement, why did the
  // draft change?" from being a mystery.
  const kept = useWhatIfStore((s) => s.overrides);
  const drift = useWhatIfStore((s) => s.drift);
  const name = useWhatIfStore((s) => s.name);
  const showBand = useWhatIfStore((s) => s.showBand);
  const saving = useWhatIfStore((s) => s.saving);
  const rememberFocus = useFocusReturn(saving);
  const setOverrides = useWhatIfStore((s) => s.setOverrides);
  const follow = useWhatIfStore((s) => s.follow);
  const save = useWhatIfStore((s) => s.save);

  // Content keys rather than object identity: a rename hands the screen a new
  // plan and leaves every figure as it was, and dragging a slider back to
  // where it was should show the answer it already has, not run it again.
  const inputs = plan ? resultInputs(plan) : "";
  // Fitted while rendering, so that no draft is built from a knob this plan
  // can't take.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `inputs` stands for `plan`.
  const fit = useMemo(
    () => (plan ? fitOverrides(plan, kept) : { overrides: kept, moved: false }),
    [inputs, kept],
  );
  const overrides = fit.overrides;
  // Only while the screen shows something: a plan that can't project leaves it
  // mounted and blank, and fitting to that plan would lose settings for good.
  const showing = plan !== null && baseProjection !== null;
  useEffect(() => {
    if (showing) follow(inputs, fit);
  }, [showing, inputs, fit, follow]);

  // What the readout describes: the knobs after they have stopped moving.
  // Promotion reads this too, so the scenario saved is always the one whose
  // numbers were on screen.
  const draftOverrides = useSettled(overrides, SETTLE_MS, plan?.id);
  const atRest = isBaseline(draftOverrides);

  // The last answer, and the scenario it was asked of: after a switch the one
  // before's must not stand beside this one's figures (#246).
  const [draft, setDraft] = useState<Draft>(NO_DRAFT);
  const {
    asked,
    projection: draftProjection,
    error: draftError,
  } = draft.scenario === plan?.id ? draft : NO_DRAFT;
  const [projecting, setProjecting] = useState(false);

  // The name and dollar basis on this one may be old; nothing here reads them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `inputs` stands for `plan`.
  const draftPlan = useMemo(
    () => (plan ? applyOverrides(plan, draftOverrides) : null),
    [inputs, draftOverrides],
  );
  // What the two answers are found by. The base's is the one the Plan screen's
  // own answer goes by, so moving the first knob runs the draft alone (#269).
  const baseKey = inputs;
  const draftKey = useMemo(() => (draftPlan ? resultInputs(draftPlan) : ""), [draftPlan]);

  // Deterministic first and on its own: it is milliseconds of work where the
  // Monte Carlo pair is seconds, and the table's four left-hand columns
  // should not wait behind the three on the right.
  // biome-ignore lint/correctness/useExhaustiveDependencies: nothing here reads `taxFigures`, but the draft is projected under them.
  useEffect(() => {
    if (!draftPlan) return;
    let cancelled = false;
    setProjecting(true);
    runProjection(draftPlan)
      .then((projection) => {
        if (cancelled) return;
        setDraft({
          scenario: draftPlan.id,
          asked: draftPlan,
          projection,
          error: null,
        });
      })
      .catch((e: unknown) => {
        // The previous draft stays on screen behind the message. The sliders
        // are clamped to the rules that are about the dates they move (see
        // `retirementShiftBounds`), so this is the engine reporting a rule
        // that clamp does not know about — rare, and worth reading rather
        // than replacing the screen with.
        if (cancelled) return;
        setDraft((last) => ({
          scenario: draftPlan.id,
          asked: draftPlan,
          projection: last.scenario === draftPlan.id ? last.projection : null,
          error: String(e),
        }));
      })
      .finally(() => {
        if (!cancelled) setProjecting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [draftPlan, taxFigures]);

  // At rest the draft *is* the saved plan: both columns read the store's own
  // result, and the sandbox costs nothing until a knob moves.
  const batch = useMonteCarloBatch(
    plan && draftPlan
      ? [
          { key: baseKey, plan },
          { key: draftKey, plan: draftPlan },
        ]
      : [],
    !atRest && draftProjection !== null && draftError === null,
  );

  if (!plan || !baseProjection) return null;

  const baseMc = atRest ? baseMonteCarlo : batch.result(baseKey);
  const draftMc = atRest ? baseMonteCarlo : batch.result(draftKey);
  const stale = atRest ? baseMonteCarloStale : batch.needsRun;

  const changes = overrideLabels(plan, draftOverrides);
  const suggestedName = suggestScenarioName(plan, draftOverrides);
  const scenarioName = name ?? suggestedName;

  const setKnob = (patch: Partial<WhatIfOverrides>) => {
    setOverrides((current) => ({ ...current, ...patch }));
  };
  const setRetirementShift = (personId: string, value: number) => {
    setOverrides((current) => ({
      ...current,
      retirementShiftYears: { ...current.retirementShiftYears, [personId]: value },
    }));
  };

  const rows = draftProjection
    ? [
        { id: BASE_ID, projection: baseProjection },
        { id: DRAFT_ID, projection: draftProjection },
      ]
    : [{ id: BASE_ID, projection: baseProjection }];
  const series = compareSeriesDefs([
    { id: BASE_ID, name: plan.name },
    { id: DRAFT_ID, name: "What-if" },
  ]);
  const plainRows = compareRows(rows, realDollars);
  const bandOn = showBand && draftMc !== null;
  const chartRows = bandOn ? mergeActiveBand(plainRows, draftMc, realDollars) : plainRows;
  const summary = comparisonSummary(
    rows.map((r) => ({
      id: r.id,
      name: r.id === BASE_ID ? plan.name : "What-if",
      people: (r.id === BASE_ID ? plan : (asked ?? plan)).people,
      projection: r.projection,
      monteCarlo: r.id === BASE_ID ? baseMc : draftMc,
    })),
    BASE_ID,
    realDollars,
  );
  const draftDepletion = draftProjection ? computeDepletionYear(draftProjection) : null;

  // Only what the engine has run can be saved, and only if it is what the
  // knobs show. Until it answers for this draft, the answer at hand is about an
  // earlier one, and until the knobs settle, so is the draft.
  const accepted =
    overrides === draftOverrides && asked === draftPlan && draftError === null;

  const promote = () =>
    save(() =>
      promoteToScenario(scenarioName.trim(), (copy) =>
        applyOverridesTo(copy, draftOverrides),
      ),
    );

  const ssPayable = overrides.ssPayableFraction ?? savedSsPayable(plan);

  return (
    <main className="charts what-if">
      <section className="card what-if-knobs" aria-label="What-if controls">
        <div className="card-head">
          <h2>What-if</h2>
          <span className="card-spacer" />
          <button
            type="button"
            className="card-action"
            disabled={atRest && isBaseline(overrides)}
            onClick={() => setOverrides(() => BASELINE)}
          >
            Reset
          </button>
        </div>
        <p className="what-if-note">
          Nothing here is saved. {plan.name} on disk is untouched however far these go —
          until you save a hypothetical as a scenario of its own.
        </p>

        {drift && (
          <p className="banner what-if-drift" role="status">
            {plan.name} changed while this was open. The draft has been rebuilt from it
            {drift === "moved"
              ? ", and knobs that no longer fit it have been moved."
              : ", with the same knobs."}
          </p>
        )}

        <div className="knob-grid">
          {plan.people.map((person) => {
            const bounds = retirementShiftBounds(plan, person.id);
            const live = overrides.retirementShiftYears[person.id] ?? 0;
            return (
              <Knob
                key={person.id}
                label={`${person.name} retires`}
                display={
                  live === 0
                    ? `${person.retirement.year} (as saved)`
                    : `${person.retirement.year + live} (${live > 0 ? "+" : "−"}${Math.abs(live)}y)`
                }
                tooltip="Moves every stream anchored to this retirement with it."
                value={live}
                baseline={0}
                min={bounds.min}
                max={bounds.max}
                step={1}
                onChange={(value) => setRetirementShift(person.id, value)}
              />
            );
          })}

          <Knob
            label="Spending"
            display={`${Math.round(overrides.spendingMultiplier * 100)}% of plan`}
            value={overrides.spendingMultiplier}
            baseline={1}
            min={MIN_SPENDING_MULTIPLIER}
            max={MAX_SPENDING_MULTIPLIER}
            step={0.01}
            onChange={(value) => setKnob({ spendingMultiplier: value })}
          />

          <Knob
            label="Returns"
            display={
              overrides.returnShiftBp === 0
                ? "As assumed"
                : `${overrides.returnShiftBp > 0 ? "+" : "−"}${Math.abs(overrides.returnShiftBp)} bp`
            }
            tooltip="Shifts every strategy's expected return, deterministic projection and Monte Carlo alike. Nominal — move the inflation knob too if you meant a real-return change."
            value={overrides.returnShiftBp}
            baseline={0}
            min={-MAX_RETURN_SHIFT_BP}
            max={MAX_RETURN_SHIFT_BP}
            step={10}
            onChange={(value) => setKnob({ returnShiftBp: value })}
          />

          <Knob
            label="Volatility"
            display={`×${overrides.volatilityMultiplier.toFixed(2)}`}
            tooltip="Monte Carlo only — the deterministic projection, and the year it depletes, never read volatility."
            value={overrides.volatilityMultiplier}
            baseline={1}
            min={MIN_VOLATILITY_MULTIPLIER}
            max={MAX_VOLATILITY_MULTIPLIER}
            step={0.05}
            onChange={(value) => setKnob({ volatilityMultiplier: value })}
          />

          <Knob
            label="Inflation"
            tooltip="Social Security's cost-of-living rate moves with it, a benefit's own rate included. A pension or other stream with a set increase keeps it."
            display={
              overrides.inflationShiftBp === 0
                ? "As assumed"
                : `${overrides.inflationShiftBp > 0 ? "+" : "−"}${Math.abs(overrides.inflationShiftBp)} bp`
            }
            value={overrides.inflationShiftBp}
            baseline={0}
            min={-MAX_INFLATION_SHIFT_BP}
            max={MAX_INFLATION_SHIFT_BP}
            step={10}
            onChange={(value) => setKnob({ inflationShiftBp: value })}
          />

          <Knob
            label="Everyone lives"
            display={
              overrides.lifeExpectancyShiftYears === 0
                ? "To the ages on the plan"
                : `${overrides.lifeExpectancyShiftYears > 0 ? "+" : "−"}${Math.abs(overrides.lifeExpectancyShiftYears)} years`
            }
            tooltip="Moves the plan's horizon, and the survivor transition with it."
            value={overrides.lifeExpectancyShiftYears}
            baseline={0}
            min={lifeExpectancyShiftBounds(plan).min}
            max={lifeExpectancyShiftBounds(plan).max}
            step={1}
            onChange={(value) => setKnob({ lifeExpectancyShiftYears: value })}
          />

          <Knob
            label="Social Security pays"
            display={
              ssPayable === 1
                ? "In full"
                : `${Math.round(ssPayable * 100)}% from ${ssCutYear(plan)}`
            }
            hint="Of scheduled benefits, survivor benefits included."
            tooltip={`The Trustees project the trust funds run dry in ${SS_TRUST_FUND_DEPLETION_YEAR}, leaving about ${Math.round(SS_TRUSTEES_PAYABLE_FRACTION * 100)}% payable unless Congress acts.`}
            value={ssPayable}
            baseline={savedSsPayable(plan)}
            min={Math.min(MIN_SS_PAYABLE, savedSsPayable(plan))}
            max={1}
            step={0.01}
            onChange={(value) =>
              setKnob({
                // Back on the saved figure is back at rest, so the sandbox
                // reuses the saved plan's own result rather than re-running it.
                ssPayableFraction: value === savedSsPayable(plan) ? null : value,
              })
            }
          />
        </div>
      </section>

      <section className="card" aria-label="What-if results">
        <div className="card-head">
          <h2>{changes.length === 0 ? "Nothing changed yet" : "This hypothetical"}</h2>
          <span className="card-spacer" />
          <button
            type="button"
            className="card-action"
            disabled={batch.progress !== null || batch.waiting}
            title="Draw a fresh set of random paths — both sides at once, so the comparison holds"
            onClick={rerollSeed}
          >
            Re-roll
          </button>
          <button
            type="button"
            role="switch"
            className="chart-switch"
            aria-checked={bandOn}
            disabled={draftMc === null}
            onClick={() => useWhatIfStore.setState({ showBand: !showBand })}
          >
            Monte Carlo
            <span className="chart-switch-track" aria-hidden="true">
              <span className="chart-switch-knob" />
            </span>
          </button>
        </div>

        {changes.length === 0 ? (
          <p className="what-if-note">
            Move a knob above. Both sides are simulated at the same seed and path count,
            so the difference between them is the change and not the draw.
          </p>
        ) : (
          <ul className="what-if-changes">
            {changes.map((change) => (
              <li key={change}>{change}</li>
            ))}
          </ul>
        )}

        {draftError && (
          <p role="alert" className="banner critical">
            This combination isn't a plan the engine will run:
            {"\n"}
            {draftError}
          </p>
        )}

        <div className={projecting ? "refreshing" : ""}>
          <div className="compare-controls">
            <span className="what-if-basis">
              {realDollars ? "today's dollars · deflated" : "nominal dollars"}
            </span>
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
              stale && (
                <span className="compare-run">
                  <span>
                    {monteCarloPaths !== null &&
                      `${monteCarloPaths.toLocaleString()} paths a side.`}
                  </span>
                  <button
                    type="button"
                    className="tile-button"
                    disabled={batch.waiting}
                    onClick={atRest ? runMonteCarloNow : batch.run}
                  >
                    Run
                  </button>
                </span>
              )
            )}
          </div>

          <ComparisonChart
            rows={chartRows}
            series={series}
            showBand={bandOn}
            bandLabel="What-if: 10th–90th percentile"
          />
          <ComparisonTable rows={summary} monteCarloPending={batch.pending} />
        </div>

        <div className="what-if-promote">
          <label htmlFor="what-if-name">Save as scenario</label>
          <input
            id="what-if-name"
            type="text"
            value={scenarioName}
            onChange={(e) => useWhatIfStore.setState({ name: e.currentTarget.value })}
          />
          <button
            type="button"
            disabled={atRest || !accepted || saving || scenarioName.trim() === ""}
            onClick={() => {
              rememberFocus();
              void promote();
            }}
          >
            Save
          </button>
          <p className="knob-hint">
            {draftError
              ? "Save is off: the engine won't run this combination. The reason is above the chart."
              : `Copies ${plan.name}, applies these changes to the copy, and switches to it. The plan you started from is left exactly as it is.`}
          </p>
        </div>
      </section>

      <WhyPathsFail
        result={draftMc}
        depletionYear={draftDepletion}
        stale={stale}
        alreadyRetired={alreadyRetiredNote(draftPlan ?? plan)}
      />
    </main>
  );
}
