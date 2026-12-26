import { currency, currencyCompact } from "../../lib/format";
import { MAGI_LABEL } from "../../lib/names";
import { InfoTooltip } from "../inputs/fields";
import { MAGI_TOOLTIP } from "./chartData";
import { type FlowRow, medianGapNote, type YearDetail } from "./planData";

// Right-hand readout for one year of the projection. The cash-flow fields on
// PeriodSnapshot are shown as the two sides of the identity the engine pins
// — money in against money out, each closing on its own total — with growth
// lifted up beside net worth, the number it actually explains. Also
// here: a note on the years after the first death so the drop in income reads
// as the survivor transition rather than a glitch, and one on working years,
// where what's left over is really current spending.
//
// Per-account balances are deliberately *not* here — they read beside their
// own colored bands, under the chart, in YearBalances.

// One side of the cash identity: its rows, then its total. Subset rows are
// annotations on the row above (RMDs inside withdrawals, the employer's share
// beside contributions) — indented, muted, and already excluded from the
// total by yearDetail.
function FlowGroup(props: {
  heading: string;
  rows: FlowRow[];
  totalLabel: string;
  total: number;
  totalCritical?: boolean;
  note?: string | null;
}) {
  return (
    <div className="inspector-block">
      <div className="tile-label">{props.heading}</div>
      {props.rows.map((row) => (
        <div
          className={`inspector-row ${row.subset ? "inspector-row-subset" : ""}`}
          key={row.key}
        >
          <span className="row-label">{row.label}</span>
          <span className="row-leader" />
          <span className={`row-value ${row.critical ? "row-critical" : ""}`}>
            {currency(row.value)}
          </span>
        </div>
      ))}
      <div className="inspector-total">
        <span className={props.totalCritical ? "row-critical" : ""}>
          {props.totalLabel}
          {props.note && <InfoTooltip text={props.note} />}
        </span>
        <span className={`row-value ${props.totalCritical ? "row-critical" : ""}`}>
          {currency(props.total)}
        </span>
      </div>
    </div>
  );
}

export interface YearPercentiles {
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
}

export function YearInspector(props: {
  detail: YearDetail | null;
  hovering: boolean;
  /** Net-worth percentiles for this year from the Monte Carlo run, or null
   * when the percentile band is off (or there is no Monte Carlo result). */
  percentiles: YearPercentiles | null;
}) {
  if (!props.detail) return null;
  const { detail } = props;

  return (
    <aside className="inspector" aria-label="Year detail">
      <div className="inspector-head">
        <span className="tile-label">
          {props.hovering ? "Hovered year" : "Pinned year"}
        </span>
        <span className="inspector-year">{detail.year}</span>
      </div>
      {detail.partial && <p className="inspector-note">{detail.partial}</p>}
      <div className="inspector-ages">
        {detail.ages
          .map((a) =>
            a.status === "died"
              ? `${a.name} · died`
              : `${a.name} ${a.age}${a.status ? ` · ${a.status}` : ""}`,
          )
          .join(" · ")}
      </div>
      {detail.phase && <div className="inspector-ages">Withdrawals: {detail.phase}</div>}
      {detail.transition && <p className="inspector-note">{detail.transition}</p>}

      <div className="inspector-block">
        <div className="tile-label">Net worth</div>
        <div className="inspector-networth">{currency(detail.netWorth)}</div>
        {/* Growth belongs to the number above it, not to the cash equation
            below — it never passes through the household's hands. This is
            also the one row where a "+" unambiguously means net worth grew. */}
        <div className="inspector-row">
          <span
            className={`row-sign ${detail.growth.critical ? "row-critical" : "row-sign-add"}`}
          >
            {detail.growth.critical ? "−" : "+"}
          </span>
          <span className="row-label">
            {detail.growth.label}
            <InfoTooltip text={detail.growth.help} />
          </span>
          <span className="row-leader" />
          {/* The glyph carries the sign, so the figure is a magnitude —
              otherwise a losing year reads "− -$20,000". */}
          <span className={`row-value ${detail.growth.critical ? "row-critical" : ""}`}>
            {currency(Math.abs(detail.growth.value))}
          </span>
        </div>
        {/* A lump sum from outside the plan explains net worth the way growth
            does, and never passed through household cash either. */}
        {detail.oneTime.map((row) => (
          <div className="inspector-row" key={row.key}>
            <span className="row-sign row-sign-add">+</span>
            <span className="row-label">{row.label}</span>
            <span className="row-leader" />
            <span className="row-value">{currency(row.value)}</span>
          </div>
        ))}
      </div>

      {props.percentiles && (
        <div className="inspector-block">
          <div className="tile-label">Net worth range · this year</div>
          <div className="inspector-percentiles">
            <div className="percentile-cell">
              <span className="tile-label">p10</span>
              <span>{currencyCompact(props.percentiles.p10)}</span>
            </div>
            <div className="percentile-cell">
              <span className="tile-label">p25</span>
              <span>{currencyCompact(props.percentiles.p25)}</span>
            </div>
            <div className="percentile-cell">
              <span className="tile-label">p50</span>
              <span>{currencyCompact(props.percentiles.p50)}</span>
            </div>
            <div className="percentile-cell">
              <span className="tile-label">p75</span>
              <span>{currencyCompact(props.percentiles.p75)}</span>
            </div>
            <div className="percentile-cell">
              <span className="tile-label">p90</span>
              <span>{currencyCompact(props.percentiles.p90)}</span>
            </div>
          </div>
          {/* The one place the deterministic figure and the median path are
              side by side, so the gap between them can be a measured
              multiple rather than the general claim the chart carries
              (#144). */}
          <p className="inspector-note">
            {medianGapNote(detail.netWorth, props.percentiles.p50)}
          </p>
        </div>
      )}

      {/* The two sides of the engine's cash identity, each closing on its own
          total, so the panel adds up in front of the reader instead of asking
          to be trusted. Direction lives in the group headings — no per-row
          signs, which would contradict the subtotals. */}
      <FlowGroup
        heading="Money in"
        rows={detail.flows.filter((r) => r.group === "in")}
        totalLabel="Money in"
        total={detail.moneyIn}
      />
      <FlowGroup
        heading="Money out"
        rows={detail.flows.filter((r) => r.group === "out")}
        totalLabel={detail.leftOverLabel}
        total={detail.leftOver}
        totalCritical={detail.shortfall}
        note={detail.spendingNote}
      />

      {/* The year's income as the ACA subsidy tests it. Outside the cash
          identity above: it counts Social Security whole and leaves a Roth
          draw out, so it ties to neither side of it. */}
      <div className="inspector-block">
        <div className="inspector-total">
          <span>
            {MAGI_LABEL}
            <InfoTooltip text={MAGI_TOOLTIP} />
          </span>
          <span className="row-value">{currency(detail.magi)}</span>
        </div>
        {detail.magiTarget !== null && (
          <div className="inspector-row inspector-row-subset">
            <span className="row-label">Target</span>
            <span className="row-leader" />
            <span className="row-value">{currency(detail.magiTarget)}</span>
          </div>
        )}
      </div>

      <p className="inspector-hint">
        Click the chart to pin a year, or focus it and use the arrow keys. Hovering reads
        without changing the pin.
      </p>
    </aside>
  );
}
