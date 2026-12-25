import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { usePlanStore } from "../../store/planStore";
import type { MonteCarloResult } from "../../types/generated/MonteCarloResult";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { CashFlowScreen } from "./CashFlowScreen";
import { PlanScreen } from "./PlanScreen";

// A year picked on one projection, and a simulation run for it, can both
// outlast it: a life expectancy is lowered, or another scenario is opened
// (#263).

const demo = demoJson as unknown as {
  plan: Plan;
  projection: Projection;
  monte_carlo: MonteCarloResult;
};
const noop = () => {};

const years = demo.projection.snapshots.map((s) => s.period_start.year);
const [first] = years;
const last = years[years.length - 1];

/** The demo projection cut to some of its years. */
const only = (from: number, to: number): Projection => ({
  ...demo.projection,
  snapshots: demo.projection.snapshots.filter(
    (s) => s.period_start.year >= from && s.period_start.year <= to,
  ),
});

const cuts = [
  { name: "ends earlier", from: first, to: last - 10, pick: "End", moved: last - 10 },
  { name: "starts later", from: first + 5, to: last, pick: "Home", moved: first + 5 },
];

beforeEach(() => {
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  usePlanStore.setState({
    plan: demo.plan,
    projection: demo.projection,
    monteCarlo: demo.monte_carlo,
    showMonteCarloBand: true,
  });
});

/** The projection changes; the simulation on screen does not. */
const change = (projection: Projection) =>
  act(() => usePlanStore.setState({ projection, monteCarloStale: true }));

describe.each(cuts)("when the projection $name than the picked year", (cut) => {
  it("moves the Plan screen's year inside it, with no broken percentiles", () => {
    render(
      <PlanScreen onOpenCashFlow={noop} onOpenAccounts={noop} onOpenRefresh={noop} />,
    );
    const chart = screen.getByRole("slider", { name: /Projection/ });
    fireEvent.keyDown(chart, { key: cut.pick });
    expect(screen.getByText("Net worth range · this year")).toBeInTheDocument();

    change(only(cut.from, cut.to));

    expect(document.body).not.toHaveTextContent("NaN");
    expect(chart).toHaveAttribute("aria-valuenow", String(cut.moved));
    const details = screen.getByRole("complementary", { name: "Year detail" });
    expect(details).toHaveTextContent(`Pinned year${cut.moved}`);
  });

  it("moves the Cash flow screen's year inside it", () => {
    render(<CashFlowScreen />);
    const chart = screen.getByRole("slider");
    fireEvent.keyDown(chart, { key: cut.pick });

    change(only(cut.from, cut.to));

    expect(chart).toHaveAttribute("aria-valuenow", String(cut.moved));
    expect(
      screen.getByRole("heading", { name: `Where the money went · ${cut.moved}` }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No money moved/)).not.toBeInTheDocument();
  });
});

describe("a simulation for another length of plan", () => {
  it("is left off the chart and the year details until it is run again", () => {
    render(
      <PlanScreen onOpenCashFlow={noop} onOpenAccounts={noop} onOpenRefresh={noop} />,
    );
    const toggle = screen.getByRole("switch", { name: /Monte Carlo/ });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    change(only(first, last - 10));

    expect(document.body).not.toHaveTextContent("NaN");
    expect(screen.queryByText("Net worth range · this year")).not.toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toBeDisabled();

    change(demo.projection);
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });
});
