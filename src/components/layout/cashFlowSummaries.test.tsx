import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { currencyCompact } from "../../lib/format";
import { usePlanStore } from "../../store/planStore";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { yearDetail } from "../charts/planData";
import { CashFlowScreen } from "./CashFlowScreen";
import { PlanScreen } from "./PlanScreen";

// The two summaries of the cash flow: the Plan screen's card and the Cash flow
// screen's headline (#260).

const demo = demoJson as unknown as { plan: Plan; projection: Projection };
const noop = () => {};

/** The demo projection with pay far above anything drawn, so withdrawals never
 * overtake income however large they get. */
function incomeAlwaysAhead(): Projection {
  const projection = structuredClone(demo.projection);
  for (const s of projection.snapshots) s.income = 100_000_000;
  return projection;
}

const total = (values: Partial<Record<string, number>>) =>
  Object.values(values).reduce<number>((sum, v) => sum + (v ?? 0), 0);

const largest = demo.projection.snapshots.reduce((best, s) =>
  total(s.withdrawals) > total(best.withdrawals) ? s : best,
);
const largestAmount = currencyCompact(total(largest.withdrawals));
const largestYear = largest.period_start.year;

function show(projection: Projection) {
  usePlanStore.setState({ plan: demo.plan, projection, realDollars: false });
}

const planCard = () => {
  render(<PlanScreen onOpenCashFlow={noop} onOpenAccounts={noop} onOpenRefresh={noop} />);
  return screen.getByRole("button", { name: /Where money comes from/ });
};
const headline = () => {
  render(<CashFlowScreen />);
  return screen.getByRole("region", { name: "Cash flow headline" });
};

beforeEach(() => usePlanStore.setState(usePlanStore.getInitialState(), true));

describe("when withdrawals never overtake income", () => {
  beforeEach(() => show(incomeAlwaysAhead()));

  it("shows the largest withdrawal and its year on the Plan screen", () => {
    const card = planCard();

    const peek = within(card).getByText(`Largest withdrawal ${largestYear}`)
      .parentElement as HTMLElement;
    expect(peek).toHaveTextContent(largestAmount);
    expect(peek).toHaveTextContent("Income stays ahead.");
  });

  it("shows them on the Cash flow screen, and that income stays ahead", () => {
    const tiles = headline();

    expect(tiles).toHaveTextContent("Never");
    expect(tiles).toHaveTextContent("Income stays ahead of withdrawals in every year.");
    expect(tiles).toHaveTextContent(largestAmount);
    expect(tiles).toHaveTextContent(`In ${largestYear}`);
    expect(tiles).not.toHaveTextContent("No withdrawals");
  });

  // What the household chooses to draw stays under income, but what it has to
  // draw may not.
  it("does not say income is ahead of a required distribution that passes it", () => {
    const projection = incomeAlwaysAhead();
    const [year] = projection.snapshots;
    year.income = 100;
    year.withdrawals = { [demo.plan.accounts[0].id]: 500 };
    year.required_distributions = 500;
    show(projection);

    expect(headline()).toHaveTextContent(
      "Income stays ahead, required distributions aside.",
    );
  });
});

describe("when the plan runs out of money", () => {
  const { year } = demo.projection.snapshots[6].period_start;
  const runsOut = `Runs out of money in ${year}.`;

  /** Accounts empty from the seventh year, after which nothing is withdrawn
   * and so income is never overtaken. */
  function emptied(projection: Projection): Projection {
    projection.warnings = [{ DepletedFunds: { period: 6 } }];
    for (const s of projection.snapshots.slice(6)) s.withdrawals = {};
    return projection;
  }

  it("says so on the Plan screen, in the status band's year", () => {
    show(emptied(incomeAlwaysAhead()));

    const card = planCard();

    expect(card).toHaveTextContent(runsOut);
    expect(card).not.toHaveTextContent("Income stays ahead");
    expect(
      screen.getByText(`Runs out of money in ${year} at average returns.`),
    ).toBeInTheDocument();
  });

  it("says so on the Cash flow screen", () => {
    show(emptied(incomeAlwaysAhead()));

    const tiles = headline();

    expect(tiles).toHaveTextContent(runsOut);
    expect(tiles).not.toHaveTextContent("Income stays ahead");
  });

  it("says so on both when nothing was ever withdrawn", () => {
    const projection = emptied(incomeAlwaysAhead());
    for (const s of projection.snapshots) s.withdrawals = {};
    show(projection);

    expect(planCard()).toHaveTextContent(runsOut);
    expect(headline()).toHaveTextContent(runsOut);
  });
});

describe("the Plan screen's outflow", () => {
  it("is everything the year details list as money out", () => {
    const projection = structuredClone(demo.projection);
    // The first year, with every kind of outflow in it.
    projection.snapshots[0].early_withdrawal_penalty = 5_000;
    projection.snapshots[0].taxes += 5_000;
    show(projection);
    const { year } = projection.snapshots[0].period_start;
    const listed = yearDetail(demo.plan, projection, year, [], false)?.flows.filter(
      (f) => f.group === "out" && !f.subset,
    );
    expect(listed?.map((f) => f.key)).toEqual([
      "expenses",
      "taxes",
      "early_withdrawal_penalty",
      "contributions",
    ]);
    const out = (listed ?? []).reduce((sum, f) => sum + f.value, 0);

    const peek = within(planCard()).getByText(`Outflow ${year}`)
      .parentElement as HTMLElement;

    expect(peek).toHaveTextContent(currencyCompact(out));
  });
});
