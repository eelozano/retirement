import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { planSummary } from "../../test/fixtures";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";

// The sandbox's one invariant is that nothing it does reaches disk, so the
// seam that is mocked here is the whole IPC surface: if a hypothetical could
// be persisted, it would have to come through one of these.
vi.mock("../../lib/api", () => ({
  runProjection: vi.fn(),
  runProjections: vi.fn(),
  runMonteCarlos: vi.fn(),
  cancelMonteCarlo: vi.fn(),
  savePlan: vi.fn(),
  duplicatePlan: vi.fn(),
  deletePlan: vi.fn(),
  listPlans: vi.fn(),
  loadPlan: vi.fn(),
  loadPlanNamed: vi.fn(),
  setActivePlan: vi.fn(),
  restoreSnapshot: vi.fn(),
  getPresets: vi.fn(),
  getMonteCarloPaths: vi.fn(),
  setMonteCarloPaths: vi.fn(),
  getMonteCarloLimits: vi.fn(),
}));

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { useWhatIfStore } from "../../store/whatIfStore";
import { WhatIfScreen } from "./WhatIfScreen";

const plan = {
  id: "base-plan",
  schema_version: 2,
  name: "Base plan",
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
  accounts: [],
  streams: [
    {
      id: "s1",
      name: "Spending",
      owner: null,
      direction: "Expense",
      annual_amount: 80_000,
      start: "PlanStart",
      end: "PlanEnd",
      growth: "Inflation",
      survivor_percentage: null,
      kind: "General",
    },
  ],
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
  },
  sim_config: {
    start: { year: 2026, month: 1 },
    period: "Year",
    display_real_dollars: false,
  },
} as unknown as Plan;

const projection: Projection = { snapshots: [], warnings: [], streams: [], one_time: [] };

/** Past the screen's slider-settle debounce, and through whatever promises
 * the projection and Monte Carlo effects resolve. */
async function settle() {
  await act(async () => {
    vi.advanceTimersByTime(500);
  });
}

/** Drags a slider to `value` — `fireEvent.change` is how a range input is
 * moved without a pointer. */
function drag(label: string | RegExp, value: number) {
  fireEvent.change(screen.getByLabelText(label), { target: { value: String(value) } });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  // Kept between visits, so between tests too (#306).
  useWhatIfStore.setState(useWhatIfStore.getInitialState(), true);
  vi.mocked(api.runProjection).mockResolvedValue(projection);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  usePlanStore.setState({
    plan,
    projection,
    monteCarlo: null,
    monteCarloStale: false,
    monteCarloRun: null,
    monteCarloPaths: 1000,
    monteCarloLimits: { min_paths: 100, max_paths: 100_000, auto_run_max_paths: 10_000 },
    monteCarloSeed: 1,
    scenarios: [planSummary("base-plan", "Base plan")],
    realDollars: false,
    error: null,
  });
});

describe("switching scenario", () => {
  // The two are told apart by the row the draft has in the results table.
  const draftRow = () => screen.queryByRole("row", { name: /^What-if/ });

  it("never shows the last scenario's draft beside the next one (#246)", async () => {
    render(<WhatIfScreen />);
    await settle();
    expect(draftRow()).toBeInTheDocument();

    vi.mocked(api.runProjection).mockReturnValue(new Promise(() => {}));
    act(() =>
      usePlanStore.setState({
        plan: { ...plan, id: "other-plan", name: "Other plan" },
        projection: { ...projection },
      }),
    );
    expect(screen.getByRole("row", { name: /^Other plan/ })).toBeInTheDocument();
    expect(draftRow()).not.toBeInTheDocument();
  });
});

describe("the sandbox never writes", () => {
  it("moves every knob without persisting anything", async () => {
    render(<WhatIfScreen />);

    drag("Alex retires", -3);
    drag("Spending", 0.8);
    drag("Returns", -200);
    drag("Volatility", 1.75);
    drag("Inflation", 100);
    drag("Everyone lives", 7);
    drag("Social Security pays", 0.77);
    await settle();

    expect(api.savePlan).not.toHaveBeenCalled();
    expect(api.duplicatePlan).not.toHaveBeenCalled();
    expect(api.setActivePlan).not.toHaveBeenCalled();
    // The plan the store holds — the one an autosave would write — is the
    // one that was loaded, object identity and all.
    expect(usePlanStore.getState().plan).toBe(plan);

    // Not a vacuous pass: the knobs did reach the engine, on a draft that is
    // not the saved plan.
    const draft = vi.mocked(api.runProjection).mock.lastCall?.[0];
    expect(draft).toBeDefined();
    expect(draft).not.toBe(plan);
    expect(draft?.people[0]?.retirement.year).toBe(2035);
    expect(draft?.people[0]?.life_expectancy_age).toBe(97);
    expect(draft?.streams[0]?.annual_amount).toBeCloseTo(64_000, 6);
    expect(draft?.assumptions.inflation).toBeCloseTo(0.035, 10);
    expect(draft?.assumptions.social_security_cola).toBeCloseTo(0.01, 10);
    expect(draft?.assumptions.strategy_returns.aggressive).toBeCloseTo(0.05, 10);
    expect(draft?.assumptions.strategy_volatility.aggressive).toBeCloseTo(0.28, 10);
    expect(draft?.assumptions.social_security_reduction).toEqual({
      from: { year: 2034, month: 1 },
      payable_fraction: 0.77,
    });
    expect(plan.assumptions.social_security_reduction).toBeNull();
  });

  it("puts the Social Security knob back at rest on the saved figure", async () => {
    render(<WhatIfScreen />);

    drag("Social Security pays", 0.8);
    await settle();
    expect(screen.getByText("80% from 2034")).toBeTruthy();
    drag("Social Security pays", 1);
    await settle();
    expect(screen.getByText("In full")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reset" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("throws the hypothetical away when a knob comes back to rest", async () => {
    render(<WhatIfScreen />);

    drag("Spending", 0.8);
    await settle();
    drag("Spending", 1);
    await settle();

    const draft = vi.mocked(api.runProjection).mock.lastCall?.[0];
    expect(draft?.streams[0]?.annual_amount).toBe(80_000);
    expect(api.savePlan).not.toHaveBeenCalled();
  });
});

describe("save as scenario", () => {
  it("is the one path to disk, and lands on a copy", async () => {
    // The saved plan shows today's dollars, and so should the new one.
    const saved = structuredClone(plan);
    saved.sim_config.display_real_dollars = true;
    vi.mocked(api.loadPlanNamed).mockResolvedValue(structuredClone(saved));
    vi.mocked(api.duplicatePlan).mockImplementation(async (_id, name, changes) => ({
      ...(changes as Plan),
      id: "spend-less",
      name,
    }));
    vi.mocked(api.listPlans).mockResolvedValue([
      planSummary("base-plan", "Base plan"),
      planSummary("spend-less", "Spend less"),
    ]);
    vi.mocked(api.setActivePlan).mockResolvedValue(undefined);

    render(<WhatIfScreen />);
    drag("Spending", 0.8);
    await settle();

    // The name is offered, not demanded: it says what the scenario is.
    const name = screen.getByLabelText("Save as scenario") as HTMLInputElement;
    expect(name.value).toBe("Base plan — spending −20%");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();

    expect(api.duplicatePlan).toHaveBeenCalledTimes(1);
    expect(api.duplicatePlan).toHaveBeenCalledWith(
      "base-plan",
      "Base plan — spending −20%",
      expect.objectContaining({
        streams: [expect.objectContaining({ annual_amount: 64_000 })],
      }),
    );
    expect(api.savePlan).not.toHaveBeenCalled();
    expect(usePlanStore.getState()).toMatchObject({
      realDollars: true,
      plan: {
        id: "spend-less",
        name: "Base plan — spending −20%",
        sim_config: { display_real_dollars: true },
      },
    });
  });

  it("has nothing to save until a knob moves", () => {
    render(<WhatIfScreen />);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});

describe("a save that can't be written (#248)", () => {
  const REFUSAL = "writing base-plan.yaml: the disk is full";

  /** The scenarios on disk, as the commands a save goes through would leave
   * them: a plain copy is written, a hypothetical's numbers are refused. */
  let onDisk: string[];
  beforeEach(() => {
    onDisk = ["Base plan"];
    vi.mocked(api.loadPlanNamed).mockImplementation(async () => structuredClone(plan));
    vi.mocked(api.duplicatePlan).mockImplementation(async (_id, name, changes) => {
      if (changes) throw REFUSAL;
      onDisk.push(name);
      return { ...structuredClone(plan), id: name, name };
    });
    vi.mocked(api.savePlan).mockRejectedValue(REFUSAL);
    vi.mocked(api.listPlans).mockImplementation(async () =>
      onDisk.map((name) => planSummary(name, name)),
    );
  });

  it("leaves no scenario behind, and the screen where it was", async () => {
    render(<WhatIfScreen />);
    drag(/Spending/, 0.9);
    await settle();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    await settle();

    expect(onDisk).toEqual(["Base plan"]);
    expect(usePlanStore.getState().scenarios.map((s) => s.name)).toEqual(["Base plan"]);
    expect(usePlanStore.getState().plan?.id).toBe("base-plan");
    expect(usePlanStore.getState().error).toBe(REFUSAL);
    expect(screen.getByLabelText(/Spending/)).toHaveValue("0.9");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});

describe("a combination the engine rejects (#248)", () => {
  const save = () => screen.getByRole("button", { name: "Save" });
  const refusesDeepCuts = async (draft: Plan) => {
    if (draft.streams[0].annual_amount < 60_000) throw "Spending is too low.";
    return projection;
  };

  it("can't be saved until it is valid again, and says why", async () => {
    vi.mocked(api.runProjection).mockImplementation(refusesDeepCuts);
    render(<WhatIfScreen />);

    drag(/Spending/, 0.7);
    await settle();
    expect(save()).toBeDisabled();
    expect(screen.getByText(/Save is off/)).toBeInTheDocument();

    drag(/Spending/, 0.9);
    await settle();
    expect(save()).toBeEnabled();
    expect(screen.queryByText(/Save is off/)).not.toBeInTheDocument();
  });

  it("can't be saved before the engine has answered for it", async () => {
    render(<WhatIfScreen />);
    drag(/Spending/, 0.9);
    await settle();
    expect(save()).toBeEnabled();

    // The answer on screen is still the one for 90%.
    let answer = () => {};
    vi.mocked(api.runProjection).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(projection);
        }),
    );
    drag(/Spending/, 0.7);
    await settle();
    expect(save()).toBeDisabled();

    await act(async () => answer());
    expect(save()).toBeEnabled();
  });
});

describe("the saved plan moving underneath", () => {
  it("says so when an edit lands while a knob is off its rest position", async () => {
    render(<WhatIfScreen />);
    drag("Spending", 0.9);
    await settle();

    const edited = structuredClone(plan);
    edited.assumptions.inflation = 0.04;
    await act(async () => {
      usePlanStore.setState({ plan: edited });
    });

    expect(screen.getByRole("status")).toHaveTextContent(/changed while this was open/);
    // Rebuilt from the new plan, same knobs.
    const draft = vi.mocked(api.runProjection).mock.lastCall?.[0];
    expect(draft?.assumptions.inflation).toBe(0.04);
    expect(draft?.streams[0]?.annual_amount).toBeCloseTo(72_000, 6);
  });

  it("stays quiet for a rename, which moves no number", async () => {
    render(<WhatIfScreen />);
    drag("Spending", 0.9);
    await settle();

    await act(async () => {
      usePlanStore.setState({ plan: { ...structuredClone(plan), name: "Base plan v2" } });
    });

    expect(screen.queryByRole("status")).toBeNull();
  });

  it("resets the knobs when the scenario itself changes", async () => {
    render(<WhatIfScreen />);
    drag("Spending", 0.9);
    await settle();

    await act(async () => {
      usePlanStore.setState({
        plan: { ...structuredClone(plan), id: "other-plan", name: "Other plan" },
      });
    });
    await settle();

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    const draft = vi.mocked(api.runProjection).mock.lastCall?.[0];
    expect(draft?.streams[0]?.annual_amount).toBe(80_000);
  });
});

describe("the inflation slider", () => {
  it("says that Social Security moves with it (#232)", () => {
    render(<WhatIfScreen />);
    expect(
      screen.getByText(/Social Security's cost-of-living rate moves with it/),
    ).toBeInTheDocument();
  });
});

describe("the run control", () => {
  it("at rest, Run runs the saved plan the columns are showing", async () => {
    vi.mocked(api.runMonteCarlos).mockReturnValue(new Promise(() => {}));
    usePlanStore.setState({ monteCarloStale: true });
    render(<WhatIfScreen />);
    await settle();

    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    expect(api.runMonteCarlos).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.runMonteCarlos).mock.lastCall?.[0]).toEqual([plan]);
  });

  it("runs both sides in one batch, at one seed", async () => {
    render(<WhatIfScreen />);
    drag("Spending", 0.9);
    await settle();

    const [plans, config] = vi.mocked(api.runMonteCarlos).mock.lastCall ?? [];
    expect(plans).toHaveLength(2);
    expect(plans?.[0]?.streams[0]?.annual_amount).toBe(80_000);
    expect(plans?.[1]?.streams[0]?.annual_amount).toBeCloseTo(72_000, 6);
    expect(config).toEqual({ n_paths: 1000, seed: 1 });
  });

  it("holds the run back above the on-demand threshold, and offers it", async () => {
    usePlanStore.setState({ monteCarloPaths: 50_000 });
    render(<WhatIfScreen />);
    drag("Spending", 0.9);
    await settle();

    expect(api.runMonteCarlos).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await settle();

    expect(api.runMonteCarlos).toHaveBeenCalledTimes(1);
  });

  it("turns Run into Cancel on the same button, which keeps the keyboard", async () => {
    vi.mocked(api.runMonteCarlos).mockReturnValue(new Promise(() => {}));
    usePlanStore.setState({ monteCarloPaths: 50_000 });
    render(<WhatIfScreen />);
    drag("Spending", 0.9);
    await settle();
    expect(screen.getByText("50,000 paths a side.")).toBeInTheDocument();

    const run = screen.getByRole("button", { name: "Run" });
    run.focus();
    fireEvent.click(run);
    await settle();

    expect(screen.getByRole("progressbar")).toHaveTextContent("0 of 100,000 paths");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toBe(run);
    expect(cancel).toHaveFocus();

    fireEvent.click(cancel);
    expect(api.cancelMonteCarlo).toHaveBeenCalledTimes(1);
  });
});

describe("a slider a contribution limits (#310)", () => {
  const withContributionEnding = (year: number) =>
    ({
      ...plan,
      accounts: [
        {
          id: "a1",
          owner: "p1",
          name: "Alex 401(k)",
          plan_type: "EmployerPlan",
          contributions: [
            { id: "c1", start: "PlanStart", end: { Date: { year, month: 1 } } },
          ],
        },
      ],
    }) as unknown as Plan;

  it("says why beside the slider, and describes the slider with it", async () => {
    usePlanStore.setState({ plan: withContributionEnding(2038) });
    render(<WhatIfScreen />);
    await settle();

    expect(screen.getByLabelText("Alex retires")).toHaveAccessibleDescription(
      "A contribution to Alex 401(k) ends in Jan 2038, so Alex can't retire before then here. Change it in Inputs.",
    );
  });

  it("says nothing when only the ordinary range does", async () => {
    usePlanStore.setState({ plan: withContributionEnding(2020) });
    render(<WhatIfScreen />);
    await settle();

    expect(screen.getByLabelText("Alex retires")).not.toHaveAccessibleDescription();
    expect(screen.queryByText(/A contribution to/)).not.toBeInTheDocument();
  });
});
