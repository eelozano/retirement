import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { currencyCompact as money } from "../../lib/format";
import { ComparisonTable } from "./ComparisonTable";
import type { ComparisonSummaryRow } from "./compareData";

const row = (overrides: Partial<ComparisonSummaryRow>): ComparisonSummaryRow => ({
  id: "base",
  name: "Base plan",
  isBase: true,
  finalNetWorth: 10_000_000,
  endYear: 2072,
  planEndMonth: 2072 * 12 + 8,
  deltaVsBase: 0,
  comparedYear: 2072,
  depletionYear: null,
  lifetimeTaxes: 1_000,
  lifetimePenalty: 0,
  successRate: 0.8,
  successMargin: 0.02,
  successDeltaVsBase: null,
  p10AtEnd: 500_000,
  ...overrides,
});

const longer = row({
  id: "longer",
  name: "Ten years longer",
  isBase: false,
  finalNetWorth: 13_600_000,
  endYear: 2082,
  planEndMonth: 2082 * 12 + 8,
  deltaVsBase: 45_000,
  successRate: 0.675,
  successDeltaVsBase: -0.135,
});

/** The cells of one scenario's row, as their text. */
function cells(name: string): string[] {
  const tr = screen.getByText(name).closest("tr") as HTMLElement;
  return within(tr)
    .getAllByRole("cell")
    .map((cell) => cell.textContent ?? "");
}

describe("the comparison table's years (#265)", () => {
  it("says each scenario's own end year and the year compared", () => {
    render(<ComparisonTable rows={[row({}), longer]} />);

    const [, netWorth, versus] = cells("Ten years longer");
    // Amounts are never typed out: Node versions disagree on whether a round
    // one keeps its ".0".
    expect(netWorth).toBe(`${money(13_600_000)} in 2082`);
    expect(versus).toBe(`+${money(45_000)} in 2072`);
    expect(cells("Base plan")[1]).toBe(`${money(10_000_000)} in 2072`);
    expect(cells("Base plan")[2]).toBe("—");
  });

  it("says that success and the rest cover each scenario's whole plan", () => {
    render(<ComparisonTable rows={[row({}), longer]} />);

    expect(screen.getByText(/Monte Carlo, whole plan/)).toBeInTheDocument();
    expect(
      screen.getByText(/last year a scenario and the base both reach/),
    ).toHaveTextContent("Every other figure covers that scenario's own whole plan");
    // Success is never given the compared year.
    expect(cells("Ten years longer").slice(5).join()).not.toMatch(/2072/);
  });

  it("says the shorter plan's last year may be only partly paid for", () => {
    const { rerender } = render(<ComparisonTable rows={[row({}), longer]} />);
    expect(screen.getByText(/only up to the last death/)).toBeInTheDocument();

    // Neither plan stops short of the other.
    const together = { ...longer, endYear: 2072, planEndMonth: 2072 * 12 + 8 };
    rerender(<ComparisonTable rows={[row({}), together]} />);
    expect(screen.queryByText(/only up to the last death/)).toBeNull();
  });

  it("says so when the plans end in different months of one year", () => {
    const later = { ...longer, endYear: 2072, planEndMonth: 2072 * 12 + 11 };
    render(<ComparisonTable rows={[row({}), later]} />);
    expect(screen.getByText(/only up to the last death/)).toBeInTheDocument();
  });

  it("shows a dash, with no run to wait for, when there is no base", () => {
    render(
      <ComparisonTable
        rows={[
          { ...longer, deltaVsBase: null, comparedYear: null, successDeltaVsBase: null },
        ]}
        monteCarloPending
      />,
    );

    const all = screen.getAllByRole("cell").map((cell) => cell.textContent);
    expect(all[2]).toBe("—");
    expect(all[6]).toBe("—");
    expect(screen.queryByText(/both reach/)).toBeNull();
  });
});
