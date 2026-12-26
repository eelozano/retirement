import { useMemo, useState } from "react";
import { currencyCompact, yearMonth } from "../../lib/format";
import { partialYear, yearLabel } from "../../lib/partialYear";
import { depletionYear as computeDepletionYear, yearInside } from "../../lib/projection";
import { readableWarnings } from "../../lib/warnings";
import { usePlanStore } from "../../store/planStore";
import { cashFlowRows, cashFlowSummary } from "../charts/cashFlowData";
import { chartRows, seriesDefs } from "../charts/chartData";
import { DataTable } from "../charts/DataTable";
import { HeadlineTiles } from "../charts/HeadlineTiles";
import { fanRows } from "../charts/monteCarloData";
import { NetWorthLegend } from "../charts/NetWorthLegend";
import { mergeFan, ProjectionChart } from "../charts/ProjectionChart";
import {
  DETERMINISTIC_LINE_NOTE,
  defaultPinYear,
  hasVolatility,
  headlineMetrics,
  milestones,
  yearDetail,
} from "../charts/planData";
import { WhyPathsFail } from "../charts/WhyPathsFail";
import { YearBalances } from "../charts/YearBalances";
import { YearInspector } from "../charts/YearInspector";
import { InfoTooltip } from "../inputs/fields";
import { StatusBand } from "./StatusBand";

// The default destination, in four zones:
//   0  status band — always present, one sentence
//   1  headline — three numbers, zero clicks
//   2  projection + year inspector
//   3  supporting detail, below the fold

export function PlanScreen(props: {
  onOpenCashFlow: () => void;
  onOpenAccounts: () => void;
  onOpenRefresh: () => void;
}) {
  const plan = usePlanStore((s) => s.plan);
  const projection = usePlanStore((s) => s.projection);
  const monteCarlo = usePlanStore((s) => s.monteCarlo);
  const projecting = usePlanStore((s) => s.projecting);
  const realDollars = usePlanStore((s) => s.realDollars);
  const showBand = usePlanStore((s) => s.showMonteCarloBand);
  const setShowBand = usePlanStore((s) => s.setShowMonteCarloBand);
  const monteCarloStale = usePlanStore((s) => s.monteCarloStale);
  const monteCarloRun = usePlanStore((s) => s.monteCarloRun);
  const runMonteCarloNow = usePlanStore((s) => s.runMonteCarloNow);
  const cancelMonteCarlo = usePlanStore((s) => s.cancelMonteCarlo);
  const rerollSeed = usePlanStore((s) => s.rerollSeed);

  const [hoverYear, setHoverYear] = useState<number | null>(null);
  const [pinnedYear, setPinnedYear] = useState<number | null>(null);

  const series = useMemo(() => (plan ? seriesDefs(plan) : []), [plan]);
  const rows = useMemo(
    () => (plan && projection ? chartRows(plan, projection, realDollars) : []),
    [plan, projection, realDollars],
  );
  // A simulation run before the plan was lengthened or shortened has no
  // figure for some of its years, so it is left off until it is run again.
  const bandFits = monteCarlo !== null && monteCarlo.percentiles.length === rows.length;
  const chartData = useMemo(
    () =>
      bandFits && monteCarlo ? mergeFan(rows, fanRows(monteCarlo, realDollars)) : rows,
    [rows, monteCarlo, bandFits, realDollars],
  );

  const depletionYear = projection ? computeDepletionYear(projection) : null;

  const metrics = useMemo(
    () =>
      plan && projection
        ? headlineMetrics(
            plan,
            projection,
            monteCarlo,
            depletionYear,
            realDollars,
            monteCarloStale,
          )
        : null,
    [plan, projection, monteCarlo, depletionYear, realDollars, monteCarloStale],
  );

  const warnings = useMemo(
    () => (plan && projection ? readableWarnings(plan, projection) : []),
    [plan, projection],
  );

  const stones = useMemo(
    () =>
      plan && projection ? milestones(plan, projection, depletionYear, realDollars) : [],
    [plan, projection, depletionYear, realDollars],
  );

  if (!plan || !projection || !metrics) return null;

  // Three real numbers on the entry card, so the inversion is legible before
  // anyone clicks through.
  const flows = cashFlowRows(projection, realDollars);
  // A part year's income and outflow would read as a year's (#262).
  const firstFlow = flows.find((f) => !partialYear(plan, f.year)) ?? flows[0];
  const summary = cashFlowSummary(flows);
  const atCrossover = flows.find((f) => f.year === summary.crossoverYear);
  // Withdrawals that never overtake income still happen, so the third number
  // is then the largest of them (#260). Emptied accounts pay out nothing,
  // which is not income staying ahead: a plan that runs out says so.
  const runsOut =
    depletionYear !== null ? `Runs out of money in ${depletionYear}.` : null;
  // The last year's withdrawals can be a whole year's required distribution
  // although its spending stops short, so they are not called a part's (#262).
  const withdrawalYear = (y: number) =>
    partialYear(plan, y)?.flowsOnly ? `${y}` : yearLabel(plan, y);
  const drawn = atCrossover
    ? {
        label: `Withdrawals ${withdrawalYear(atCrossover.year)}`,
        value: atCrossover.withdrawals,
      }
    : summary.peakWithdrawalYear !== null
      ? {
          label: `Largest withdrawal ${withdrawalYear(summary.peakWithdrawalYear)}`,
          value: summary.peakWithdrawal,
          note:
            runsOut ??
            (summary.withdrawalsPassedIncome
              ? "Income stays ahead, RMDs aside."
              : "Income stays ahead."),
        }
      : { label: "Withdrawals", value: 0, note: runsOut };
  const cashPeek = [
    {
      label: `Income ${firstFlow ? yearLabel(plan, firstFlow.year) : ""}`,
      value: firstFlow?.income ?? 0,
      color: "var(--series-2)",
    },
    {
      label: `Outflow ${firstFlow ? yearLabel(plan, firstFlow.year) : ""}`,
      // Everything the year details list as money out.
      value: Math.abs(
        (firstFlow?.expenses ?? 0) +
          (firstFlow?.taxes ?? 0) +
          (firstFlow?.penalty ?? 0) +
          (firstFlow?.contributions ?? 0),
      ),
      color: "var(--series-3)",
    },
    { ...drawn, color: "var(--series-1)" },
  ];

  const defaultPin = defaultPinYear(plan, projection);
  const pinned = yearInside(projection, pinnedYear ?? defaultPin);
  const activeYear = yearInside(projection, hoverYear ?? pinned);
  const detail = yearDetail(plan, projection, activeYear, series, realDollars);

  const bandOn = showBand && bandFits;
  // `chartData` already carries the percentile fields when the simulation
  // fits (via `mergeFan`), regardless of whether the band is toggled on.
  const activeFanRow = bandFits
    ? chartData.find((r) => r.year === activeYear)
    : undefined;
  const activeFan = activeFanRow
    ? {
        p10: activeFanRow.p10,
        p25: activeFanRow.innerBase,
        p50: activeFanRow.p50,
        p75: activeFanRow.innerBase + activeFanRow.innerBand,
        p90: activeFanRow.p90,
      }
    : null;

  return (
    <main className={`plan-screen ${projecting ? "refreshing" : ""}`}>
      <StatusBand
        metrics={metrics}
        warnings={warnings}
        asOf={plan.sim_config.start}
        onOpenRefresh={props.onOpenRefresh}
        simulating={monteCarloRun !== null}
      />

      <div className="plan-scroll">
        <HeadlineTiles
          metrics={metrics}
          realDollars={realDollars}
          monteCarlo={{
            inFlight: monteCarloRun,
            onRun: runMonteCarloNow,
            onCancel: cancelMonteCarlo,
          }}
        />

        {series.length === 0 ? (
          <section className="card">
            <p className="empty-state">
              Add an account under Inputs to see balance and net-worth projections.
            </p>
          </section>
        ) : (
          <>
            <section className="projection-zone" aria-label="Projection">
              <div className="card projection-card">
                {/* The overlay toggle belongs to this chart — it shades this
                    chart and fills this inspector, and does nothing anywhere
                    else in the app. */}
                <div className="card-head">
                  <h2>
                    Net worth &amp; account balances
                    {/* What the solid line is, on the card that draws it. The
                        fan is the answer to a different question, and a reader
                        who has both on one screen — a net worth here, a
                        probability of success on the tile above — is otherwise
                        left to assume they describe the same outcome (#144).
                        Silent at zero volatility, where the deterministic run
                        *is* the median path. */}
                    {hasVolatility(plan) && (
                      <InfoTooltip text={DETERMINISTIC_LINE_NOTE} />
                    )}
                  </h2>
                  {/* The start month, named rather than editable. It is the
                      month the balances under Inputs were observed, and a
                      plan started mid-year opens with a short first period
                      — four months of income, growth and spending — which
                      is legible only if the reader knows where it begins
                      (#106). Moving it is the refresh's job, not an
                      editor's: a start that disagreed with the balances
                      would be the same bug in a new place. */}
                  <span className="card-note">
                    Projection starts {yearMonth(plan.sim_config.start)} ·{" "}
                    {realDollars ? "today's dollars · deflated" : "nominal dollars"}
                  </span>
                  <span className="card-spacer" />
                  {/* A fresh seed is the one way to watch the sampling error
                      the tile's margin describes: the same plan, a new draw,
                      a headline that lands somewhere inside the ±. Session
                      only — relaunch returns to the fixed seed. */}
                  <button
                    type="button"
                    className="card-action"
                    disabled={monteCarlo === null || monteCarloRun !== null}
                    title="Draw a fresh set of random paths and re-run the simulation"
                    onClick={rerollSeed}
                  >
                    Re-roll
                  </button>
                  <button
                    type="button"
                    role="switch"
                    className="chart-switch"
                    aria-checked={bandOn}
                    disabled={!bandFits}
                    title={
                      monteCarlo === null
                        ? "Monte Carlo results are not available for this plan"
                        : bandFits
                          ? "Show the Monte Carlo percentile band on this chart"
                          : "The last simulation ran for a different plan length"
                    }
                    aria-describedby="monte-carlo-toggle-hint"
                    onClick={() => setShowBand(!showBand)}
                  >
                    Monte Carlo
                    <span className="chart-switch-track" aria-hidden="true">
                      <span className="chart-switch-knob" />
                    </span>
                  </button>
                  <span id="monte-carlo-toggle-hint" className="visually-hidden">
                    Shades the projection chart with the 10th–90th and 25th–75th
                    percentile ranges from the Monte Carlo simulation, and adds those
                    percentiles to the year inspector.
                  </span>
                  <span className="visually-hidden" role="status">
                    {bandOn
                      ? "Monte Carlo percentile band shown."
                      : "Monte Carlo percentile band hidden."}
                  </span>
                </div>
                <NetWorthLegend series={series} showBand={bandOn} />
                <ProjectionChart
                  rows={chartData}
                  series={series}
                  plan={plan}
                  depletionYear={depletionYear}
                  showBand={bandOn}
                  pinnedYear={pinned}
                  onHoverYear={setHoverYear}
                  onPinYear={setPinnedYear}
                />
                <YearBalances detail={detail} />
              </div>
              <YearInspector
                detail={detail}
                hovering={hoverYear !== null}
                percentiles={bandOn ? activeFan : null}
              />
            </section>

            {/* Zone 2b — always open, never collapsed: the card exists to be
                read, and a summary line that has to be clicked open is the
                same nothing the screen had before. */}
            <WhyPathsFail
              result={monteCarlo}
              depletionYear={depletionYear}
              stale={monteCarloStale}
              alreadyRetired={metrics.alreadyRetired}
            />

            <section className="milestones" aria-label="Milestones">
              {stones.map((m) => (
                <div className="tile" key={m.key}>
                  <span className="tile-label">{m.label}</span>
                  <div className={`tile-metric ${m.critical ? "stat-critical" : ""}`}>
                    {m.text ?? (m.value !== null ? currencyCompact(m.value) : "—")}
                  </div>
                  <div className="tile-sub">{m.sub}</div>
                </div>
              ))}
            </section>

            <button type="button" className="entry-card" onClick={props.onOpenCashFlow}>
              <span className="entry-card-text">
                <span className="entry-card-title">Cash flow</span>
                <span className="entry-card-sub">
                  Where money comes from and where it goes, year by year.
                </span>
              </span>
              <span className="card-spacer" />
              <span className="entry-card-peeks">
                {cashPeek.map((c) => (
                  <span className="entry-card-peek" key={c.label}>
                    <span className="tile-label">{c.label}</span>
                    <span className="entry-card-value" style={{ color: c.color }}>
                      {currencyCompact(c.value)}
                    </span>
                    {"note" in c && c.note && (
                      <span className="entry-card-note">{c.note}</span>
                    )}
                  </span>
                ))}
              </span>
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="var(--muted)"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <title>Open cash flow</title>
                <path d="M9 6l6 6-6 6" />
              </svg>
            </button>

            <DataTable plan={plan} rows={rows} series={series} />
          </>
        )}
      </div>
    </main>
  );
}
