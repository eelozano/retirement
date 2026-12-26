import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnostics, NO_EFFECTS, planSummary } from "../test/fixtures";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Projection } from "../types/generated/Projection";

// A rename and a change of dollar basis move no number (#250). Both are saved
// like any edit, and nothing is worked out again for them. The mocked backend
// below answers from the balance in the plan it is given, so a figure left over
// from before a real edit is visibly the old one.

vi.mock("../lib/api", () => ({
  answerQuit: vi.fn(),
  getHousehold: vi.fn(),
  getMonteCarloLimits: vi.fn(),
  getMonteCarloPaths: vi.fn(),
  getPresets: vi.fn(),
  listPlans: vi.fn(),
  listUnreadableFiles: vi.fn(),
  loadPlan: vi.fn(),
  loadPlanNamed: vi.fn(),
  runProjection: vi.fn(),
  runProjections: vi.fn(),
  runMonteCarlos: vi.fn(),
  cancelMonteCarlo: vi.fn(),
  duplicatePlan: vi.fn(),
  runBacktest: vi.fn(),
  runBacktestCohort: vi.fn(),
  savePlan: vi.fn(),
  setActivePlan: vi.fn(),
  settleAccounts: vi.fn(),
}));

import { ComparisonView } from "../components/layout/ComparisonView";
import { ScenariosScreen } from "../components/layout/ScenariosScreen";
import { WhatIfScreen } from "../components/layout/WhatIfScreen";
import * as api from "../lib/api";
import { useBacktest } from "../lib/backtest";
import { usePlanStore } from "./planStore";

function scenario(id: string, name: string, millions: number): Plan {
  return {
    id,
    schema_version: 2,
    name,
    sample: false,
    people: [
      {
        id: "p1",
        name: "Alex",
        birth: { year: 1983, month: 8 },
        retirement: { year: 2038, month: 12 },
        life_expectancy_age: 90,
      },
    ],
    accounts: [
      {
        id: "a1",
        owner: "p1",
        kind: "Taxable",
        name: "Savings",
        balance: millions * 1_000_000,
        cost_basis: null,
        allocation: { strategy: "aggressive" },
        plan_type: "Brokerage",
        contributions: [],
        one_time_contributions: [],
        employer_match: null,
        rule_of_55: false,
      },
    ],
    streams: [],
    social_security: [],
    assumptions: {
      inflation: 0.025,
      strategy_returns: {
        very_aggressive: 0.07,
        aggressive: 0.07,
        moderate: 0.06,
        conservative: 0.04,
        very_conservative: 0.04,
      },
      strategy_volatility: {
        very_aggressive: 0.16,
        aggressive: 0.16,
        moderate: 0.12,
        conservative: 0.09,
        very_conservative: 0.09,
      },
      social_security_reduction: null,
    },
    sim_config: {
      start: { year: 2026, month: 1 },
      period: "Year",
      display_real_dollars: false,
    },
  } as unknown as Plan;
}

/** The plan files. */
let disk: Record<string, Plan>;

const worth = (plan: Plan) => plan.accounts[0]?.balance ?? 0;

function projectionOf(plan: Plan): Projection {
  const snapshot = {
    period_start: { year: 2026, month: 1 },
    net_worth: worth(plan),
    deflator: 1,
    deflator_end: 1,
    taxes: 0,
    early_withdrawal_penalty: 0,
  };
  return {
    snapshots: [snapshot],
    warnings: [],
    streams: [],
    one_time: [],
  } as unknown as Projection;
}

/** $4M succeeds 40% of the time. */
function monteCarloOf(plan: Plan): MonteCarloResult {
  return {
    n_paths: 1000,
    success_rate: worth(plan) / 10_000_000,
    percentiles: [],
    diagnostics: diagnostics(),
  };
}

const store = () => usePlanStore.getState();

/** Everything that works a result out, or throws one away. */
const work = () => ({
  projection: vi.mocked(api.runProjection).mock.calls.length,
  projections: vi.mocked(api.runProjections).mock.calls.length,
  monteCarlo: vi.mocked(api.runMonteCarlos).mock.calls.length,
  cancelled: vi.mocked(api.cancelMonteCarlo).mock.calls.length,
  settled: vi.mocked(api.settleAccounts).mock.calls.length,
  backtest: vi.mocked(api.runBacktest).mock.calls.length,
});

const rate = () => store().monteCarlo?.success_rate;
const shown = () => store().projection?.snapshots[0]?.net_worth;

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Past every debounce, and through whatever resolves behind it. */
const settle = () => advance(1000);

async function open(paths = 1000) {
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(paths);
  await act(async () => {
    await store().init();
  });
  await settle();
}

async function edit(mutate: (draft: Plan) => void) {
  await act(async () => store().updatePlan(mutate));
}

const rename = (name = "Renamed") =>
  edit((draft) => {
    draft.name = name;
  });

async function switchDollars() {
  await act(async () => store().setRealDollars(true));
}

const setBalance = (millions: number) =>
  edit((draft) => {
    const account = draft.accounts[0];
    if (account) account.balance = millions * 1_000_000;
  });

/** Holds the next call of `mock` until `land`. */
function holdNext<A extends unknown[], R>(
  mock: (...args: A) => Promise<R>,
  answer: (...args: A) => R,
) {
  const held = { land: () => {} };
  vi.mocked(mock).mockImplementationOnce((...args: A) => {
    const value = answer(...args);
    return new Promise<R>((resolve) => {
      held.land = () => resolve(value);
    });
  });
  return held;
}

/** A results-table row's net worth at plan end and success rate. */
function row(name: string) {
  const cells = screen.getByRole("row", { name: new RegExp(`^${name}`) }).children;
  // The first piece of the net worth cell is the figure; its year follows.
  return [cells[1]?.firstChild?.textContent, cells[5]?.textContent];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  disk = {
    base: scenario("base", "Base plan", 4),
    other: scenario("other", "Other plan", 5),
  };
  usePlanStore.setState(usePlanStore.getInitialState(), true);

  const read = (id: string) => structuredClone(disk[id] as Plan);
  vi.mocked(api.listPlans).mockImplementation(async () =>
    Object.values(disk).map((p) => planSummary(p.id, p.name)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => read("base"));
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => read(id));
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    disk[plan.id] = structuredClone(plan);
    return NO_EFFECTS;
  });
  vi.mocked(api.duplicatePlan).mockImplementation(async (id, name) => {
    disk.copy = { ...read(id), id: "copy", name };
    return read("copy");
  });
  vi.mocked(api.getHousehold).mockResolvedValue({ id: "home" } as never);
  vi.mocked(api.getPresets).mockResolvedValue({} as never);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockImplementation(async (plan) => projectionOf(plan));
  vi.mocked(api.runProjections).mockImplementation(async (plans) =>
    plans.map((plan) => ({ Ok: projectionOf(plan) })),
  );
  vi.mocked(api.runMonteCarlos).mockImplementation(async (plans) =>
    plans.map((plan) => ({ Ok: monteCarloOf(plan) })),
  );
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.runBacktest).mockResolvedValue({ cohorts: [] } as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each([1_000, 20_000])("at %i paths", (paths) => {
  it.each([
    ["a rename", () => rename()],
    ["a switch of dollars", () => switchDollars()],
  ])("works nothing out again for %s", async (_, change) => {
    await open(paths);
    const before = work();
    const { projection, monteCarlo } = store();

    await change();
    expect(store().projecting).toBe(false);
    await settle();

    expect(work()).toEqual(before);
    expect(store().projection).toBe(projection);
    expect(store().monteCarlo).toBe(monteCarlo);
    expect(store().monteCarloStale).toBe(false);
    expect(store().saveState).toBe("saved");
    expect(api.savePlan).toHaveBeenCalledTimes(1);
  });

  it("keeps both after a reload", async () => {
    await open(paths);
    await rename();
    await switchDollars();
    await settle();

    usePlanStore.setState(usePlanStore.getInitialState(), true);
    await open(paths);

    expect(store().plan?.name).toBe("Renamed");
    expect(store().realDollars).toBe(true);
    expect(store().scenarios.map((s) => s.name)).toEqual(["Renamed", "Other plan"]);
  });
});

describe("a rename or a switch of dollars beside a real edit", () => {
  it.each([
    ["a rename", () => rename()],
    ["a switch of dollars", () => switchDollars()],
  ])("still recalculates an edit %s follows before it is saved", async (_, change) => {
    await open();
    await setBalance(8);
    await change();
    await settle();

    expect(shown()).toBe(8_000_000);
    expect(rate()).toBe(0.8);
    expect(store().projecting).toBe(false);
    expect(disk.base?.accounts[0]?.balance).toBe(8_000_000);
  });

  it.each([
    ["a rename", () => rename()],
    ["a switch of dollars", () => switchDollars()],
  ])("still recalculates an edit made just after %s", async (_, change) => {
    await open();
    await change();
    await setBalance(8);
    await settle();

    expect(shown()).toBe(8_000_000);
    expect(rate()).toBe(0.8);
    expect(store().saveState).toBe("saved");
  });

  it("keeps the success rate out of date above the threshold", async () => {
    await open(20_000);
    await setBalance(8);
    await rename();
    await settle();

    expect(shown()).toBe(8_000_000);
    expect(store().monteCarloStale).toBe(true);
  });

  it("lands the projection and the run an edit is still waiting for", async () => {
    await open();
    const projection = holdNext(api.runProjection, projectionOf);
    const run = holdNext(api.runMonteCarlos, (plans) =>
      plans.map((plan) => ({ Ok: monteCarloOf(plan) })),
    );
    await setBalance(8);
    await settle();
    const before = work();

    await rename();
    await settle();
    await act(async () => {
      projection.land();
      run.land();
    });
    await settle();

    expect(work()).toEqual(before);
    expect(shown()).toBe(8_000_000);
    expect(rate()).toBe(0.8);
    expect(store().projecting).toBe(false);
    expect(store().monteCarloRun).toBeNull();
  });

  it("lands a run in progress above the threshold", async () => {
    await open(20_000);
    const run = holdNext(api.runMonteCarlos, (plans) =>
      plans.map((plan) => ({ Ok: monteCarloOf(plan) })),
    );
    await setBalance(8);
    await settle();
    await act(async () => store().runMonteCarloNow());

    await rename();
    await switchDollars();
    await settle();
    await act(async () => run.land());

    expect(api.cancelMonteCarlo).not.toHaveBeenCalled();
    expect(rate()).toBe(0.8);
    expect(store().monteCarloStale).toBe(false);
  });

  it("lands the projection and the run of a scenario just opened", async () => {
    await open();
    const projection = holdNext(api.runProjection, projectionOf);
    const run = holdNext(api.runMonteCarlos, (plans) =>
      plans.map((plan) => ({ Ok: monteCarloOf(plan) })),
    );
    await act(async () => void store().switchScenario("other"));
    await rename();
    await settle();
    await act(async () => {
      projection.land();
      run.land();
    });
    await settle();

    expect(shown()).toBe(5_000_000);
    expect(rate()).toBe(0.5);
    expect(store().projecting).toBe(false);
    expect(store().household).not.toBeNull();
  });

  it("lands the projection for new tax figures", async () => {
    await open();
    // What the new figures make of the plan.
    const projection = holdNext(api.runProjection, () =>
      projectionOf(scenario("base", "Base plan", 2)),
    );
    await act(async () => void store().taxFiguresChanged());
    await rename();
    await settle();
    await act(async () => projection.land());

    expect(shown()).toBe(2_000_000);
    expect(store().projecting).toBe(false);
  });

  it("says a rename could not be saved", async () => {
    await open();
    vi.mocked(api.savePlan).mockRejectedValueOnce("the disk is full");
    await rename();
    await settle();

    expect(store().saveState).toBe("failed");
    expect(store().error).toBe("the disk is full");
    expect(rate()).toBe(0.4);
  });
});

describe("History, open", () => {
  it("does not replay for a rename or a switch of dollars", async () => {
    await open();
    renderHook(() => {
      const plan = usePlanStore((s) => s.plan);
      const projection = usePlanStore((s) => s.projection);
      return useBacktest(plan, projection);
    });
    await settle();
    const before = work();

    await rename();
    await switchDollars();
    await settle();

    expect(work()).toEqual(before);
  });
});

describe.each([1_000, 20_000])("What-if at %i paths", (paths) => {
  async function move() {
    await open(paths);
    render(<WhatIfScreen />);
    fireEvent.change(screen.getByRole("slider", { name: "Spending" }), {
      target: { value: "0.9" },
    });
    await settle();
    const run = screen.queryByRole("button", { name: "Run" });
    if (run) fireEvent.click(run);
    await settle();
    expect(row("Base plan")).toEqual([expect.anything(), expect.stringContaining("40%")]);
    expect(row("What-if")).toEqual([expect.anything(), expect.stringContaining("40%")]);
  }

  it.each([
    ["a rename", () => rename()],
    ["a switch of dollars", () => switchDollars()],
  ])("keeps both success rates and says nothing after %s", async (_, change) => {
    await move();
    const before = work();

    await change();
    await settle();

    expect(work()).toEqual(before);
    expect(screen.queryByText(/changed while this was open/)).toBeNull();
    const name = store().plan?.name ?? "";
    expect(row(name)).toEqual([expect.anything(), expect.stringContaining("40%")]);
    expect(row("What-if")).toEqual([expect.anything(), expect.stringContaining("40%")]);
  });

  it("still says so for a real edit after a rename", async () => {
    await move();
    await rename();
    await setBalance(8);
    await settle();

    expect(screen.getByText(/Renamed changed while this was open/)).toBeTruthy();
  });

  it("saves the What-if with the dollar basis on screen", async () => {
    await move();
    await rename();
    await switchDollars();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();

    expect(disk.copy?.sim_config.display_real_dollars).toBe(true);
    expect(disk.copy?.name).toMatch(/^Renamed — spending/);
    expect(disk.base?.name).toBe("Renamed");
  });
});

describe.each([1_000, 20_000])("Comparison at %i paths", (paths) => {
  async function compare() {
    await open(paths);
    render(<ComparisonView />);
    await settle();
    const run = screen.queryByRole("button", { name: "Run" });
    if (run) fireEvent.click(run);
    await settle();
    expect(row("Base plan")).toEqual([expect.anything(), expect.stringContaining("40%")]);
    expect(row("Other plan")).toEqual([
      expect.anything(),
      expect.stringContaining("50%"),
    ]);
  }

  it("shows a new name at once and works nothing out again", async () => {
    await compare();
    const before = work();

    await rename();
    expect(row("Renamed")).toEqual([expect.anything(), expect.stringContaining("40%")]);
    await switchDollars();
    await settle();

    expect(work()).toEqual(before);
    expect(row("Renamed")).toEqual([expect.anything(), expect.stringContaining("40%")]);
    expect(screen.getByText("Renamed is the base", { exact: false })).toBeTruthy();
  });

  it("keeps the renamed scenario's rate once another is opened", async () => {
    await compare();
    await rename();
    await settle();
    vi.mocked(api.runMonteCarlos).mockClear();

    await act(async () => {
      await store().switchScenario("other");
    });
    await settle();

    // The opening run of the scenario switched to, and no batch beside it.
    const ran = vi.mocked(api.runMonteCarlos).mock.calls.flatMap(([plans]) => plans);
    expect(ran.map((p) => p.id)).toEqual(["other"]);
    expect(row("Renamed")).toEqual([expect.anything(), expect.stringContaining("40%")]);
  });
});

describe("Scenarios", () => {
  it("keeps a new scenario's name being typed when the dollars are switched", async () => {
    await open();
    render(<ScenariosScreen />);
    await settle();
    const field = () =>
      screen.getByRole("textbox", { name: "New scenario name" }) as HTMLInputElement;
    fireEvent.change(field(), { target: { value: "Retire later" } });

    await switchDollars();
    expect(field().value).toBe("Retire later");

    await rename();
    expect(field().value).toBe("Renamed copy");
  });
});
