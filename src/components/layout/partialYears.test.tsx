import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { buildProjectionCsv } from "../../lib/csvExport";
import { usePlanStore } from "../../store/planStore";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { GrowthTooltip } from "../charts/GrowthChart";
import { growthRows } from "../charts/growthData";
import { CashFlowScreen } from "./CashFlowScreen";
import { CohortLedger } from "./CohortLedger";
import { GrowthScreen } from "./GrowthScreen";
import { PlanScreen } from "./PlanScreen";
import { ReportView } from "./ReportView";

// Every screen that shows a part year's flows says which months they are
// (#262). The demo, restarted in December: the screens go by the plan's start
// and by the projection's years, so the figures can stay as they were.

const demo = demoJson as unknown as { plan: Plan; projection: Projection };
const noop = () => {};
const startYear = demo.projection.snapshots[0].period_start.year;
const endYear =
  demo.projection.snapshots[demo.projection.snapshots.length - 1].period_start.year;

/** The demo from `month`, with everyone retired long before it. */
function retiredFrom(month: number) {
  const plan = structuredClone(demo.plan);
  plan.sim_config.start = { year: startYear, month };
  for (const p of plan.people) p.retirement = { year: startYear - 5, month: 1 };
  const projection = structuredClone(demo.projection);
  projection.snapshots[0].period_start.month = month;
  usePlanStore.setState({ plan, projection, realDollars: false });
  return { plan, projection };
}

const FIRST = `${startYear} covers 1 month (Dec).`;
// The demo's last survivor dies in September.
const LAST = `Income and spending in ${endYear} cover 8 months (Jan–Aug). Growth and required withdrawals run to December.`;

const planScreen = () =>
  render(<PlanScreen onOpenCashFlow={noop} onOpenAccounts={noop} onOpenRefresh={noop} />);

beforeEach(() => usePlanStore.setState(usePlanStore.getInitialState(), true));

describe("a December start", () => {
  it("opens the Plan screen on the first full year", () => {
    retiredFrom(12);
    planScreen();

    const inspector = screen.getByRole("complementary", { name: "Year detail" });
    expect(inspector).toHaveTextContent(`Pinned year${startYear + 1}`);
    expect(inspector).not.toHaveTextContent("covers");
    const card = screen.getByRole("button", { name: /Where money comes from/ });
    expect(within(card).getByText(`Income ${startYear + 1}`)).toBeInTheDocument();
    expect(within(card).queryByText(`Income ${startYear}`)).toBeNull();
  });

  it("opens Cash flow on the first full year, and labels both part years", () => {
    retiredFrom(12);
    render(<CashFlowScreen />);

    expect(
      screen.getByRole("heading", { name: `Where the money went · ${startYear + 1}` }),
    ).toBeInTheDocument();
    const chart = screen.getByRole("region", { name: "Cash flow" });
    expect(chart).toHaveTextContent(FIRST);
    expect(chart).toHaveTextContent(LAST);
  });

  it("labels them in the table of the Plan screen", () => {
    retiredFrom(12);
    const { container } = planScreen();

    const table = container.querySelector(".data-table") as HTMLElement;
    expect(table).toHaveTextContent(`${startYear} · Dec only`);
    expect(table).toHaveTextContent(`${endYear} · part year`);
    expect(table).toHaveTextContent(FIRST);
  });

  it("labels them on Growth", () => {
    retiredFrom(12);
    render(<GrowthScreen />);

    const chart = screen.getByRole("region", { name: "Growth" });
    expect(chart).toHaveTextContent(FIRST);
    expect(chart).toHaveTextContent(LAST);
  });

  it("labels them in the report, under its chart and in its table", () => {
    retiredFrom(12);
    render(<ReportView open onClose={noop} />);

    const cashFlow = screen.getByRole("region", { name: "Cash flow", hidden: true });
    expect(cashFlow).toHaveTextContent(FIRST);
    const table = screen.getByRole("region", { name: "Year by year", hidden: true });
    expect(table).toHaveTextContent(`${startYear} · Dec only`);
  });

  it("labels them in the CSV export", () => {
    const { plan, projection } = retiredFrom(12);
    const lines = buildProjectionCsv(plan, projection, false).split("\r\n");
    expect(lines).toContain(`# ${FIRST}`);
    expect(lines).toContain(`# ${LAST}`);
  });
});

describe("a mid-year start", () => {
  it("names the months left in the first year", () => {
    retiredFrom(9);
    render(<CashFlowScreen />);

    expect(screen.getByRole("region", { name: "Cash flow" })).toHaveTextContent(
      `${startYear} covers 4 months (Sep–Dec).`,
    );
  });
});

describe("figures that are not Jan–Aug's in the last year", () => {
  it("names the last year's growth by the year alone, as it covers all of it", () => {
    const { plan, projection } = retiredFrom(12);
    const rows = growthRows(projection, plan, false);
    const label = (year: number) => {
      const row = rows.find((r) => r.year === year);
      const { container, unmount } = render(
        <GrowthTooltip
          active
          hovered
          payload={[{ payload: row }]}
          realDollars={false}
          plan={plan}
        />,
      );
      const text = container.querySelector(".chart-tooltip-label")?.textContent;
      unmount();
      return text;
    };

    expect(label(endYear)).toBe(`${endYear}`);
    // A first part year's growth is those months' alone.
    expect(label(startYear)).toBe(`${startYear} · Dec only`);
  });

  it("leaves the sentence to the chart on the largest withdrawal tile", () => {
    retiredFrom(1);
    render(<CashFlowScreen />);

    const headline = screen.getByRole("region", { name: "Cash flow headline" });
    expect(headline).toHaveTextContent(`In ${endYear}, nominal dollars.`);
    expect(headline).not.toHaveTextContent("cover");
  });
});

describe("the History ledger's first row", () => {
  const ledger = (month: number) => {
    const { plan, projection } = retiredFrom(month);
    render(
      <CohortLedger
        plan={plan}
        detail={{
          start_year: 1966,
          status: "Succeeded",
          periods_covered: projection.snapshots.length,
          depleted_period: null,
          projection,
          market: projection.snapshots.map((_, period) => ({
            historical_year: 1966 + period,
            inflation: 0.03,
            stocks: 0.1,
            bonds: 0.02,
          })) as never,
        }}
        wanted={1966}
        horizon={projection.snapshots.length}
        realDollars={false}
        loading={false}
        error={null}
        onPrevious={null}
        onNext={null}
      />,
    );
    return screen.getByRole("region", { name: "Starting in 1966" });
  };
  const FOOTNOTE =
    "In the first row, Portfolio is for the months left in your plan's first year, but inflation, stocks and bonds are full-year figures.";

  it("says which of its market figures cover the part year", () => {
    expect(ledger(9)).toHaveTextContent(FOOTNOTE);
  });

  it("says nothing of it for a January start", () => {
    expect(ledger(1)).not.toHaveTextContent("full-year figures");
  });
});
