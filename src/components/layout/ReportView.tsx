import { useMemo, useRef, useState } from "react";
import { exportReportPdf } from "../../lib/api";
import { retiredBeforeStart } from "../../lib/currentSpending";
import { dateStamp, sanitizedPlanName } from "../../lib/exportFilename";
import { exportBlock, NO_FIGURES } from "../../lib/exportGuard";
import { ratePercent, rateToPercent, yearMonth } from "../../lib/format";
import { FILING_STATUS_OPTIONS, STATE_LABELS, STRATEGIES } from "../../lib/names";
import { depletionYear as computeDepletionYear } from "../../lib/projection";
import { realReturn } from "../../lib/returns";
import { readableWarnings } from "../../lib/warnings";
import { usePlanStore } from "../../store/planStore";
import { CashFlowChart } from "../charts/CashFlowChart";
import { cashFlowRows } from "../charts/cashFlowData";
import { chartRows, seriesDefs } from "../charts/chartData";
import { DataTable } from "../charts/DataTable";
import { HeadlineTiles } from "../charts/HeadlineTiles";
import { NetWorthLegend } from "../charts/NetWorthLegend";
import { ProjectionChart } from "../charts/ProjectionChart";
import {
  DETERMINISTIC_LINE_NOTE,
  hasVolatility,
  headlineMetrics,
} from "../charts/planData";
import { WhyPathsFail } from "../charts/WhyPathsFail";
import { Modal } from "./Modal";

// The document version of the Plan screen: the same numbers, assembled once
// for printing or filing rather than for interactive exploration — no hover,
// no pinning, no Monte Carlo band toggle. Everything here reads from
// functions the Plan/Cash flow screens already call; nothing is recomputed.

function noop() {}

export function ReportView(props: { open: boolean; onClose: () => void }) {
  const plan = usePlanStore((s) => s.plan);
  const projection = usePlanStore((s) => s.projection);
  const monteCarlo = usePlanStore((s) => s.monteCarlo);
  const monteCarloStale = usePlanStore((s) => s.monteCarloStale);
  // A rerun in flight answers for the plan on screen, not the one the rate
  // was measured on, so until it lands the rate is stale too (#275).
  const monteCarloRunning = usePlanStore((s) => s.monteCarloRun !== null);
  const rateStale = monteCarloStale || monteCarloRunning;
  const realDollars = usePlanStore((s) => s.realDollars);
  // Why the report can't be shown or saved right now, or null. While this is
  // set the figures are not drawn at all, so the PDF (which is printed from
  // what is on screen) cannot carry them either (#275).
  const blocked = usePlanStore((s) => exportBlock(s));

  const dialogRef = useRef<HTMLDialogElement>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [savingPdf, setSavingPdf] = useState(false);

  const handleSavePdf = async () => {
    // Read again now: an edit may have started or failed since this was drawn.
    const now = usePlanStore.getState();
    const reason = exportBlock(now);
    if (!now.plan || reason) {
      setActionError(reason ?? NO_FIGURES);
      return;
    }
    setActionError(null);
    setSavingPdf(true);
    try {
      const basis = now.realDollars ? "real" : "nominal";
      const name = `${sanitizedPlanName(now.plan)}-report-${basis}-${dateStamp()}.pdf`;
      await exportReportPdf(name);
    } catch (e) {
      setActionError(String(e));
    } finally {
      setSavingPdf(false);
    }
  };

  const series = useMemo(() => (plan ? seriesDefs(plan) : []), [plan]);
  const rows = useMemo(
    () => (plan && projection ? chartRows(plan, projection, realDollars) : []),
    [plan, projection, realDollars],
  );
  const flows = useMemo(
    () => (projection ? cashFlowRows(projection, realDollars) : []),
    [projection, realDollars],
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
            rateStale,
          )
        : null,
    [plan, projection, monteCarlo, depletionYear, realDollars, rateStale],
  );
  const warnings = useMemo(
    () => (plan && projection ? readableWarnings(plan, projection) : []),
    [plan, projection],
  );

  // Not memoized: cheap, and re-reading it on every render is what keeps it
  // current across a reopen.
  const generated = new Date().toLocaleString();
  const basisLabel = realDollars ? "today's dollars · deflated" : "nominal dollars";
  const firstYear = projection?.snapshots[0]?.period_start.year ?? null;

  return (
    <Modal
      ref={dialogRef}
      open={props.open}
      onClose={props.onClose}
      title="Printable report"
      size="lg"
    >
      {blocked || !plan || !projection || !metrics ? (
        <>
          <p className="empty-state">Nothing to report yet.</p>
          {blocked && <p className="storage-badge">{blocked}</p>}
        </>
      ) : (
        <div className="report">
          <header className="report-header">
            <div>
              <h1>{plan.name}</h1>
              {/* A record of what the numbers were computed from, same as
                  the comparison header — this outlives the balances editor
                  it was read from (#110). */}
              <p className="report-meta">
                Balances as of {yearMonth(plan.sim_config.start)}
              </p>
              {/* A printed report is what people keep, so it says the
                  household is invented wherever the plan is (#103, #277). */}
              {plan.sample && (
                <p className="report-meta">
                  <span
                    className="sample-badge"
                    title="Invented data — not your finances"
                  >
                    Example
                  </span>{" "}
                  Invented data — not your finances
                </p>
              )}
              <p className="report-meta">
                Generated {generated} · {basisLabel}
                {/* A printed report outlives the session it came from, so it
                    has to record the sample its success rate was measured
                    against — the number changes with the path count. */}
                {metrics.nPaths !== null && (
                  <>
                    {" "}
                    · {metrics.nPaths.toLocaleString()} simulated paths
                    {/* A report is a record: a stale sample must be labelled
                        in the header, not only greyed on a tile. */}
                    {metrics.successStale && " (from before the latest change)"}
                  </>
                )}
              </p>
            </div>
            <div className="report-actions">
              <button type="button" onClick={handleSavePdf} disabled={savingPdf}>
                {savingPdf ? "Saving…" : "Save as PDF…"}
              </button>
            </div>
          </header>

          {actionError && (
            <p role="alert" className="banner critical">
              {actionError}
            </p>
          )}

          <section className="report-section" aria-label="Warnings">
            <h2>Warnings</h2>
            {warnings.length === 0 ? (
              <p className="storage-badge">
                No warnings — the simulation ran without clamping or skipping anything.
              </p>
            ) : (
              <ul className="report-warnings">
                {warnings.map((w) => (
                  <li key={w.key}>
                    <strong className="report-warning-title">{w.title}</strong>
                    <span className="report-warning-detail">{w.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="report-section" aria-label="Assumptions">
            <h2>Assumptions</h2>
            <table className="report-table">
              <tbody>
                {plan.people.map((p) => (
                  <tr key={p.id}>
                    <th>{p.name}</th>
                    <td>
                      {retiredBeforeStart(plan, p)
                        ? "Already retired"
                        : `Retires ${p.retirement.year}`}{" "}
                      · plans to age {p.life_expectancy_age}
                    </td>
                  </tr>
                ))}
                <tr>
                  <th>Inflation</th>
                  <td>{rateToPercent(plan.assumptions.inflation)}% / year</td>
                </tr>
                <tr>
                  <th>Investment strategies</th>
                  <td>
                    {STRATEGIES.map(
                      ({ key, label }) =>
                        `${label}: ${rateToPercent(plan.assumptions.strategy_returns[key])}% nominal (${ratePercent(realReturn(plan.assumptions.strategy_returns[key], plan.assumptions.inflation))} real), ${rateToPercent(plan.assumptions.strategy_volatility[key])}% volatility`,
                    ).join(" · ")}
                  </td>
                </tr>
                {plan.assumptions.dividend_yield > 0 && (
                  <tr>
                    <th>Taxable dividends</th>
                    <td>
                      {rateToPercent(plan.assumptions.dividend_yield)}% / year, taxed as
                      paid
                    </td>
                  </tr>
                )}
                <tr>
                  <th>Filing status</th>
                  <td>
                    {FILING_STATUS_OPTIONS.find(
                      (o) => o.value === plan.assumptions.filing_status,
                    )?.label ?? plan.assumptions.filing_status}
                  </td>
                </tr>
                <tr>
                  <th>State tax</th>
                  <td>{STATE_LABELS[plan.assumptions.state_tax.state]}</td>
                </tr>
                {plan.assumptions.survivor_expense_factor < 1 && (
                  <tr>
                    <th>Survivor spending</th>
                    <td>
                      Steps to{" "}
                      {Math.round(plan.assumptions.survivor_expense_factor * 100)}% after
                      the first death
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>

          <section className="report-section" aria-label="Headline">
            <h2>Headline</h2>
            <HeadlineTiles metrics={metrics} realDollars={realDollars} />
          </section>

          {/* Same null test the card makes internally: `failed` is null
              exactly when no path ran dry, and a heading over a card that
              renders nothing is a heading over nothing. */}
          {monteCarlo?.diagnostics.failed && (
            <section className="report-section" aria-label="Why paths fail">
              <h2>Why paths fail</h2>
              <WhyPathsFail
                result={monteCarlo}
                depletionYear={depletionYear}
                stale={rateStale}
                heading={false}
                alreadyRetired={metrics.alreadyRetired}
              />
            </section>
          )}

          {series.length > 0 && (
            <section className="report-section" aria-label="Net worth and balances">
              <h2>Net worth &amp; account balances</h2>
              {/* The chart prints without the percentile band, so the report
                  carries only the single run — and it travels away from the
                  app that would otherwise let the reader toggle the fan on
                  and see the difference (#144). */}
              {hasVolatility(plan) && (
                <p className="chart-note">{DETERMINISTIC_LINE_NOTE}</p>
              )}
              <NetWorthLegend series={series} showBand={false} />
              <ProjectionChart
                rows={rows}
                series={series}
                plan={plan}
                depletionYear={depletionYear}
                showBand={false}
                pinnedYear={firstYear ?? 0}
                onHoverYear={noop}
                onPinYear={noop}
              />
            </section>
          )}

          {flows.length > 0 && (
            <section className="report-section" aria-label="Cash flow">
              <h2>Cash flow</h2>
              <CashFlowChart rows={flows} plan={plan} />
            </section>
          )}

          <section
            className="report-section report-section--table"
            aria-label="Year by year"
          >
            <h2>Year by year</h2>
            <DataTable plan={plan} rows={rows} series={series} open />
          </section>

          <footer className="report-footer">
            <p>
              {plan.name} · {basisLabel} · generated {generated}
            </p>
          </footer>
        </div>
      )}
    </Modal>
  );
}
