import { useMemo } from "react";
import { growthHelp } from "../../lib/deflate";
import { currencyCents, currencyCompact, unsignedZero } from "../../lib/format";
import { usePlanStore } from "../../store/planStore";
import { GrowthChart } from "../charts/GrowthChart";
import { growthRows, growthSummary } from "../charts/growthData";
import { InfoTooltip } from "../inputs/fields";

// The growth destination (#61): net worth's slope alone can't distinguish
// still-contributing from compounding from withdrawals outpacing spending.
// `PeriodSnapshot.growth` makes that legible as its own series. In today's
// dollars it is growth above inflation (#258).

const ADDS_UP =
  "Starting balance + put in + growth − withdrawals = net worth, in every year. Income left over in retirement that the plan invests counts as put in. Required distributions that went straight back into an account aren't counted as withdrawn here, because the money only moved. The tax on them is. The year details and Cash flow show the full withdrawal.";

export function GrowthScreen() {
  const plan = usePlanStore((s) => s.plan);
  const projection = usePlanStore((s) => s.projection);
  const projecting = usePlanStore((s) => s.projecting);
  const realDollars = usePlanStore((s) => s.realDollars);

  const rows = useMemo(
    () => (projection && plan ? growthRows(projection, plan, realDollars) : []),
    [projection, plan, realDollars],
  );
  const summary = useMemo(() => growthSummary(rows), [rows]);

  if (!plan || !projection) return null;

  const neverNote =
    summary.totalGrowth < 0
      ? realDollars
        ? "Your accounts don't keep up with prices, so what you put in loses value."
        : "Your accounts lose money over the projection, so growth never catches up."
      : realDollars
        ? "What you put in stays ahead of growth above inflation for the whole projection."
        : "What you put in stays ahead of compounding for the whole projection.";
  const basisNote = realDollars ? "today's dollars · deflated" : "nominal dollars";

  return (
    <main className={`plan-screen ${projecting ? "refreshing" : ""}`}>
      <div className="plan-scroll">
        <section className="headline" aria-label="Growth headline">
          <div className="tile tile-wide">
            <span className="tile-label">
              {realDollars ? "Growth" : "Market growth"} overtakes what you put in
            </span>
            <div className="tile-hero-row">
              <span className="tile-hero">{summary.crossoverYear ?? "Never"}</span>
            </div>
            <div className="tile-sub">
              {summary.crossoverYear !== null
                ? realDollars
                  ? "The first year growth has added more, after inflation, than you and your employer had put in by then."
                  : "The first year compounding has added more than you and your employer had put in by then."
                : neverNote}
            </div>
          </div>

          <div className="tile">
            <span className="tile-label">
              Growth at plan end
              <InfoTooltip text={growthHelp(realDollars)} />
            </span>
            <div className="tile-metric">
              {currencyCompact(unsignedZero(summary.totalGrowth))}
            </div>
            <div className="tile-sub">
              {realDollars
                ? "Cumulative, above inflation, in today's dollars."
                : `Cumulative, ${basisNote}.`}
            </div>
          </div>

          <div className="tile">
            <span className="tile-label">Grown per dollar in</span>
            <div className="tile-metric">
              {summary.perDollar !== null ? currencyCents(summary.perDollar) : "—"}
            </div>
            <div className="tile-sub">
              Per dollar you started with or added, by plan end
              {realDollars ? ", above inflation" : ""}.
            </div>
          </div>
        </section>

        <section className="card" aria-label="Growth">
          <div className="card-head">
            <h2>Contributions vs. growth</h2>
            <span className="card-note">{basisNote}</span>
            <span className="card-spacer" />
            <span className="card-note">totals are not net of withdrawals</span>
          </div>
          <GrowthChart rows={rows} plan={plan} realDollars={realDollars} />
          <p className="card-note">{ADDS_UP}</p>
        </section>
      </div>
    </main>
  );
}
