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
  deltaVsBase: 0,
  comparedYear: 2072,
  comparedAs: "end",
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
  deltaVsBase: 45_000,
  comparedYear: 2071,
  comparedAs: "fullYear",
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
    expect(versus).toBe(`+${money(45_000)} in 2071`);
    expect(cells("Base plan")[1]).toBe(`${money(10_000_000)} in 2072`);
    expect(cells("Base plan")[2]).toBe("—");
  });

  it("says that success and the rest cover each scenario's whole plan", () => {
    render(<ComparisonTable rows={[row({}), longer]} />);

    expect(screen.getByText(/Monte Carlo, whole plan/)).toBeInTheDocument();
    expect(screen.getByText(/taken in the year shown with it/)).toHaveTextContent(
      "Every other figure covers that scenario's own whole plan",
    );
    // Success is never given the compared year.
    expect(cells("Ten years longer").slice(5).join()).not.toMatch(/2071/);
  });

  /** The note under the table. */
  const note = () => screen.getByText(/taken in the year shown with it/);

  it("says why that year, and that later ones are left out", () => {
    render(<ComparisonTable rows={[row({}), longer]} />);

    expect(note()).toHaveTextContent("the last year both cover in full");
    expect(note()).toHaveTextContent(
      "Years after the one compared aren't in that figure",
    );
    expect(note()).not.toHaveTextContent("up to the last death");
  });

  it("has nothing to add when the plans end together", () => {
    const together = {
      ...longer,
      endYear: 2072,
      comparedYear: 2072,
      comparedAs: "end" as const,
    };
    render(<ComparisonTable rows={[row({}), together]} />);

    expect(note()).not.toHaveTextContent(/in full|Years after|last death/);
  });

  it("explains the part year only where there is no full one", () => {
    const short = {
      ...longer,
      comparedYear: 2072,
      comparedAs: "partYear" as const,
    };
    render(<ComparisonTable rows={[row({}), short]} />);

    expect(note()).toHaveTextContent("no full year in common");
    expect(note()).toHaveTextContent("only up to the last death");
    expect(note()).not.toHaveTextContent("both cover in full");
    // The longer plan still goes on past 2072.
    expect(note()).toHaveTextContent("Years after the one compared");
  });

  it("shows a dash, with no run to wait for, when there is no base", () => {
    render(
      <ComparisonTable
        rows={[
          {
            ...longer,
            deltaVsBase: null,
            comparedYear: null,
            comparedAs: null,
            successDeltaVsBase: null,
          },
        ]}
        monteCarloPending
      />,
    );

    const all = screen.getAllByRole("cell").map((cell) => cell.textContent);
    expect(all[2]).toBe("—");
    expect(all[6]).toBe("—");
    expect(screen.queryByText(/taken in the year shown/)).toBeNull();
  });
});
