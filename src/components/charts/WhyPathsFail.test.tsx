import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { diagnostics, pathGroup, spread } from "../../test/fixtures";
import type { MonteCarloDiagnostics } from "../../types/generated/MonteCarloDiagnostics";
import type { MonteCarloResult } from "../../types/generated/MonteCarloResult";
import type { PeriodPercentiles } from "../../types/generated/PeriodPercentiles";
import { WhyPathsFail } from "./WhyPathsFail";

/** One annual percentile row per period, so the card has its years. */
function result(
  d: MonteCarloDiagnostics,
  startYear = 2030,
  years = 20,
): MonteCarloResult {
  const percentiles: PeriodPercentiles[] = Array.from({ length: years }, (_, i) => ({
    period: i,
    period_start: { year: startYear + i, month: 1 },
    deflator: 1,
    deflator_end: 1,
    p10: 0,
    p25: 0,
    p50: 0,
    p75: 0,
    p90: 0,
  }));
  return { n_paths: 1000, success_rate: 0.9, percentiles, diagnostics: d };
}

/** The card's words, as a reader gets them. */
function cardText(r: MonteCarloResult, alreadyRetired: string | null = null): string {
  const { container } = render(
    <WhyPathsFail
      result={r}
      depletionYear={null}
      stale={false}
      alreadyRetired={alreadyRetired}
    />,
  );
  return container.textContent ?? "";
}

describe("WhyPathsFail", () => {
  it("says the first retirement year, not '1 retirement years', when returns cover one year", () => {
    // Retirement in the last year of a 20-year plan: the engine's window is
    // that one year, and the returns are over it alone.
    const text = cardText(
      result(
        diagnostics({
          retirement_period: 19,
          depletion_histogram: Array.from({ length: 20 }, (_, i) => (i === 19 ? 10 : 0)),
          early_failures: 10,
          failed: pathGroup({ n: 10, early_retirement_return: spread(0.1, 0, 0.2) }),
          succeeded: pathGroup({
            n: 990,
            early_retirement_return: spread(0.4, 0.3, 0.5),
          }),
        }),
      ),
    );
    expect(text).toContain("over the first retirement year;");
    expect(text).not.toContain("first 1 retirement");
  });

  it("says 'by the end of' the first five years, since some failures come before retirement", () => {
    // Engine counts a path that ran dry before retirement as early too, so
    // "in the first five years of retirement" would be untrue here.
    const histogram = Array.from({ length: 30 }, (_, i) => (i === 8 ? 60 : 0));
    const text = cardText(
      result(
        diagnostics({
          retirement_period: 10,
          depletion_histogram: histogram,
          early_failures: 60,
          failed: pathGroup({ n: 60 }),
        }),
        2030,
        30,
      ),
    );
    expect(text).toContain(
      "All 60 failures happen by the end of the first 5 years of retirement.",
    );
    expect(text).not.toContain("happen in the first");
  });

  it("uses the same wording in the mixed case", () => {
    // 55 failures inside the window, 45 after it: neither side reaches two thirds.
    const histogram = Array.from({ length: 40 }, (_, i) =>
      i === 12 ? 55 : i === 25 ? 45 : 0,
    );
    const text = cardText(
      result(
        diagnostics({
          retirement_period: 10,
          depletion_histogram: histogram,
          early_failures: 55,
          late_failures: 45,
          failed: pathGroup({ n: 100 }),
        }),
        2030,
        40,
      ),
    );
    expect(text).toContain(
      "55 of 100 failures happen by the end of the first 5 years of retirement",
    );
    expect(text).toContain("the other 45 come later.");
  });

  it("names no retirement year for someone already retired (#261)", () => {
    const r = result(
      diagnostics({
        retirement_period: 0,
        depletion_histogram: Array.from({ length: 20 }, (_, i) => (i === 3 ? 10 : 0)),
        early_failures: 10,
        median_withdrawal_rate_at_retirement: 0.05,
        failed: pathGroup({ n: 10, early_retirement_return: spread(0.1, 0, 0.2) }),
        succeeded: pathGroup({ n: 990, early_retirement_return: spread(0.4, 0.3, 0.5) }),
      }),
    );
    const text = cardText(r, "Already retired when the plan starts.");
    expect(text).toContain("Already retired when the plan starts.");
    expect(text).toContain("by the end of the plan's first 5 full years.");
    expect(text).toContain("over the plan's first 5 full years");
    expect(text).toContain("of the portfolio in the plan's first full year.");
    expect(text).not.toMatch(/retirement year|of retirement|retirement date/);
  });
});
