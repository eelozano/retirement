import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MAX_SERIES, OTHER_KEY, type SeriesDef } from "./chartData";
import { NetWorthLegend } from "./NetWorthLegend";

// The legend the Plan screen and the printed report share (#272). Names,
// order and colors come from the series the chart draws, so these tests pin
// the one place they are written out.

const series = (labels: string[]): SeriesDef[] =>
  labels.map((label, i) => ({
    key: `acct-${i + 1}`,
    label,
    color: `var(--series-${i + 1})`,
  }));

function entries(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(".legend-item")).map(
    (el) => el.textContent ?? "",
  );
}

describe("NetWorthLegend", () => {
  it("names each account in the chart's order, then net worth", () => {
    const { container } = render(
      <NetWorthLegend
        series={series(["Joint brokerage", "Alex 401(k)", "Jordan Roth IRA"])}
        showBand={false}
      />,
    );
    expect(entries(container)).toEqual([
      "Joint brokerage",
      "Alex 401(k)",
      "Jordan Roth IRA",
      "Net worth",
    ]);
  });

  it("colors each swatch with its series' color", () => {
    const { container } = render(
      <NetWorthLegend series={series(["A", "B"])} showBand={false} />,
    );
    const swatches = container.querySelectorAll(".row-swatch");
    expect((swatches[0] as HTMLElement).style.background).toBe("var(--series-1)");
    expect((swatches[1] as HTMLElement).style.background).toBe("var(--series-2)");
  });

  it("adds the percentile band's keys only when the band is shown", () => {
    const { container, rerender } = render(
      <NetWorthLegend series={series(["A"])} showBand={false} />,
    );
    expect(entries(container)).toEqual(["A", "Net worth"]);

    rerender(<NetWorthLegend series={series(["A"])} showBand />);
    expect(entries(container)).toEqual([
      "A",
      "Net worth",
      "10th–90th percentile",
      "25th–75th percentile",
      "Median (p50)",
    ]);
  });

  it("keeps the Other bucket last when there are more accounts than series colors", () => {
    const accounts = Array.from({ length: MAX_SERIES + 2 }, (_, i) => `Account ${i + 1}`);
    const defs = series(accounts.slice(0, MAX_SERIES));
    defs.push({ key: OTHER_KEY, label: "Other", color: "var(--muted)" });
    const { container } = render(<NetWorthLegend series={defs} showBand={false} />);
    const items = entries(container);
    expect(items).toHaveLength(MAX_SERIES + 2);
    expect(items[MAX_SERIES]).toBe("Other");
    expect(items[items.length - 1]).toBe("Net worth");
    expect(container.textContent).toContain("Account 8");
  });

  it("names nothing but net worth when there are no accounts", () => {
    const { container } = render(<NetWorthLegend series={[]} showBand={false} />);
    expect(entries(container)).toEqual(["Net worth"]);
  });
});
