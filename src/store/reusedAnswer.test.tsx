import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoJson from "../../fixtures/demo/screens/demo-base.json";
import { diagnostics, planSummary } from "../test/fixtures";
import type { MonteCarloConfig } from "../types/generated/MonteCarloConfig";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Projection } from "../types/generated/Projection";

// What-if and the Comparison use the Plan screen's own success rate instead of
// running the open plan again (#269), but only when it answers exactly what
// they ask: the same plan, seed, path count and tax figures. The mocked backend
// works every rate out from all four, so one used in the wrong place is
// visibly the wrong one.

vi.mock("../lib/api");

import { ComparisonView } from "../components/layout/ComparisonView";
import { WhatIfScreen } from "../components/layout/WhatIfScreen";
import * as api from "../lib/api";
import { usePlanStore } from "./planStore";
import { useWhatIfStore } from "./whatIfStore";

const demo = demoJson as unknown as { plan: Plan; projection: Projection };
const DEFAULT_PATHS = 5000;
/** Too many for anything to run by itself. */
const ON_DEMAND = 20_000;

const NAMES: Record<string, string> = { base: "Base plan", other: "Other plan" };
/** What the tax figures in force take off every rate, in points. */
let figures: number;

const store = () => usePlanStore.getState();
const scenario = (id: string): Plan => ({ ...demo.plan, id, name: NAMES[id] ?? id });

/** Points of success rate: each of the four things an answer depends on moves
 * it by an amount none of the others can. */
function points(plan: Plan, config: MonteCarloConfig): number {
  return (
    90 -
    (plan.id === "other" ? 40 : 0) -
    (plan.assumptions.inflation === demo.plan.assumptions.inflation ? 0 : 20) -
    (config.seed === 1 ? 0 : 10) -
    (config.n_paths === DEFAULT_PATHS || config.n_paths === ON_DEMAND ? 0 : 5) -
    figures
  );
}

const answer = (plan: Plan, config: MonteCarloConfig): MonteCarloResult => ({
  n_paths: config.n_paths,
  success_rate: points(plan, config) / 100,
  percentiles: [],
  diagnostics: diagnostics(),
});

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
}

async function open(paths = DEFAULT_PATHS) {
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(paths);
  await act(async () => {
    await store().init();
  });
  await settle();
  expect(store().monteCarlo?.success_rate).toBe(0.9);
  vi.mocked(api.runMonteCarlos).mockClear();
}

/** The next run stays in flight until the returned function ends it. */
function holdNextRun() {
  let end: (outcome: "finished" | "cancelled" | "failed") => void = () => {};
  vi.mocked(api.runMonteCarlos).mockImplementationOnce((plans, config) => {
    const landed = plans.map((plan) => ({ Ok: answer(plan, config) }));
    return new Promise((resolve) => {
      end = (outcome) =>
        resolve(
          outcome === "finished"
            ? landed
            : outcome === "cancelled"
              ? null
              : plans.map(() => ({ Err: "no" })),
        );
    });
  });
  return async (outcome: "finished" | "cancelled" | "failed") => {
    await act(async () => end(outcome));
    await settle();
  };
}

/** Which plans each run so far was given: by name, and for a what-if draft of
 * the open plan, "draft". */
const runs = () =>
  vi
    .mocked(api.runMonteCarlos)
    .mock.calls.map(([plans]) =>
      plans.map((plan) =>
        plan.id === "base" &&
        JSON.stringify(plan.streams) !== JSON.stringify(demo.plan.streams)
          ? "draft"
          : plan.id,
      ),
    );

/** The success rate in a row of the results table, in points, or null where
 * there is none. A number, since a rate from more paths is written with more
 * decimals. */
const rate = (name: string) => {
  const row = screen.getByRole("row", { name: new RegExp(`^${name}`) });
  const shown = Number.parseFloat(row.children[5]?.textContent ?? "");
  return Number.isNaN(shown) ? null : shown;
};

async function moveSpending(value = 0.9) {
  fireEvent.change(screen.getByLabelText("Spending"), {
    target: { value: String(value) },
  });
  await settle();
}

const editInflation = () =>
  store().updatePlan((draft) => {
    draft.assumptions.inflation = 0.05;
  });

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  figures = 0;
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  useWhatIfStore.setState(useWhatIfStore.getInitialState(), true);

  vi.mocked(api.listPlans).mockResolvedValue([
    planSummary("base", "Base plan"),
    planSummary("other", "Other plan"),
  ]);
  vi.mocked(api.loadPlan).mockResolvedValue(scenario("base"));
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => scenario(id));
  vi.mocked(api.getHousehold).mockResolvedValue({ id: "home" } as never);
  vi.mocked(api.getPresets).mockResolvedValue({} as never);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });
  vi.mocked(api.setMonteCarloPaths).mockResolvedValue(undefined);
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.savePlan).mockResolvedValue({
    cleared: [],
    adjusted: [],
  } as never);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.runProjections).mockImplementation(async (plans) =>
    plans.map(() => ({ Ok: demo.projection })),
  );
  vi.mocked(api.runMonteCarlos).mockImplementation(async (plans, config) =>
    plans.map((plan) => ({ Ok: answer(plan, config) })),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the first What-if slider move", () => {
  it("keeps the saved plan's rate on screen and runs only the draft", async () => {
    await open();
    render(<WhatIfScreen />);
    await settle();
    const end = holdNextRun();
    await moveSpending();

    // While the draft is still running.
    expect(runs()).toEqual([["draft"]]);
    expect(rate("Base plan")).toBe(90);
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();

    await end("finished");
    expect(rate("Base plan")).toBe(90);
    expect(rate("What-if")).toBe(90);
    expect(runs()).toHaveLength(1);
  });

  it("needs no click at twice the default path count, where two runs would", async () => {
    vi.mocked(api.getMonteCarloPaths).mockResolvedValue(10_000);
    await act(async () => {
      await store().init();
    });
    render(<WhatIfScreen />);
    await settle();
    vi.mocked(api.runMonteCarlos).mockClear();
    await moveSpending();

    expect(runs()).toEqual([["draft"]]);
    expect(rate("Base plan")).toBe(85);
    expect(rate("What-if")).toBe(85);
  });

  it("keeps the saved plan's rate while the draft waits for Run", async () => {
    await open(ON_DEMAND);
    render(<WhatIfScreen />);
    await moveSpending();

    expect(rate("Base plan")).toBe(90);
    expect(rate("What-if")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await settle();
    expect(runs()).toEqual([["draft"]]);
    expect(rate("What-if")).toBe(90);
  });

  it("keeps it when the draft's run is cancelled, and when it fails", async () => {
    await open();
    render(<WhatIfScreen />);
    let end = holdNextRun();
    await moveSpending();
    await end("cancelled");
    expect(rate("Base plan")).toBe(90);
    expect(rate("What-if")).toBeNull();

    end = holdNextRun();
    await moveSpending(0.8);
    await end("failed");
    expect(rate("Base plan")).toBe(90);
    expect(rate("What-if")).toBeNull();
  });

  it("uses a re-rolled rate once the plan's own run has landed", async () => {
    await open();
    render(<WhatIfScreen />);
    await moveSpending();
    vi.mocked(api.runMonteCarlos).mockClear();
    await act(async () => store().rerollSeed());
    await settle();

    expect(runs()).toEqual([["base"], ["draft"]]);
    expect(rate("Base plan")).toBe(80);
    expect(rate("What-if")).toBe(80);
  });
});

// Each of these leaves the store holding a rate for something else, by one of
// the four things an answer depends on. `points` is what the right rate is.
const changes: [string, () => void | Promise<void>, number][] = [
  ["the plan", editInflation, 70],
  ["the seed", () => store().rerollSeed(), 80],
  ["the path count", () => store().setMonteCarloPaths(4000), 85],
  [
    "the tax figures",
    () => {
      figures = 3;
      return store().taxFiguresChanged();
    },
    87,
  ],
];

describe.each(changes)("a rate from before %s changed", (_what, change, right) => {
  /** Changes it, with the run that follows ended early: the old rate stays in
   * the store. */
  async function changeWithoutAnAnswer(outcome: "cancelled" | "failed") {
    const end = holdNextRun();
    await act(async () => {
      await change();
    });
    await settle();
    await end(outcome);
    vi.mocked(api.runMonteCarlos).mockClear();
  }

  it("is not used while the run that replaces it is on its way", async () => {
    await open();
    const end = holdNextRun();
    await act(async () => {
      await change();
    });
    // Automatic, so nothing marks the old rate out of date.
    expect(store().monteCarlo?.success_rate).toBe(0.9);
    expect(store().monteCarloStale).toBe(false);
    render(<WhatIfScreen />);
    await moveSpending();
    expect(rate("Base plan")).not.toBe(90);

    await end("finished");
    expect(rate("Base plan")).toBe(right);
    expect(rate("What-if")).toBe(right);
  });

  it.each(["cancelled", "failed"] as const)(
    "is not used after that run is %s",
    async (outcome) => {
      await open();
      await changeWithoutAnAnswer(outcome);
      const end = holdNextRun();
      render(<WhatIfScreen />);
      await moveSpending();

      expect(runs()).toEqual([["base", "draft"]]);
      expect(rate("Base plan")).not.toBe(90);
      await end("finished");
      expect(rate("Base plan")).toBe(right);
      expect(rate("What-if")).toBe(right);
    },
  );

  it("is not used by the Comparison either", async () => {
    await open();
    await changeWithoutAnAnswer("cancelled");
    const end = holdNextRun();
    render(<ComparisonView />);
    await settle();

    expect(runs()).toEqual([["base", "other"]]);
    expect(rate("Base plan")).not.toBe(90);
    await end("finished");
    expect(rate("Base plan")).toBe(right);
  });
});

describe("a rate marked out of date", () => {
  it("is not used after an edit that waits for Run", async () => {
    await open(ON_DEMAND);
    await act(async () => editInflation());
    await settle();
    expect(store().monteCarlo?.success_rate).toBe(0.9);
    render(<WhatIfScreen />);
    await moveSpending();

    expect(rate("Base plan")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await settle();
    expect(rate("Base plan")).toBe(70);
  });
});

describe("the Comparison", () => {
  it("runs only the other scenario, with the open one's rate up from the start", async () => {
    await open();
    const end = holdNextRun();
    render(<ComparisonView />);
    await settle();

    expect(runs()).toEqual([["other"]]);
    expect(rate("Base plan")).toBe(90);
    await end("finished");
    expect(rate("Other plan")).toBe(50);
  });

  it("still has the rate after another scenario is opened", async () => {
    await open();
    render(<ComparisonView />);
    await settle();
    vi.mocked(api.runMonteCarlos).mockClear();
    await act(async () => {
      await store().switchScenario("other");
    });
    await settle();

    // Only the Plan screen's own run for the scenario it opened.
    expect(runs()).toEqual([["other"]]);
    expect(rate("Base plan")).toBe(90);
    expect(rate("Other plan")).toBe(50);
  });

  it("keeps the rate through a rename", async () => {
    await open();
    await act(async () =>
      store().updatePlan((draft) => {
        draft.name = "Renamed";
      }),
    );
    await settle();
    render(<ComparisonView />);
    await settle();
    expect(runs()).toEqual([["other"]]);
    expect(rate("Renamed")).toBe(90);
  });
});
