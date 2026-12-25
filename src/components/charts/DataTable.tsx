import { currency } from "../../lib/format";
import { MAGI_LABEL } from "../../lib/names";
import { InfoTooltip } from "../inputs/fields";
import { type ChartRow, MAGI_TOOLTIP, type SeriesDef } from "./chartData";

// The WCAG-clean twin of both charts: every plotted value, readable without
// hover or color.

export function DataTable(props: {
  rows: ChartRow[];
  series: SeriesDef[];
  open?: boolean;
}) {
  return (
    <details className="data-table" open={props.open}>
      <summary>View data as table</summary>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Year</th>
              {props.series.map((s) => (
                <th key={s.key}>{s.label}</th>
              ))}
              <th>Net worth</th>
              <th>
                {MAGI_LABEL}
                <InfoTooltip text={MAGI_TOOLTIP} />
              </th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row) => (
              <tr key={row.year}>
                <td>{row.year}</td>
                {props.series.map((s) => (
                  <td key={s.key}>{currency(row[s.key] ?? 0)}</td>
                ))}
                <td>{currency(row.net_worth)}</td>
                <td>{currency(row.magi)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
