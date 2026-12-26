import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { usePlanStore } from "../../store/planStore";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { ReportView } from "./ReportView";

// A printed report outlives the session it came from — it has to say what
// the balances behind it were as of, the same as the Plan screen's status
// band and the comparison header (#110).

function makePlan(overrides: Partial<Plan> = {}): Plan {
  return {
    id: "base-plan",
    schema_version: 2,
    name: "Base plan",
    sample: false,
    people: [],
    accounts: [],
    streams: [],
    social_security: [],
    assumptions: {
      inflation: 0.03,
      strategy_returns: {
        very_aggressive: 0.08,
        aggressive: 0.08,
        moderate: 0.06,
        conservative: 0.04,
        very_conservative: 0.04,
      },
      strategy_volatility: {
        very_aggressive: 0.15,
        aggressive: 0.15,
        moderate: 0.11,
        conservative: 0.09,
        very_conservative: 0.09,
      },
      filing_status: "Single",
      state_tax: {
        state: "Other",
        brackets: [{ up_to: null, rate: 0 }],
        standard_deduction: 0,
      },
      plan_end_age: 95,
      sweep_surplus_from: null,
      survivor_expense_factor: 1,
      social_security_cola: 0,
      social_security_reduction: null,
      reinvest_into: null,
      drawdown: "Proportional",
      dividend_yield: 0,
    },
    sim_config: {
      start: { year: 2026, month: 1 },
      period: "Year",
      display_real_dollars: false,
    },
    ...overrides,
  };
}

const projection: Projection = { snapshots: [], warnings: [], streams: [], one_time: [] };

describe("ReportView", () => {
  it("names no retirement year for someone already retired (#261)", () => {
    const person = (id: string, name: string, year: number) => ({
      id,
      name,
      birth: { year: 1960, month: 1 },
      retirement: { year, month: 1 },
      life_expectancy_age: 90,
    });
    usePlanStore.setState({
      plan: makePlan({
        people: [person("a", "Alex", 2015), person("b", "Jordan", 2030)],
      }),
      projection,
      monteCarlo: null,
      monteCarloStale: false,
      realDollars: false,
    });

    render(<ReportView open onClose={() => {}} />);

    expect(screen.getByText("Already retired · plans to age 90")).toBeInTheDocument();
    expect(screen.getByText("Retires 2030 · plans to age 90")).toBeInTheDocument();
  });

  it("carries the balances' as-of date in the header", () => {
    usePlanStore.setState({
      plan: makePlan(),
      projection,
      monteCarlo: null,
      monteCarloStale: false,
      realDollars: false,
    });

    render(<ReportView open onClose={() => {}} />);

    expect(screen.getByText("Balances as of Jan 2026")).toBeInTheDocument();
  });

  it("says an example household is invented, in the header of the printed report (#277)", () => {
    usePlanStore.setState({
      plan: makePlan({ sample: true }),
      projection,
      monteCarlo: null,
      monteCarloStale: false,
      realDollars: false,
    });

    render(<ReportView open onClose={() => {}} />);

    expect(screen.getByText("Invented data — not your finances")).toBeInTheDocument();
  });

  it("says nothing of the kind about a real plan (#277)", () => {
    usePlanStore.setState({
      plan: makePlan({ sample: false }),
      projection,
      monteCarlo: null,
      monteCarloStale: false,
      realDollars: false,
    });

    render(<ReportView open onClose={() => {}} />);

    expect(screen.queryByText(/Invented data/)).not.toBeInTheDocument();
  });

  it("names each account in the net-worth chart's legend, in the Plan screen's order (#272)", () => {
    const account = (
      id: string,
      name: string,
      kind: Plan["accounts"][number]["kind"],
    ) => ({
      id,
      owner: "p1",
      kind,
      name,
      balance: 100_000,
      allocation: "Moderate",
    });
    usePlanStore.setState({
      plan: makePlan({
        accounts: [
          account("a1", "Joint brokerage", "Taxable"),
          account("a2", "Alex 401(k)", "TraditionalPreTax"),
        ] as Plan["accounts"],
      }),
      projection,
      monteCarlo: null,
      monteCarloStale: false,
      realDollars: false,
    });

    render(<ReportView open onClose={() => {}} />);

    const section = screen.getByRole("region", { name: "Net worth and balances" });
    const legend = section.querySelector(".chart-legend");
    expect(legend).not.toBeNull();
    const names = Array.from(legend?.querySelectorAll(".legend-item") ?? []).map(
      (el) => el.textContent,
    );
    expect(names).toEqual(["Joint brokerage", "Alex 401(k)", "Net worth"]);
  });
});
