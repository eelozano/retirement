import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { usePlanStore } from "../../store/planStore";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { SpendingSection } from "./SpendingSection";

// Alex retires first and Jordan last, and the plan models no spending once
// both have: the case where the pane offers to start retirement spending.
const plan = {
  people: [
    { id: "alex", name: "Alex", retirement: { year: 2029, month: 1 } },
    { id: "jordan", name: "Jordan", retirement: { year: 2031, month: 1 } },
  ],
  streams: [],
} as unknown as Plan;

/** A period with only the figures the estimate reads. */
function period(year: number, surplus: number, expenses: number, deflator: number) {
  return {
    period_start: { year, month: 1 },
    surplus,
    expenses,
    deflator,
    required_distributions: 0,
  };
}

// The estimate reads the last full year before anyone retires, 2028 here:
// (99,040 + 10,000 − 4,000) / 1.25 = 84,032 in today's dollars, offered as
// 84,000.
const projection = {
  snapshots: [
    period(2027, 80_000, 10_000, 1),
    { ...period(2028, 99_040, 10_000, 1.25), required_distributions: 4_000 },
    period(2029, 40_000, 0, 1.3),
    period(2030, 40_000, 0, 1.35),
    period(2031, 0, 0, 1.4),
  ],
} as unknown as Projection;

beforeEach(() => {
  usePlanStore.setState({
    plan: structuredClone(plan),
    projection,
    updatePlan: (recipe) =>
      usePlanStore.setState((s) => {
        const draft = structuredClone(s.plan) as Plan;
        recipe(draft);
        return { plan: draft };
      }),
  } as Partial<ReturnType<typeof usePlanStore.getState>> as never);
});

describe("SpendingSection", () => {
  it("starts retirement spending at today's figure, from the last retirement to the end of the plan", async () => {
    render(<SpendingSection />);

    await userEvent.click(
      screen.getByRole("button", { name: "Start retirement spending at $84,000/yr" }),
    );

    expect(usePlanStore.getState().plan?.streams).toEqual([
      {
        id: expect.stringMatching(/^stream-/),
        name: "Retirement spending",
        owner: null,
        direction: "Expense",
        annual_amount: 84_000,
        start: { AtRetirement: "jordan" },
        end: "PlanEnd",
        growth: "Inflation",
        survivor_percentage: null,
        kind: "General",
      },
    ]);
  });
});
