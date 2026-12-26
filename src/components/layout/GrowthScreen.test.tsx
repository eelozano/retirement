import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import casesJson from "../../../fixtures/demo/growth-cases.json";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";

vi.mock("../../lib/api");

import { usePlanStore } from "../../store/planStore";
import { yearDetail } from "../charts/planData";
import { YearInspector } from "../charts/YearInspector";
import { GrowthScreen } from "./GrowthScreen";

// What the Growth screen says in each kind of dollars (#258). The figures
// themselves are checked in `growthIdentity.test.ts`.

const demo = demoJson as unknown as { plan: Plan; projection: Projection };

beforeEach(() => {
  usePlanStore.setState(usePlanStore.getInitialState(), true);
});

function show(realDollars: boolean, plan = demo.plan, projection = demo.projection) {
  usePlanStore.setState({ plan, projection, realDollars });
  render(<GrowthScreen />);
  return screen.getByRole("region", { name: "Growth headline" });
}

/** An invented plan by name; its people come from the demo. */
function invented(name: string): [Plan, Projection] {
  const found = casesJson.find((c) => c.name === name);
  return [
    { ...demo.plan, accounts: [{ balance: found?.starting_balance }] } as Plan,
    { ...demo.projection, snapshots: found?.snapshots } as unknown as Projection,
  ];
}

describe("the Growth screen", () => {
  it("shows growth above inflation in today's dollars, and says so", () => {
    const headline = show(true);
    expect(headline).toHaveTextContent("2057");
    expect(headline).toHaveTextContent("$3.1M");
    expect(headline).toHaveTextContent("$1.63");
    expect(headline).toHaveTextContent("earned beyond keeping up with prices");
    expect(headline).toHaveTextContent("Cumulative, above inflation");
    // The chart's legend.
    expect(screen.getByText("Growth above inflation")).toBeInTheDocument();
  });

  it("shows all growth in nominal dollars, as it always did", () => {
    const headline = show(false);
    expect(headline).toHaveTextContent("2042");
    expect(headline).toHaveTextContent("$14.2M");
    expect(headline).toHaveTextContent("$6.29");
    expect(headline).toHaveTextContent("including the part that only keeps up");
    expect(screen.queryByText(/Growth above inflation/)).toBeNull();
  });

  it("explains why its withdrawals are not the ones in the year details", () => {
    show(true);
    expect(screen.getByRole("region", { name: "Growth" })).toHaveTextContent(
      "The year details and Cash flow show the full withdrawal",
    );
  });

  it("reads as zero when the accounts only keep up with prices", () => {
    const headline = show(true, ...invented("grows-exactly-at-inflation"));
    expect(headline).toHaveTextContent("Never");
    expect(headline).toHaveTextContent("Growth at plan end");
    expect(headline).toHaveTextContent("$0.00");
    expect(headline).not.toHaveTextContent("-$0");
  });

  it("reads as a loss when they grow slower than prices", () => {
    const headline = show(true, ...invented("grows-slower-than-inflation"));
    expect(headline).toHaveTextContent("don't keep up with prices");
    // "-$9K" or "-$9.0K": the spelling depends on the Node version's ICU.
    expect(headline).toHaveTextContent(/-\$9(\.0)?K/);
    expect(headline).toHaveTextContent("-$0.50");
  });

  it("says nothing about prices when they lose money in nominal dollars", () => {
    const losing = demo.projection.snapshots.map((s) => ({
      ...s,
      growth: -Math.abs(s.growth),
    }));
    const headline = show(false, demo.plan, { ...demo.projection, snapshots: losing });
    expect(headline).toHaveTextContent("Never");
    expect(headline).toHaveTextContent("Your accounts lose money over the projection");
  });

  it("claims only what is true by the overtaking year, not for good", () => {
    // A large inheritance in the last year puts growth behind again.
    const snapshots = demo.projection.snapshots.map((s, i, all) =>
      i === all.length - 1
        ? {
            ...s,
            one_time_contributions: 1e8,
            net_worth: s.net_worth + 1e8,
          }
        : s,
    );
    const headline = show(false, demo.plan, { ...demo.projection, snapshots });
    expect(headline).toHaveTextContent("2042");
    expect(headline).toHaveTextContent("had put in by then");
  });
});

describe("the year details' growth row", () => {
  const show = (realDollars: boolean, projection = demo.projection) =>
    render(
      <YearInspector
        detail={yearDetail(demo.plan, projection, 2042, [], realDollars)}
        hovering={false}
        percentiles={null}
      />,
    );

  it("is named for what it shows", () => {
    show(true);
    expect(screen.getByText("Growth above inflation")).toBeInTheDocument();
    expect(screen.queryByText("Market growth")).toBeNull();
  });

  it("keeps its name and figure in nominal dollars", () => {
    show(false);
    expect(screen.getByText("Market growth").parentElement).toHaveTextContent("$256,909");
  });

  it("is a plain $0 when the year only kept up with prices", () => {
    const snapshots = demo.projection.snapshots.map((s) => {
      const atWork = s.net_worth - s.growth;
      const net_worth = (atWork * s.deflator_end) / s.deflator;
      return { ...s, net_worth, growth: net_worth - atWork };
    });
    show(true, { ...demo.projection, snapshots });
    const row = screen.getByText("Growth above inflation").parentElement;
    expect(row).toHaveTextContent(/^\+Growth above inflation.*\$0$/);
  });
});
