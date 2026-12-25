import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnostics, NO_EFFECTS, planSummary } from "../test/fixtures";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Projection } from "../types/generated/Projection";

// Answers kept across a change they depend on (#247): new tax figures, or a
// household file rewritten beyond the scenario on screen. The mocked backend
// below works every answer out from what is "on disk" at the time, so a figure
// left over from before is visibly the old one.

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
  deletePlan: vi.fn(),
  duplicatePlan: vi.fn(),
  runBacktest: vi.fn(),
  runBacktestCohort: vi.fn(),
  savePlan: vi.fn(),
  setActivePlan: vi.fn(),
  restoreSnapshot: vi.fn(),
  restoreUnreadableFile: vi.fn(),
  refreshHousehold: vi.fn(),
}));

import { ComparisonView } from "../components/layout/ComparisonView";
import { useScenarioPlans } from "../components/layout/ScenarioChanges";
import { WhatIfScreen } from "../components/layout/WhatIfScreen";
import * as api from "../lib/api";
import { useBacktest } from "../lib/backtest";
import { currencyCompact } from "../lib/format";
import { usePlanStore } from "./planStore";

const NAMES: Record<string, string> = { base: "Base plan", other: "Other plan" };

/** The household's one balance, in millions, as each scenario reads it. */
let disk: Record<string, number>;
/** What the tax figures in force do to every answer: 1, or 2 once changed. */
let figures: number;

function scenario(id: string, millions = disk[id] ?? 0): Plan {
  return {
    id,
    schema_version: 2,
    name: NAMES[id] ?? id,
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

const worth = (plan: Plan) => (plan.accounts[0]?.balance ?? 0) / figures;

/** One year, ending with the plan's balance over the figures in force. */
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

/** $4M succeeds 40% of the time, at the figures the app started with. */
function monteCarloOf(plan: Plan): MonteCarloResult {
  return {
    n_paths: 1000,
    success_rate: worth(plan) / 10_000_000,
    percentiles: [],
    diagnostics: diagnostics(),
  };
}

const store = () => usePlanStore.getState();
const calls = () => ({
  projection: vi.mocked(api.runProjection).mock.calls.length,
  projections: vi.mocked(api.runProjections).mock.calls.length,
  monteCarlo: vi.mocked(api.runMonteCarlos).mock.calls.length,
});

/** Past every debounce, and through whatever resolves behind it. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
}

async function open(paths = 1000) {
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(paths);
  await act(async () => {
    await store().init();
  });
  await settle();
}

async function changeTaxFigures() {
  figures = 2;
  await act(async () => {
    await store().taxFiguresChanged();
  });
  await settle();
}

async function restoreSnapshot() {
  await act(async () => {
    await store().restoreSnapshot("2030-01-01");
  });
  await settle();
}

/** An amount as the tables write it. Node versions disagree on whether a round
 * one keeps its ".0", so it is never typed out here. */
const money = (millions: number) => currencyCompact(millions * 1_000_000);

/** A results-table row: scenario, net worth at plan end, and success rate. */
function row(name: string) {
  const cells = screen.getByRole("row", { name: new RegExp(`^${name}`) }).children;
  // The first piece of the net worth cell is the figure; its year follows.
  return [cells[1]?.firstChild?.textContent, cells[5]?.textContent];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  disk = { base: 4, other: 5 };
  figures = 1;
  usePlanStore.setState(usePlanStore.getInitialState(), true);

  vi.mocked(api.listPlans).mockImplementation(async () =>
    Object.keys(disk).map((id) => planSummary(id, NAMES[id] ?? id)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => scenario("base"));
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => scenario(id));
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
  // A save writes the balance for the whole household.
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    const millions = (plan.accounts[0]?.balance ?? 0) / 1_000_000;
    disk = Object.fromEntries(Object.keys(disk).map((id) => [id, millions]));
    return NO_EFFECTS;
  });
  vi.mocked(api.restoreSnapshot).mockImplementation(async (id) => {
    disk = { base: 6, other: 7 };
    return scenario(id);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Comparison, open", () => {
  async function compare(paths?: number) {
    await open(paths);
    render(<ComparisonView />);
    await settle();
    expect(row("Base plan")).toEqual([money(4), expect.stringContaining("40%")]);
    expect(row("Other plan")).toEqual([money(5), expect.stringContaining("50%")]);
  }

  it("works every figure out again when the tax figures change", async () => {
    await compare();
    await changeTaxFigures();

    expect(row("Base plan")).toEqual([money(2), expect.stringContaining("20%")]);
    expect(row("Other plan")).toEqual([money(2.5), expect.stringContaining("25%")]);
  });

  it("works every figure out again after a snapshot restore", async () => {
    await compare();
    await restoreSnapshot();

    expect(row("Base plan")).toEqual([money(6), expect.stringContaining("60%")]);
    expect(row("Other plan")).toEqual([money(7), expect.stringContaining("70%")]);
  });

  it("shows no success rate from the old figures while a new one waits for Run", async () => {
    await open(20_000);
    render(<ComparisonView />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await settle();
    expect(row("Other plan")).toEqual([money(5), expect.stringContaining("50%")]);

    await changeTaxFigures();
    expect(row("Base plan")).toEqual([money(2), "—"]);
    expect(row("Other plan")).toEqual([money(2.5), "—"]);

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await settle();
    expect(row("Base plan")).toEqual([money(2), expect.stringContaining("20%")]);
    expect(row("Other plan")).toEqual([money(2.5), expect.stringContaining("25%")]);
  });

  it("drops a run that was in flight when the tax figures changed", async () => {
    const answer: (() => void)[] = [];
    await open();
    vi.mocked(api.runMonteCarlos).mockImplementationOnce((plans) => {
      const old = plans.map((plan) => ({ Ok: monteCarloOf(plan) }));
      return new Promise((resolve) => answer.push(() => resolve(old)));
    });
    render(<ComparisonView />);
    await settle();

    await changeTaxFigures();
    await act(async () => answer.shift()?.());
    await settle();

    expect(row("Base plan")).toEqual([money(2), expect.stringContaining("20%")]);
    expect(row("Other plan")).toEqual([money(2.5), expect.stringContaining("25%")]);
  });

  it("reads the other scenarios again when a save reaches them", async () => {
    await compare();
    // An edit made just before the screen opened, saved after it has.
    await act(async () => {
      store().updatePlan((draft) => {
        const account = draft.accounts[0];
        if (account) account.balance = 8_000_000;
      });
    });
    await settle();

    expect(row("Base plan")).toEqual([money(8), expect.stringContaining("80%")]);
    expect(row("Other plan")).toEqual([money(8), expect.stringContaining("80%")]);
  });

  it("works every figure out again after a balance refresh", async () => {
    vi.mocked(api.refreshHousehold).mockImplementation(async () => {
      disk = { base: 8, other: 9 };
      return scenario("base");
    });
    await compare();
    await act(async () => {
      await store().refreshHousehold({} as never);
    });
    await settle();

    expect(row("Base plan")).toEqual([money(8), expect.stringContaining("80%")]);
    expect(row("Other plan")).toEqual([money(9), expect.stringContaining("90%")]);
  });

  it("reads another household's file again once it is restored", async () => {
    vi.mocked(api.restoreUnreadableFile).mockImplementation(async () => {
      disk = { ...disk, other: 9 };
    });
    await compare();
    await act(async () => {
      await store().restoreUnreadableFile("elsewhere.yaml", "2030-01-01");
    });
    await settle();

    expect(row("Other plan")).toEqual([money(9), expect.stringContaining("90%")]);
  });

  it("recalculates nothing when nothing changed", async () => {
    await compare();
    const before = calls();
    await settle();
    await act(async () => {
      usePlanStore.setState({ error: "something else" });
    });
    await settle();

    expect(calls()).toEqual(before);
  });

  it("keeps the other scenarios' answers when a save changes this one alone", async () => {
    await compare();
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    vi.mocked(api.runMonteCarlos).mockClear();
    await act(async () => {
      store().updatePlan((draft) => {
        const person = draft.people[0];
        if (person) person.retirement.year = 2040;
      });
    });
    await settle();

    const run = vi.mocked(api.runMonteCarlos).mock.calls.flatMap(([plans]) => plans);
    expect(run.map((p) => p.id)).toContain("base");
    expect(run.map((p) => p.id)).not.toContain("other");
  });

  // Neither counter goes up for a delete or a duplicate, and the new scenario
  // is given the id that was freed.
  it("shows no rate of a deleted scenario under one that takes its id", async () => {
    vi.mocked(api.deletePlan).mockImplementation(async (id) => {
      disk = Object.fromEntries(Object.entries(disk).filter(([other]) => other !== id));
    });
    vi.mocked(api.duplicatePlan).mockImplementation(async () => {
      disk = { ...disk, other: disk.base ?? 0 };
      return scenario("other");
    });
    await compare();
    for (const action of [
      () => store().deleteScenario("other"),
      () => store().duplicateActive("Other plan"),
      () => store().switchScenario("base"),
    ]) {
      await act(action);
      await settle();
    }

    expect(row("Other plan")).toEqual([money(4), expect.stringContaining("40%")]);
  });
});

describe("a write still on its way when the tax figures change", () => {
  const shown = () => store().projection?.snapshots[0]?.net_worth;

  /** Edits the balance to $8M and changes the figures before the save of it
   * ends. Returns how to end it. */
  async function editThenChangeFigures() {
    await open();
    const save = { land: () => {}, fail: () => {} };
    vi.mocked(api.savePlan).mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          save.land = () => resolve(NO_EFFECTS);
          save.fail = () => reject("the disk is full");
        }),
    );
    await act(async () => {
      store().updatePlan((draft) => {
        const account = draft.accounts[0];
        if (account) account.balance = 8_000_000;
      });
    });
    await settle();
    const before = calls().projection;
    await changeTaxFigures();
    expect(calls().projection).toBe(before + 1);
    expect(shown()).toBe(4_000_000);
    return save;
  }

  it("keeps the projection from the new figures when the save lands", async () => {
    const save = await editThenChangeFigures();
    const before = calls();
    await act(async () => save.land());
    await settle();

    expect(shown()).toBe(4_000_000);
    expect(store().projecting).toBe(false);
    expect(store().saveState).toBe("saved");
    expect(calls().projection).toBe(before.projection);
  });

  it("still says why the save failed", async () => {
    const save = await editThenChangeFigures();
    await act(async () => save.fail());
    await settle();

    expect(shown()).toBe(4_000_000);
    expect(store().projecting).toBe(false);
    expect(store().saveState).toBe("failed");
    expect(store().error).toBe("the disk is full");
  });

  it("projects under the new figures even if the presets can't be read", async () => {
    await open();
    vi.mocked(api.getPresets).mockRejectedValueOnce("unreadable");
    await changeTaxFigures();

    expect(shown()).toBe(2_000_000);
    expect(store().projecting).toBe(false);
  });

  it("keeps it too when the scenario just opened is still being recorded", async () => {
    await open();
    let recorded = () => {};
    vi.mocked(api.setActivePlan).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          recorded = () => resolve(undefined);
        }),
    );
    await act(async () => {
      void store().switchScenario("other");
    });
    await settle();
    await changeTaxFigures();
    await act(async () => recorded());
    await settle();

    expect(shown()).toBe(2_500_000);
    expect(store().projecting).toBe(false);
  });
});

describe("What-if, open with a knob moved", () => {
  async function whatIf() {
    await open();
    render(<WhatIfScreen />);
    fireEvent.change(screen.getByLabelText("Spending"), { target: { value: "0.8" } });
    await settle();
    expect(row("Base plan")).toEqual([money(4), expect.stringContaining("40%")]);
    expect(row("What-if")).toEqual([money(4), expect.stringContaining("40%")]);
  }

  it("works both sides out again when the tax figures change", async () => {
    await whatIf();
    await changeTaxFigures();

    expect(row("Base plan")).toEqual([money(2), expect.stringContaining("20%")]);
    expect(row("What-if")).toEqual([money(2), expect.stringContaining("20%")]);
  });

  it("works both sides out again after a snapshot restore", async () => {
    await whatIf();
    await restoreSnapshot();

    expect(row("Base plan")).toEqual([money(6), expect.stringContaining("60%")]);
    expect(row("What-if")).toEqual([money(6), expect.stringContaining("60%")]);
  });

  it("recalculates nothing when nothing changed", async () => {
    await whatIf();
    const before = calls();
    await settle();

    expect(calls()).toEqual(before);
  });
});

describe("switching between screens", () => {
  it("runs no Monte Carlo again", async () => {
    await open();
    const before = vi.mocked(api.runMonteCarlos).mock.calls.length;
    for (let visit = 0; visit < 2; visit++) {
      const { unmount } = render(<WhatIfScreen />);
      await settle();
      unmount();
    }

    expect(api.runMonteCarlos).toHaveBeenCalledTimes(before);
  });
});

describe("History, open", () => {
  it("replays the plan again for new tax figures and after a restore", async () => {
    await open();
    renderHook(() =>
      useBacktest(
        usePlanStore((s) => s.plan),
        usePlanStore((s) => s.projection),
      ),
    );
    await settle();
    expect(api.runBacktest).toHaveBeenCalledTimes(1);

    await changeTaxFigures();
    expect(api.runBacktest).toHaveBeenCalledTimes(2);

    await restoreSnapshot();
    expect(api.runBacktest).toHaveBeenCalledTimes(3);
  });
});

describe("the Scenarios screen's change summaries", () => {
  it("read the other scenarios again when a save reaches them", async () => {
    await open();
    const { result } = renderHook(() =>
      useScenarioPlans(
        usePlanStore((s) => s.scenarios),
        usePlanStore((s) => s.plan),
      ),
    );
    await settle();
    await act(async () => {
      store().updatePlan((draft) => {
        const account = draft.accounts[0];
        if (account) account.balance = 8_000_000;
      });
    });
    await settle();

    expect(result.current("other")?.accounts[0]?.balance).toBe(8_000_000);
  });
});

describe("the open plan's own run", () => {
  it("doesn't land if the tax figures changed while it was in flight", async () => {
    // Over the threshold, so the change cancels rather than replaces it, and
    // it can finish before the cancel reaches it.
    vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
      min_paths: 100,
      max_paths: 100_000,
      auto_run_max_paths: 500,
    });
    await open();
    const answer: (() => void)[] = [];
    vi.mocked(api.runMonteCarlos).mockImplementationOnce((plans) => {
      const old = plans.map((plan) => ({ Ok: monteCarloOf(plan) }));
      return new Promise((resolve) => answer.push(() => resolve(old)));
    });
    act(() => store().rerollSeed());

    await changeTaxFigures();
    await act(async () => answer.shift()?.());
    await settle();

    // The figure from before stays up, marked stale.
    expect(store()).toMatchObject({ monteCarloStale: true, monteCarloRun: null });
  });

  it("still lands when a save reaches other scenarios while it runs", async () => {
    await open();
    const answer: (() => void)[] = [];
    vi.mocked(api.runMonteCarlos).mockImplementationOnce((plans) => {
      const run = plans.map((plan) => ({ Ok: monteCarloOf(plan) }));
      return new Promise((resolve) => answer.push(() => resolve(run)));
    });
    await act(async () => {
      store().updatePlan((draft) => {
        const account = draft.accounts[0];
        if (account) account.balance = 8_000_000;
      });
    });
    await settle();
    await act(async () => answer.shift()?.());

    expect(store().monteCarlo?.success_rate).toBe(0.8);
  });
});
