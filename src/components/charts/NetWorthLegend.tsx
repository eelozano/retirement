import type { SeriesDef } from "./chartData";

// The key to the net-worth chart: one swatch per account, then the solid
// line for net worth, and, with the Monte Carlo band shown, its bands and
// median. The Plan screen and the printed report both draw it, from the same
// series the chart draws, so names, order and colors cannot drift apart (#272).
// The report never shows the band: its chart prints without it.

export function NetWorthLegend(props: { series: SeriesDef[]; showBand: boolean }) {
  return (
    <div className="chart-legend">
      {props.series.map((s) => (
        <span className="legend-item" key={s.key}>
          <span className="row-swatch" style={{ background: s.color }} />
          {s.label}
        </span>
      ))}
      <span className="legend-item">
        <span className="legend-rule" />
        Net worth
      </span>
      {props.showBand && (
        <>
          <span className="legend-item">
            <span className="legend-swatch" style={{ background: "var(--band)" }} />
            10th–90th percentile
          </span>
          <span className="legend-item">
            <span className="legend-swatch" style={{ background: "var(--band-inner)" }} />
            25th–75th percentile
          </span>
          <span className="legend-item">
            <span className="legend-rule legend-rule-dashed" />
            Median (p50)
          </span>
        </>
      )}
    </div>
  );
}
