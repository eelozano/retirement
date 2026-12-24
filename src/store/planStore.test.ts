import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnostics, NO_EFFECTS, planSummary } from "../test/fixtures";
import type { MonteCarloConfig } from "../types/generated/MonteCarloConfig";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Projection } from "../types/generated/Projection";

// api.ts is the seam between the store and Tauri IPC — mocking it here
// (rather than the raw @tauri-apps/api/core invoke) keeps these tests about
// the store's own async ordering, not the IPC transport.
vi.mock("../lib/api", () => ({
  listPlans: vi.fn(),
  loadPlan: vi.fn(),
  loadPlanNamed: vi.fn(),
  getHousehold: vi.fn(() => Promise.resolve(null)),
  runProjection: vi.fn(),
  savePlan: vi.fn(),
  setActivePlan: vi.fn(),
  duplicatePlan: vi.fn(),
  deletePlan: vi.fn(),
  createPlan: vi.fn(),
  createSamplePlan: vi.fn(),
  getPresets: vi.fn(),
  runMonteCarlos: vi.fn(),
  cancelMonteCarlo: vi.fn(),
  getMonteCarloPaths: vi.fn(),
  setMonteCarloPaths: vi.fn(),
  getMonteCarloLimits: vi.fn(),
  restoreSnapshot: vi.fn(),
  refreshHousehold: vi.fn(),
  setStorageDir: vi.fn(),
}));

import * as api from "../lib/api";
import { usePlanStore } from "./planStore";

// The Plan screen's run is a batch of one. This presents the backend as that
// one plan's result, so the tests below read in terms of the plan they run.
const runMonteCarlo =
  vi.fn<
    (
      plan: Plan,
      config: MonteCarloConfig,
      runId: number,
      onProgress: (progress: api.MonteCarloProgress) => void,
    ) => Promise<MonteCarloResult | null>
  >();
vi.mocked(api.runMonteCarlos).mockImplementation(
  async (plans, config, runId, onProgress) => {
    const plan = plans[0];
    if (!plan) throw new Error("the Plan screen always runs one plan");
    const result = await runMonteCarlo(plan, config, runId, onProgress);
    return result ? [{ Ok: result }] : null;
  },
);

function makePlan(overrides: Partial<Plan>): Plan {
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
      start: { year: 2025, month: 1 },
      period: "Year",
      display_real_dollars: false,
    },
    ...overrides,
  };
}

const projection: Projection = { snapshots: [], warnings: [], streams: [], one_time: [] };

function mcResult(success_rate: number, n_paths: number): MonteCarloResult {
  return { n_paths, success_rate, percentiles: [], diagnostics: diagnostics() };
}

/** A promise whose resolution this test controls, so a run can be held open
 * while assertions are made about everything that should not be waiting on
 * it. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The store's own debounce, plus enough slack that the timer has fired. */
const PAST_DEBOUNCE_MS = 400;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  usePlanStore.setState({
    scenarios: [],
    plan: null,
    household: null,
    initialized: false,
    projection: null,
    monteCarlo: null,
    monteCarloPaths: null,
    projecting: false,
    error: null,
    saveState: "saved",
    unsavedPrompt: null,
    realDollars: false,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("switchScenario", () => {
  it("flushes a pending debounced edit before loading the other scenario", async () => {
    const base = makePlan({ id: "base-plan", name: "Base plan" });
    const editedBase = { ...base, name: "Edited base" };
    const sellHome = makePlan({ id: "sell-home", name: "Sell the home" });

    usePlanStore.setState({ plan: base, projection, scenarios: [] });
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    vi.mocked(api.loadPlanNamed).mockResolvedValue(sellHome);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);

    // An edit lands but its 300ms debounce hasn't fired yet.
    usePlanStore.getState().updatePlan((draft) => {
      draft.name = editedBase.name;
    });
    expect(api.savePlan).not.toHaveBeenCalled();

    await usePlanStore.getState().switchScenario("sell-home");

    // The edit to the outgoing scenario was persisted, not dropped.
    expect(api.savePlan).toHaveBeenCalledWith(
      expect.objectContaining({ id: "base-plan", name: "Edited base" }),
    );
    expect(api.loadPlanNamed).toHaveBeenCalledWith("sell-home");
    expect(usePlanStore.getState().plan?.id).toBe("sell-home");
  });

  it("is a no-op when switching to the already-active scenario", async () => {
    const base = makePlan({ id: "base-plan" });
    usePlanStore.setState({ plan: base, projection });

    await usePlanStore.getState().switchScenario("base-plan");

    expect(api.loadPlanNamed).not.toHaveBeenCalled();
  });
});

describe("duplicateActive", () => {
  it("duplicates the active scenario, refreshes the list, and switches to the copy", async () => {
    const base = makePlan({ id: "base-plan", name: "Base plan" });
    const copy = makePlan({ id: "sell-home", name: "Sell the home" });

    usePlanStore.setState({ plan: base, projection, scenarios: [] });
    vi.mocked(api.duplicatePlan).mockResolvedValue(copy);
    vi.mocked(api.listPlans).mockResolvedValue([
      planSummary("base-plan", "Base plan"),
      planSummary("sell-home", "Sell the home"),
    ]);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);

    await usePlanStore.getState().duplicateActive("Sell the home");

    expect(api.duplicatePlan).toHaveBeenCalledWith("base-plan", "Sell the home");
    expect(usePlanStore.getState().scenarios).toHaveLength(2);
    expect(usePlanStore.getState().plan?.id).toBe("sell-home");
  });
});

describe("promoteToScenario", () => {
  it("applies the recipe to the copy, saves it, and switches to it", async () => {
    const base = makePlan({ id: "base-plan", name: "Base plan" });
    const copy = makePlan({ id: "spend-less", name: "Spend less" });

    usePlanStore.setState({ plan: base, projection, scenarios: [] });
    vi.mocked(api.duplicatePlan).mockResolvedValue(copy);
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    vi.mocked(api.listPlans).mockResolvedValue([
      planSummary("base-plan", "Base plan"),
      planSummary("spend-less", "Spend less"),
    ]);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);

    await usePlanStore.getState().promoteToScenario("Spend less", (draft) => {
      draft.assumptions.inflation = 0.05;
    });

    expect(api.duplicatePlan).toHaveBeenCalledWith("base-plan", "Spend less");
    expect(api.savePlan).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "spend-less",
        assumptions: expect.objectContaining({ inflation: 0.05 }),
      }),
    );
    expect(usePlanStore.getState().plan?.id).toBe("spend-less");
    expect(usePlanStore.getState().plan?.assumptions.inflation).toBe(0.05);
    // The scenario it was promoted from is untouched — that is the whole
    // point of promoting rather than editing.
    expect(base.assumptions.inflation).toBe(0.03);
  });

  it("keeps the copy's identity whatever the recipe does to it", async () => {
    const base = makePlan({ id: "base-plan", name: "Base plan" });
    const copy = makePlan({ id: "spend-less", name: "Spend less" });

    usePlanStore.setState({ plan: base, projection, scenarios: [] });
    vi.mocked(api.duplicatePlan).mockResolvedValue(copy);
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    vi.mocked(api.listPlans).mockResolvedValue([]);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);

    await usePlanStore.getState().promoteToScenario("Spend less", (draft) => {
      draft.id = "base-plan";
      draft.name = "Base plan";
    });

    // A recipe that reaches for the id must not be able to write over the
    // plan it was branched from.
    expect(api.savePlan).toHaveBeenCalledWith(
      expect.objectContaining({ id: "spend-less", name: "Spend less" }),
    );
  });
});

describe("restoreSnapshot", () => {
  // A snapshot is of the whole household — its balances and every scenario —
  // so restoring one restores the scenario *list* too (#109). A scenario
  // branched since the snapshot is gone, and the backend hands back whichever
  // scenario the household actually has.
  it("refreshes the switcher and opens what the household came back as", async () => {
    const branched = makePlan({ id: "retire-early", name: "Retire early" });
    const restored = makePlan({ id: "base-plan", name: "Base plan" });

    usePlanStore.setState({
      plan: branched,
      projection,
      scenarios: [
        planSummary("base-plan", "Base plan"),
        planSummary("retire-early", "Retire early"),
      ],
    });
    vi.mocked(api.restoreSnapshot).mockResolvedValue(restored);
    vi.mocked(api.listPlans).mockResolvedValue([planSummary("base-plan", "Base plan")]);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);

    await usePlanStore.getState().restoreSnapshot("2026-09-01T10-00-00-000Z");

    expect(api.restoreSnapshot).toHaveBeenCalledWith(
      "retire-early",
      "2026-09-01T10-00-00-000Z",
    );
    expect(usePlanStore.getState().scenarios.map((s) => s.id)).toEqual(["base-plan"]);
    expect(usePlanStore.getState().plan?.id).toBe("base-plan");
    // The plan on screen and the one recorded for next launch agree.
    expect(api.setActivePlan).toHaveBeenCalledWith("base-plan");
  });
});

describe("refreshHousehold", () => {
  it("flushes a pending edit, then opens what the refresh composed", async () => {
    const before = makePlan({ id: "base-plan" });
    const after = makePlan({
      id: "base-plan",
      sim_config: {
        start: { year: 2026, month: 12 },
        period: "Year",
        display_real_dollars: false,
      },
    });

    usePlanStore.setState({ plan: before, projection, scenarios: [] });
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
    vi.mocked(api.refreshHousehold).mockResolvedValue(after);

    // An edit whose 300ms debounce has not fired. It describes the plan as it
    // was *before* the refresh, and would land on top of it with the old
    // start still on it.
    usePlanStore.getState().updatePlan((draft) => {
      draft.name = "Edited";
    });

    await usePlanStore.getState().refreshHousehold({
      as_of: { year: 2026, month: 12 },
      accounts: [],
      benefits: [],
      rates: [],
    });

    expect(api.savePlan).toHaveBeenCalledWith(
      expect.objectContaining({ id: "base-plan", name: "Edited" }),
    );
    // The scenario id is the store's to supply — the screen does not know it.
    expect(api.refreshHousehold).toHaveBeenCalledWith(
      expect.objectContaining({ scenario_id: "base-plan" }),
    );
    expect(usePlanStore.getState().plan?.sim_config.start).toEqual({
      year: 2026,
      month: 12,
    });
    // Re-read, so the as-of cue and the per-account dates follow the ledger.
    expect(api.getHousehold).toHaveBeenCalledWith("base-plan");
  });

  it("rejects to the screen rather than raising a banner over every other one", async () => {
    usePlanStore.setState({ plan: makePlan({ id: "base-plan" }), projection });
    vi.mocked(api.refreshHousehold).mockRejectedValue(
      "June 2026 is before the balances on file",
    );

    await expect(
      usePlanStore.getState().refreshHousehold({
        as_of: { year: 2026, month: 6 },
        accounts: [],
        benefits: [],
        rates: [],
      }),
    ).rejects.toThrow("before the balances on file");

    expect(usePlanStore.getState().error).toBeNull();
    // And nothing moved.
    expect(usePlanStore.getState().plan?.sim_config.start).toEqual({
      year: 2025,
      month: 1,
    });
  });
});

describe("deleteScenario", () => {
  it("switches to another scenario when the active one is deleted", async () => {
    const base = makePlan({ id: "base-plan" });
    const sellHome = makePlan({ id: "sell-home", name: "Sell the home" });

    usePlanStore.setState({
      plan: base,
      projection,
      scenarios: [
        planSummary("base-plan", "Base plan"),
        planSummary("sell-home", "Sell the home"),
      ],
    });
    vi.mocked(api.deletePlan).mockResolvedValue(undefined);
    vi.mocked(api.listPlans).mockResolvedValue([
      planSummary("sell-home", "Sell the home"),
    ]);
    vi.mocked(api.loadPlanNamed).mockResolvedValue(sellHome);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);

    await usePlanStore.getState().deleteScenario("base-plan");

    expect(api.deletePlan).toHaveBeenCalledWith("base-plan");
    expect(usePlanStore.getState().plan?.id).toBe("sell-home");
  });

  it("leaves the active scenario alone when deleting a different one", async () => {
    const base = makePlan({ id: "base-plan" });
    usePlanStore.setState({
      plan: base,
      projection,
      scenarios: [
        planSummary("base-plan", "Base plan"),
        planSummary("sell-home", "Sell the home"),
      ],
    });
    vi.mocked(api.deletePlan).mockResolvedValue(undefined);
    vi.mocked(api.listPlans).mockResolvedValue([planSummary("base-plan", "Base plan")]);

    await usePlanStore.getState().deleteScenario("sell-home");

    expect(api.loadPlanNamed).not.toHaveBeenCalled();
    expect(usePlanStore.getState().plan?.id).toBe("base-plan");
  });
});

// The point of these: Monte Carlo used to be awaited in the same
// `Promise.all` as the deterministic projection, so every tile on the Plan
// screen waited on it. Once the path count became a user setting that can
// reach 25,000 paths (~900ms), that coupling would have stalled every edit.
// The contract now is that the projection never waits on Monte Carlo, and
// that a Monte Carlo result is only applied if it is still relevant when it
// lands.
describe("Monte Carlo decoupling", () => {
  it("applies the projection while the Monte Carlo run is still in flight", async () => {
    const base = makePlan({ id: "base-plan" });
    const previous = mcResult(0.9, 5000);
    const run = deferred<MonteCarloResult>();

    usePlanStore.setState({
      plan: base,
      projection: null,
      monteCarlo: previous,
      monteCarloPaths: 5000,
    });
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    runMonteCarlo.mockReturnValue(run.promise);

    usePlanStore.getState().updatePlan((draft) => {
      draft.assumptions.inflation = 0.04;
    });
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);

    // `run` is deliberately still unresolved. The deterministic half of the
    // screen is nonetheless done and no longer showing a pending state — this
    // is the assertion the old `Promise.all` could not have satisfied.
    expect(usePlanStore.getState().projection).toBe(projection);
    expect(usePlanStore.getState().projecting).toBe(false);
    // And the previous success rate is still on screen rather than blanked to
    // "—" for the duration of the run.
    expect(usePlanStore.getState().monteCarlo).toBe(previous);

    const fresh = mcResult(0.81, 5000);
    run.resolve(fresh);
    await vi.advanceTimersByTimeAsync(0);

    expect(usePlanStore.getState().monteCarlo).toBe(fresh);
  });

  it("drops a Monte Carlo result whose plan is no longer the active one", async () => {
    const base = makePlan({ id: "base-plan" });
    const previous = mcResult(0.9, 5000);
    const run = deferred<MonteCarloResult>();

    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: previous,
      monteCarloPaths: 5000,
    });
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    runMonteCarlo.mockReturnValue(run.promise);

    usePlanStore.getState().updatePlan((draft) => {
      draft.assumptions.inflation = 0.04;
    });
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);

    // A second edit lands while the first run is still going, so the run in
    // flight now describes a plan the user has already moved past.
    usePlanStore.getState().updatePlan((draft) => {
      draft.assumptions.inflation = 0.05;
    });
    run.resolve(mcResult(0.42, 5000));
    await vi.advanceTimersByTimeAsync(0);

    expect(usePlanStore.getState().monteCarlo).toBe(previous);
  });

  it("clears the success rate on a scenario switch rather than showing the outgoing one", async () => {
    const base = makePlan({ id: "base-plan" });
    const sellHome = makePlan({ id: "sell-home", name: "Sell the home" });
    const run = deferred<MonteCarloResult>();

    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: mcResult(0.9, 5000),
      monteCarloPaths: 5000,
    });
    vi.mocked(api.loadPlanNamed).mockResolvedValue(sellHome);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
    runMonteCarlo.mockReturnValue(run.promise);

    await usePlanStore.getState().switchScenario("sell-home");

    // Unlike an edit, this is a different plan entirely — keeping the old
    // number would attribute one scenario's odds to another.
    expect(usePlanStore.getState().plan?.id).toBe("sell-home");
    expect(usePlanStore.getState().monteCarlo).toBeNull();
  });

  it("re-runs only Monte Carlo when the path count changes", async () => {
    const base = makePlan({ id: "base-plan" });
    const fresh = mcResult(0.895, 25000);

    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: mcResult(0.89, 5000),
      monteCarloPaths: 5000,
    });
    vi.mocked(api.setMonteCarloPaths).mockResolvedValue(undefined);
    runMonteCarlo.mockResolvedValue(fresh);

    await usePlanStore.getState().setMonteCarloPaths(25000);
    // Resolves once saved, not once the run lands.
    await vi.advanceTimersByTimeAsync(0);

    expect(api.setMonteCarloPaths).toHaveBeenCalledWith(25000);
    expect(runMonteCarlo).toHaveBeenCalledWith(
      base,
      { n_paths: 25000, seed: expect.any(Number) },
      expect.any(Number),
      expect.any(Function),
    );
    // The deterministic projection does not depend on the path count.
    expect(api.runProjection).not.toHaveBeenCalled();
    expect(usePlanStore.getState().monteCarlo).toBe(fresh);
    expect(usePlanStore.getState().monteCarloPaths).toBe(25000);
  });
});

/** The threshold as the backend would report it, with the path count set
 * either side of it. */
const limits = { min_paths: 100, max_paths: 100_000, auto_run_max_paths: 5000 };

describe("Monte Carlo run control", () => {
  beforeEach(() => {
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
    vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  });

  it("above the threshold, an edit marks the result stale and does not re-run", async () => {
    const base = makePlan({ id: "base-plan" });
    const previous = mcResult(0.9, 25000);
    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: previous,
      monteCarloPaths: 25000,
      monteCarloLimits: limits,
      monteCarloStale: false,
      monteCarloRun: null,
    });

    usePlanStore.getState().updatePlan((draft) => {
      draft.assumptions.inflation = 0.04;
    });
    // Stale from the keystroke, before the debounce has fired.
    expect(usePlanStore.getState().monteCarloStale).toBe(true);

    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);
    expect(api.runProjection).toHaveBeenCalled();
    expect(runMonteCarlo).not.toHaveBeenCalled();
    // The last figure stays on screen, flagged, rather than blanking.
    expect(usePlanStore.getState().monteCarlo).toBe(previous);
  });

  it("at or below the threshold, an edit re-runs as before without flagging stale", async () => {
    const base = makePlan({ id: "base-plan" });
    const fresh = mcResult(0.88, 5000);
    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: mcResult(0.9, 5000),
      monteCarloPaths: 5000,
      monteCarloLimits: limits,
      monteCarloStale: false,
      monteCarloRun: null,
    });
    runMonteCarlo.mockResolvedValue(fresh);

    usePlanStore.getState().updatePlan((draft) => {
      draft.assumptions.inflation = 0.04;
    });
    expect(usePlanStore.getState().monteCarloStale).toBe(false);

    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);
    expect(runMonteCarlo).toHaveBeenCalledTimes(1);
    expect(usePlanStore.getState().monteCarlo).toBe(fresh);
    expect(usePlanStore.getState().monteCarloRun).toBeNull();
  });

  it("an on-demand edit cancels the run in flight instead of letting it land", async () => {
    const base = makePlan({ id: "base-plan" });
    const run = deferred<MonteCarloResult | null>();
    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: mcResult(0.9, 25000),
      monteCarloPaths: 25000,
      monteCarloLimits: limits,
      monteCarloRun: null,
    });
    runMonteCarlo.mockReturnValue(run.promise);

    usePlanStore.getState().runMonteCarloNow();
    const runId = usePlanStore.getState().monteCarloRun?.runId;
    expect(runId).toEqual(expect.any(Number));

    usePlanStore.getState().updatePlan((draft) => {
      draft.assumptions.inflation = 0.04;
    });
    expect(api.cancelMonteCarlo).toHaveBeenCalledWith(runId);

    // The backend confirms the cancel with a null result.
    run.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(usePlanStore.getState().monteCarloRun).toBeNull();
    expect(usePlanStore.getState().monteCarloStale).toBe(true);
  });

  it("cancel keeps the previous result on screen and marks it stale", async () => {
    const base = makePlan({ id: "base-plan" });
    const previous = mcResult(0.9, 25000);
    const run = deferred<MonteCarloResult | null>();
    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: previous,
      monteCarloPaths: 25000,
      monteCarloLimits: limits,
      monteCarloStale: false,
      monteCarloRun: null,
    });
    runMonteCarlo.mockReturnValue(run.promise);

    usePlanStore.getState().runMonteCarloNow();
    usePlanStore.getState().cancelMonteCarlo();
    // Stale as of the click, not as of the backend's confirmation.
    expect(usePlanStore.getState().monteCarloStale).toBe(true);

    run.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    // The old `.catch(() => null)` path would have blanked this to "—".
    expect(usePlanStore.getState().monteCarlo).toBe(previous);
    expect(usePlanStore.getState().monteCarloRun).toBeNull();
  });

  it("re-roll draws a new session seed and runs with it", async () => {
    const base = makePlan({ id: "base-plan" });
    const fresh = mcResult(0.87, 5000);
    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: mcResult(0.9, 5000),
      monteCarloPaths: 5000,
      monteCarloLimits: limits,
      monteCarloSeed: 1,
      monteCarloRun: null,
    });
    runMonteCarlo.mockResolvedValue(fresh);

    usePlanStore.getState().rerollSeed();
    const seed = usePlanStore.getState().monteCarloSeed;
    expect(seed).not.toBe(1);
    expect(Number.isInteger(seed) && seed >= 0 && seed < 2 ** 32).toBe(true);
    expect(runMonteCarlo).toHaveBeenCalledWith(
      base,
      { n_paths: 5000, seed },
      expect.any(Number),
      expect.any(Function),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(usePlanStore.getState().monteCarlo).toBe(fresh);
  });

  it("a failed run blanks the tile rather than leaving a wrong figure up", async () => {
    const base = makePlan({ id: "base-plan" });
    usePlanStore.setState({
      plan: base,
      projection,
      monteCarlo: mcResult(0.9, 5000),
      monteCarloPaths: 5000,
      monteCarloLimits: limits,
      monteCarloStale: true,
      monteCarloRun: null,
    });
    runMonteCarlo.mockRejectedValue(new Error("invalid plan"));

    usePlanStore.getState().runMonteCarloNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(usePlanStore.getState().monteCarlo).toBeNull();
    expect(usePlanStore.getState().monteCarloStale).toBe(false);
    expect(usePlanStore.getState().monteCarloRun).toBeNull();
  });
});

// #103: a fresh install must not be handed an invented household, and a user
// who deletes their last scenario must land somewhere rather than have one
// resurrected.

describe("a fresh install", () => {
  /** Every call `init` fans out, with no plan on disk. */
  function mockEmptyInstall() {
    vi.mocked(api.listPlans).mockResolvedValue([]);
    vi.mocked(api.loadPlan).mockResolvedValue(null);
    vi.mocked(api.getPresets).mockResolvedValue(
      null as unknown as Awaited<ReturnType<typeof api.getPresets>>,
    );
    vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
    vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
      min_paths: 100,
      max_paths: 100000,
      auto_run_max_paths: 10000,
    });
  }

  it("initializes with no plan, and does not invent one", async () => {
    mockEmptyInstall();

    await usePlanStore.getState().init();

    const state = usePlanStore.getState();
    expect(state.plan).toBeNull();
    expect(state.initialized).toBe(true);
    // Null is a destination, not a failure.
    expect(state.error).toBeNull();
    // Nothing was projected, saved, or written on the user's behalf.
    expect(api.runProjection).not.toHaveBeenCalled();
    expect(api.savePlan).not.toHaveBeenCalled();
    expect(api.createPlan).not.toHaveBeenCalled();
    expect(api.createSamplePlan).not.toHaveBeenCalled();
  });

  it("opens the plan the user describes, with nothing added to it", async () => {
    mockEmptyInstall();
    await usePlanStore.getState().init();

    const created = makePlan({
      id: "my-plan",
      name: "My plan",
      accounts: [],
      streams: [],
    });
    vi.mocked(api.createPlan).mockResolvedValue(created);
    vi.mocked(api.listPlans).mockResolvedValue([planSummary("my-plan", "My plan")]);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
    runMonteCarlo.mockResolvedValue(mcResult(1, 1000));

    const people = [
      {
        name: "Sam",
        birth: { year: 1990, month: 4 },
        retirement: { year: 2055, month: 4 },
      },
    ];
    await usePlanStore.getState().createPlan("My plan", people);

    expect(api.createPlan).toHaveBeenCalledWith("My plan", people);
    const state = usePlanStore.getState();
    expect(state.plan?.id).toBe("my-plan");
    expect(state.plan?.sample).toBe(false);
    expect(state.scenarios).toEqual([planSummary("my-plan", "My plan")]);
  });

  it("keeps the example household marked as an example when loaded on purpose", async () => {
    mockEmptyInstall();
    await usePlanStore.getState().init();

    const sample = makePlan({
      id: "example-household",
      name: "Example household",
      sample: true,
    });
    vi.mocked(api.createSamplePlan).mockResolvedValue(sample);
    vi.mocked(api.listPlans).mockResolvedValue([
      planSummary("example-household", "Example household"),
    ]);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
    runMonteCarlo.mockResolvedValue(mcResult(1, 1000));

    await usePlanStore.getState().loadSample();

    expect(usePlanStore.getState().plan?.sample).toBe(true);
  });
});

describe("deleteScenario", () => {
  it("returns to having no plan when the last one is deleted", async () => {
    const only = makePlan({ id: "only", name: "Only plan" });
    usePlanStore.setState({
      plan: only,
      projection,
      initialized: true,
      scenarios: [planSummary("only", "Only plan")],
    });
    vi.mocked(api.deletePlan).mockResolvedValue(undefined);
    vi.mocked(api.listPlans).mockResolvedValue([]);

    await usePlanStore.getState().deleteScenario("only");

    const state = usePlanStore.getState();
    expect(state.plan).toBeNull();
    expect(state.projection).toBeNull();
    expect(state.scenarios).toEqual([]);
    expect(state.error).toBeNull();
    // Emphatically not re-opened from a seed.
    expect(api.loadPlanNamed).not.toHaveBeenCalled();
  });

  it("opens the next scenario when one remains", async () => {
    const a = makePlan({ id: "a", name: "A" });
    const b = makePlan({ id: "b", name: "B" });
    usePlanStore.setState({
      plan: a,
      projection,
      initialized: true,
      scenarios: [planSummary("a", "A"), planSummary("b", "B")],
    });
    vi.mocked(api.deletePlan).mockResolvedValue(undefined);
    vi.mocked(api.listPlans).mockResolvedValue([planSummary("b", "B")]);
    vi.mocked(api.loadPlanNamed).mockResolvedValue(b);
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
    runMonteCarlo.mockResolvedValue(mcResult(1, 1000));

    await usePlanStore.getState().deleteScenario("a");

    expect(usePlanStore.getState().plan?.id).toBe("b");
  });
});

// #239. The backend resolves the storage folder afresh on every call, so what
// matters here is which side of the switch each call lands on.
describe("changeStorageDir", () => {
  /** Two folders holding a plan with the same id, and a backend that reads
   * and writes whichever is in use. `wrote` lists every save, by folder. */
  function twoFolders() {
    const folders: Record<string, Plan | null> = {
      "/old": makePlan({ name: "Old folder" }),
      "/new": makePlan({ name: "New folder" }),
      "/empty": null,
    };
    let inUse = "/old";
    const wrote: string[] = [];

    vi.mocked(api.listPlans).mockImplementation(async () => {
      const plan = folders[inUse];
      return plan ? [planSummary(plan.id, plan.name)] : [];
    });
    vi.mocked(api.loadPlan).mockImplementation(async () => folders[inUse] ?? null);
    vi.mocked(api.savePlan).mockImplementation(async (plan) => {
      wrote.push(`${inUse}: ${plan.name}`);
      folders[inUse] = plan;
      return NO_EFFECTS;
    });
    vi.mocked(api.setStorageDir).mockImplementation(async (path) => {
      if (path === inUse) return "unchanged";
      inUse = path;
      return "opened_existing";
    });
    vi.mocked(api.runProjection).mockResolvedValue(projection);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
    vi.mocked(api.getPresets).mockResolvedValue(
      null as unknown as Awaited<ReturnType<typeof api.getPresets>>,
    );
    vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
    vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
      min_paths: 100,
      max_paths: 100000,
      auto_run_max_paths: 10000,
    });
    runMonteCarlo.mockResolvedValue(mcResult(0.9, 1000));
    return { wrote, inUse: () => inUse };
  }

  const rename = (name: string) =>
    usePlanStore.getState().updatePlan((draft) => {
      draft.name = name;
    });

  it("shows the new folder's plans, and saves later edits only there", async () => {
    const { wrote } = twoFolders();
    await usePlanStore.getState().init();

    expect(await usePlanStore.getState().changeStorageDir("/new")).toBe(
      "opened_existing",
    );

    const state = usePlanStore.getState();
    expect(state.plan?.name).toBe("New folder");
    expect(state.scenarios.map((s) => s.name)).toEqual(["New folder"]);
    expect(state.initialized).toBe(true);
    expect(wrote).toEqual([]);

    rename("Edited after");
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);
    expect(wrote).toEqual(["/new: Edited after"]);
  });

  it("saves a pending edit to the old folder, and never to the new one", async () => {
    const { wrote } = twoFolders();
    await usePlanStore.getState().init();
    rename("Edited before");

    await usePlanStore.getState().changeStorageDir("/new");
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);

    expect(wrote).toEqual(["/old: Edited before"]);
    expect(usePlanStore.getState().plan?.name).toBe("New folder");
  });

  it("waits for a save already on its way before switching", async () => {
    twoFolders();
    await usePlanStore.getState().init();
    const saving = deferred<api.AccountEffects>();
    vi.mocked(api.savePlan).mockReturnValueOnce(saving.promise);
    rename("Edited before");
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);

    const change = usePlanStore.getState().changeStorageDir("/new");
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);
    expect(api.setStorageDir).not.toHaveBeenCalled();

    saving.resolve(NO_EFFECTS);
    await change;
    expect(api.setStorageDir).toHaveBeenCalledWith("/new");
    expect(api.savePlan).toHaveBeenCalledTimes(1);
  });

  it("keeps an edit made while the folder is changing if it stays put", async () => {
    const { wrote } = twoFolders();
    await usePlanStore.getState().init();
    const switching = deferred<api.StorageChange>();
    vi.mocked(api.setStorageDir).mockReturnValueOnce(switching.promise);

    const change = usePlanStore.getState().changeStorageDir("/old");
    await vi.advanceTimersByTimeAsync(0);
    rename("Typed meanwhile");
    switching.resolve("unchanged");
    await change;
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);

    expect(usePlanStore.getState().plan?.name).toBe("Typed meanwhile");
    expect(wrote).toEqual(["/old: Typed meanwhile"]);
  });

  it("never writes an edit made while the folder is changing into the new one", async () => {
    const { wrote } = twoFolders();
    await usePlanStore.getState().init();
    const switching = deferred<api.StorageChange>();
    vi.mocked(api.setStorageDir).mockReturnValueOnce(switching.promise);

    const change = usePlanStore.getState().changeStorageDir("/new");
    await vi.advanceTimersByTimeAsync(0);
    rename("Typed during the copy");
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);
    switching.resolve("copied");
    await change;
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);
    expect(wrote).toEqual([]);
    // The old folder can no longer be written to, so the user is told.
    expect(usePlanStore.getState().error).toMatch(/couldn't be kept/);

    // Only while it is changing.
    rename("Typed after");
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);
    expect(wrote).toHaveLength(1);
  });

  it("keeps everything open when the folder is refused or is the same one", async () => {
    const { wrote } = twoFolders();
    await usePlanStore.getState().init();
    const { plan } = usePlanStore.getState();

    expect(await usePlanStore.getState().changeStorageDir("/old")).toBe("unchanged");
    vi.mocked(api.setStorageDir).mockRejectedValueOnce("can't be read");
    await expect(usePlanStore.getState().changeStorageDir("/new")).rejects.toBe(
      "can't be read",
    );

    expect(usePlanStore.getState().plan).toBe(plan);
    expect(api.loadPlan).toHaveBeenCalledTimes(1);
    expect(wrote).toEqual([]);
  });

  it("still projects a pending edit when it stays put", async () => {
    const { wrote } = twoFolders();
    await usePlanStore.getState().init();
    usePlanStore.getState().updatePlan((draft) => {
      draft.name = "Edited before";
      draft.assumptions.inflation = 0.04;
    });

    await usePlanStore.getState().changeStorageDir("/old");
    await vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);

    expect(api.runProjection).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "Edited before" }),
    );
    expect(usePlanStore.getState().projecting).toBe(false);
    expect(new Set(wrote)).toEqual(new Set(["/old: Edited before"]));
  });

  it("has no plan open after a move to a folder without any", async () => {
    const { wrote } = twoFolders();
    await usePlanStore.getState().init();

    await usePlanStore.getState().changeStorageDir("/empty");

    const state = usePlanStore.getState();
    expect(state.plan).toBeNull();
    expect(state.projection).toBeNull();
    expect(state.scenarios).toEqual([]);
    expect(state.initialized).toBe(true);
    expect(wrote).toEqual([]);
  });
});
