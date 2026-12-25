import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoJson from "../../fixtures/demo/screens/demo-base.json";
import { diagnostics, NO_EFFECTS, planSummary } from "../test/fixtures";
import type { BacktestResult } from "../types/generated/BacktestResult";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

// What-if settings are kept while the user is elsewhere in the app (#306).
// These go through the whole shell, by the rail, since leaving the screen is
// what takes it apart. The mocked backend keeps the plans "on disk" and works
// each answer out from the plan it is given, so a figure left over from other
// settings is visibly another one.

// Whatever a screen asks that a test doesn't answer never resolves.
vi.mock("../lib/api", async (original) => {
  const real = await original<typeof import("../lib/api")>();
  return Object.fromEntries(
    Object.keys(real).map((name) => [name, vi.fn(() => new Promise(() => {}))]),
  );
});

import { Dashboard } from "../components/layout/Dashboard";
import * as api from "../lib/api";
import { currencyCompact } from "../lib/format";
import { usePlanStore } from "./planStore";
import { useWhatIfStore } from "./whatIfStore";

const demo = demoJson as unknown as {
  plan: Plan;
  projection: Projection;
  backtest: BacktestResult;
  presets: Presets;
};

/** The plan files, by the key the frontend knows each scenario by. */
let disk: Record<string, Plan>;

/** A scenario as `household/scenario`, which is what the backend calls it. */
function scenario(key: string, name: string): Plan {
  return { ...structuredClone(demo.plan), id: key, name };
}

/** A number that moves with what the knobs and the tests' edits move: yearly
 * spending, the two retirement years, and the first account's balance. */
function mark(plan: Plan): number {
  const spending = plan.streams
    .filter((s) => s.direction === "Expense")
    .reduce((total, s) => total + s.annual_amount, 0);
  const years = plan.people.reduce((total, p) => total + p.retirement.year - 2040, 0);
  return 20_000_000 - spending * 20 + years * 100_000 + plan.accounts[0].balance;
}

function projectionOf(plan: Plan): Projection {
  const projection = structuredClone(demo.projection);
  const last = projection.snapshots[projection.snapshots.length - 1];
  if (last) last.net_worth = mark(plan);
  return projection;
}

function monteCarloOf(plan: Plan): MonteCarloResult {
  return {
    n_paths: 1000,
    success_rate: mark(plan) / 100_000_000,
    percentiles: [],
    diagnostics: diagnostics(),
  };
}

// The whole shell renders here, which takes seconds when the machine is busy.
vi.setConfig({ testTimeout: 30_000 });

const store = () => usePlanStore.getState();

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Past every debounce, and through whatever resolves behind it. */
const settle = () => advance(1000);

async function go(destination: string) {
  const rail = screen.getByRole("navigation", { name: "Screens" });
  fireEvent.click(within(rail).getByRole("button", { name: destination }));
  await settle();
}

async function open() {
  render(<Dashboard />);
  await act(async () => {
    await store().init();
  });
  await settle();
  await go("What-if");
}

const slider = (label: string) => screen.getByRole("slider", { name: label });

function drag(label: string, value: number) {
  fireEvent.change(slider(label), { target: { value: String(value) } });
}

const save = () => screen.getByRole("button", { name: "Save" });
const nameField = () => screen.getByLabelText("Save as scenario");
const notice = () => screen.queryByText(/changed while this was open/);

async function edit(mutate: (draft: Plan) => void) {
  await act(async () => store().updatePlan(mutate));
  await settle();
}

async function switchTo(key: string) {
  await act(async () => {
    await store().switchScenario(key);
  });
  await settle();
}

/** A results-table row's net worth at plan end and success rate. */
function row(name: string) {
  const table = screen.getByRole("table");
  const cells = within(table).getByRole("row", {
    name: new RegExp(`^${name}`),
  }).children;
  // The first piece of the net worth cell is the figure; its year follows.
  return [cells[1]?.firstChild?.textContent, cells[5]?.textContent];
}

/** What the What-if row has to read for `plan` with spending at `multiplier`. */
function answersFor(plan: Plan, multiplier: number) {
  const draft = structuredClone(plan);
  for (const stream of draft.streams) {
    if (stream.direction === "Expense") stream.annual_amount *= multiplier;
  }
  return [
    currencyCompact(mark(draft)),
    expect.stringContaining(`${Math.round(mark(draft) / 1_000_000)}%`),
  ];
}

/** Holds the next call of `mock` until `land` or `fail`. */
function holdNext<A extends unknown[], R>(
  mock: (...args: A) => Promise<R>,
  answer: (...args: A) => Promise<R>,
) {
  const held = { land: () => {}, fail: (_reason: string) => {} };
  vi.mocked(mock).mockImplementationOnce(
    (...args: A) =>
      new Promise<R>((resolve, reject) => {
        held.land = () => void answer(...args).then(resolve);
        held.fail = reject;
      }),
  );
  return held;
}

/** How many times a command that writes a plan file has been called. */
const writes = () =>
  [
    api.savePlan,
    api.duplicatePlan,
    api.deletePlan,
    api.createPlan,
    api.createSamplePlan,
    api.refreshHousehold,
    api.restoreSnapshot,
    api.restoreUnreadableFile,
    api.settleAccounts,
  ].reduce(
    (total, command) =>
      total + vi.mocked<(...args: never[]) => unknown>(command).mock.calls.length,
    0,
  );

async function duplicate(id: string, name: string, changes?: Plan) {
  const key = `home/copy-${Object.keys(disk).length}`;
  disk[key] = { ...structuredClone(changes ?? (disk[id] as Plan)), id: key, name };
  return structuredClone(disk[key]);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  localStorage.clear();
  disk = {
    "home/base": scenario("home/base", "Base plan"),
    "home/other": scenario("home/other", "Other plan"),
  };
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  useWhatIfStore.setState(useWhatIfStore.getInitialState(), true);

  const read = (id: string) => structuredClone(disk[id] as Plan);
  vi.mocked(api.listPlans).mockImplementation(async () =>
    Object.values(disk).map((p) => planSummary(p.id, p.name)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => read("home/base"));
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => read(id));
  vi.mocked(api.duplicatePlan).mockImplementation(duplicate);
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    disk[plan.id] = structuredClone(plan);
    return NO_EFFECTS;
  });
  vi.mocked(api.deletePlan).mockImplementation(async (id) => {
    delete disk[id];
  });
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.getPresets).mockResolvedValue(demo.presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });
  vi.mocked(api.runProjection).mockImplementation(async (plan) => projectionOf(plan));
  vi.mocked(api.runProjections).mockImplementation(async (plans) =>
    plans.map((plan) => ({ Ok: projectionOf(plan) })),
  );
  vi.mocked(api.runMonteCarlos).mockImplementation(async (plans) =>
    plans.map((plan) => ({ Ok: monteCarloOf(plan) })),
  );
  vi.mocked(api.runBacktest).mockResolvedValue(demo.backtest);
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.listUnreadableFiles).mockResolvedValue([]);
  vi.mocked(api.listIgnoredFiles).mockResolvedValue([]);
});

describe("a visit to another screen", () => {
  it.each([
    "Plan",
    "Cash flow",
    "Growth",
    "History",
    "Scenarios",
    "Inputs",
    "Update balances",
  ])("keeps every setting through %s, and writes nothing", async (destination) => {
    await open();
    drag("Alex retires", -2);
    drag("Jordan retires", 1);
    drag("Spending", 0.8);
    drag("Returns", -100);
    drag("Volatility", 1.5);
    drag("Inflation", 50);
    drag("Everyone lives", 3);
    drag("Social Security pays", 0.77);
    await settle();
    fireEvent.change(nameField(), { target: { value: "Lean years" } });
    fireEvent.click(screen.getByRole("switch", { name: "Monte Carlo" }));
    const onDisk = structuredClone(disk);
    const opened = store().plan;
    const shown = row("What-if");

    await go(destination);
    await go("What-if");

    expect(slider("Alex retires")).toHaveValue("-2");
    expect(slider("Jordan retires")).toHaveValue("1");
    expect(slider("Spending")).toHaveValue("0.8");
    expect(slider("Returns")).toHaveValue("-100");
    expect(slider("Volatility")).toHaveValue("1.5");
    expect(slider("Inflation")).toHaveValue("50");
    expect(slider("Everyone lives")).toHaveValue("3");
    expect(slider("Social Security pays")).toHaveValue("0.77");
    expect(nameField()).toHaveValue("Lean years");
    expect(screen.getByRole("switch", { name: "Monte Carlo" })).toBeChecked();
    expect(row("What-if")).toEqual(shown);
    expect(notice()).toBeNull();
    expect(save()).toBeEnabled();

    expect(writes()).toBe(0);
    expect(disk).toEqual(onDisk);
    expect(store().plan).toBe(opened);
    // Nothing that outlives the app holds them either.
    expect(Object.keys({ ...localStorage })).toEqual([]);
  });

  it("shows the answers for settings changed just before leaving", async () => {
    await open();
    drag("Spending", 0.8);
    await settle();
    drag("Spending", 0.6);
    // Before the slider settles.
    await advance(50);
    await go("Plan");
    await go("What-if");

    expect(slider("Spending")).toHaveValue("0.6");
    expect(row("What-if")).toEqual(answersFor(disk["home/base"] as Plan, 0.6));
    expect(save()).toBeEnabled();
  });

  it("drops a run left in flight, and runs what is on screen", async () => {
    await open();
    const run = holdNext(api.runMonteCarlos, async (plans) =>
      plans.map((plan) => ({ Ok: { ...monteCarloOf(plan), success_rate: 0.01 } })),
    );
    drag("Spending", 0.8);
    await settle();
    await go("Plan");
    await go("What-if");
    await act(async () => run.land());
    await settle();

    expect(row("What-if")).toEqual(answersFor(disk["home/base"] as Plan, 0.8));
  });
});

describe("the plan edited meanwhile", () => {
  async function leaveWithSpendingCut() {
    await open();
    drag("Spending", 0.8);
    await settle();
    await go("Inputs");
  }

  it("says so on return, with the new plan and the same settings", async () => {
    await leaveWithSpendingCut();
    await edit((draft) => {
      draft.accounts[0].balance += 3_000_000;
    });
    await go("What-if");

    expect(notice()).toHaveTextContent(/with the same knobs/);
    expect(slider("Spending")).toHaveValue("0.8");
    expect(row("What-if")).toEqual(answersFor(disk["home/base"] as Plan, 0.8));

    // Until a knob moves, however often the screen is left.
    await go("Plan");
    await go("What-if");
    expect(notice()).toBeInTheDocument();
    drag("Spending", 0.7);
    expect(notice()).toBeNull();
  });

  it.each([
    [
      "a rename",
      () =>
        edit((draft) => {
          draft.name = "Renamed";
        }),
    ],
    [
      "a switch of dollars",
      async () => {
        await act(async () => store().setRealDollars(true));
        await settle();
      },
    ],
    [
      "an edit undone",
      async () => {
        await edit((draft) => {
          draft.accounts[0].balance += 1;
        });
        await edit((draft) => {
          draft.accounts[0].balance -= 1;
        });
      },
    ],
  ])("says nothing after %s", async (_, change) => {
    await leaveWithSpendingCut();
    await change();
    await go("What-if");

    expect(notice()).toBeNull();
    expect(slider("Spending")).toHaveValue("0.8");
  });

  it("says nothing when no knob had moved", async () => {
    await open();
    await go("Inputs");
    await edit((draft) => {
      draft.accounts[0].balance += 3_000_000;
    });
    await go("What-if");

    expect(notice()).toBeNull();
  });

  it("drops the shift of a person who was removed, and says so", async () => {
    await open();
    drag("Jordan retires", 2);
    await settle();
    await go("Inputs");
    await edit((draft) => {
      draft.people = draft.people.filter((p) => p.id !== "jordan");
      draft.accounts = draft.accounts.filter((a) => a.owner !== "jordan");
      draft.streams = draft.streams.filter((s) => s.owner !== "jordan");
      draft.social_security = draft.social_security.filter((s) => s.owner !== "jordan");
    });
    await go("What-if");

    expect(notice()).toHaveTextContent(/no longer fit/);
    expect(screen.queryByRole("slider", { name: "Jordan retires" })).toBeNull();
    expect(useWhatIfStore.getState().overrides.retirementShiftYears).toEqual({});
    expect(save()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reset" })).toBeDisabled();
    expect(screen.getByText("Nothing changed yet")).toBeInTheDocument();
  });

  it("pulls a retirement shift back inside the plan's new limit", async () => {
    await open();
    drag("Alex retires", -8);
    await settle();
    await go("Inputs");
    // A contribution to Alex's own employer plan now ends on a date three
    // years before they retire, so they can't retire before it.
    await edit((draft) => {
      const account = draft.accounts.find((a) => a.id === "alex-401k");
      if (account) account.contributions[0].end = { Date: { year: 2039, month: 4 } };
    });
    vi.mocked(api.runProjection).mockClear();
    await go("What-if");

    expect(slider("Alex retires")).toHaveValue("-3");
    expect(screen.getByText("2039 (−3y)")).toBeInTheDocument();
    expect(notice()).toHaveTextContent(/no longer fit/);
    // The knob at -8 never reached the engine.
    for (const [plan] of vi.mocked(api.runProjection).mock.calls) {
      expect(plan.people[0]?.retirement.year).toBe(2039);
    }
    expect(save()).toBeEnabled();
  });

  it("loses no setting to a plan that can't project on the way", async () => {
    await open();
    drag("Alex retires", -2);
    await settle();
    await go("Inputs");
    const endContribution = (year: number) =>
      edit((draft) => {
        const account = draft.accounts.find((a) => a.id === "alex-401k");
        if (account) account.contributions[0].end = { Date: { year, month: 1 } };
      });
    // Past Alex's retirement, which the engine refuses.
    vi.mocked(api.runProjection).mockImplementation(async (plan) => {
      const end = plan.accounts.find((a) => a.id === "alex-401k")?.contributions[0].end;
      if (typeof end === "object" && "Date" in end && end.Date.year > 2042) {
        throw "Contributions run past retirement.";
      }
      return projectionOf(plan);
    });
    await endContribution(2050);
    await go("What-if");
    expect(screen.queryByRole("slider")).toBeNull();

    await go("Inputs");
    await endContribution(2030);
    await go("What-if");

    expect(slider("Alex retires")).toHaveValue("-2");
  });

  it("shows no rate from before it, where a run waits for a click", async () => {
    vi.mocked(api.getMonteCarloPaths).mockResolvedValue(50_000);
    await open();
    drag("Spending", 0.8);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await settle();
    expect(row("What-if")).toEqual(answersFor(disk["home/base"] as Plan, 0.8));
    await go("Inputs");
    await edit((draft) => {
      draft.accounts[0].balance += 3_000_000;
    });
    await go("What-if");

    expect(row("What-if")[1]).not.toContain("%");
    expect(row("Base plan")[1]).not.toContain("%");
    expect(screen.getByRole("button", { name: "Run" })).toBeEnabled();
  });

  it.each([
    [
      "is edited again",
      (draft: Plan) => {
        draft.accounts[0].balance += 1_000_000;
      },
    ],
    [
      "has the edit undone",
      (draft: Plan) => {
        const account = draft.accounts.find((a) => a.id === "alex-401k");
        const before = demo.plan.accounts.find((a) => a.id === "alex-401k");
        if (account && before) account.contributions[0].end = before.contributions[0].end;
      },
    ],
  ])("still says a knob was moved when the plan %s", async (_, again) => {
    await open();
    drag("Alex retires", -8);
    await settle();
    await go("Inputs");
    await edit((draft) => {
      const account = draft.accounts.find((a) => a.id === "alex-401k");
      if (account) account.contributions[0].end = { Date: { year: 2039, month: 4 } };
    });
    await go("What-if");
    expect(notice()).toHaveTextContent(/no longer fit/);

    await go("Inputs");
    await edit(again);
    await go("What-if");

    // Still pulled back, so "the same knobs" would not be true.
    expect(slider("Alex retires")).toHaveValue("-3");
    expect(notice()).toHaveTextContent(/no longer fit/);
  });

  it("applies the kept inflation shift to the plan's new rates", async () => {
    await open();
    drag("Inflation", 100);
    await settle();
    await go("Inputs");
    await edit((draft) => {
      draft.assumptions.social_security_cola = 0.02;
    });
    vi.mocked(api.runProjection).mockClear();
    await go("What-if");

    expect(slider("Inflation")).toHaveValue("100");
    const drafted = vi.mocked(api.runProjection).mock.lastCall?.[0];
    expect(drafted?.assumptions.social_security_cola).toBeCloseTo(0.03, 10);
    expect(drafted?.assumptions.inflation).toBeCloseTo(
      demo.plan.assumptions.inflation + 0.01,
      10,
    );
    expect(notice()).toHaveTextContent(/with the same knobs/);
  });

  it("keeps the settings through a snapshot restore, and says so", async () => {
    await open();
    drag("Spending", 0.8);
    await settle();
    await go("Scenarios");
    vi.mocked(api.restoreSnapshot).mockImplementation(async (id) => {
      disk[id].accounts[0].balance += 5_000_000;
      return structuredClone(disk[id] as Plan);
    });
    await act(async () => {
      await store().restoreSnapshot("2026-01-01T00-00-00");
    });
    await settle();
    await go("What-if");

    expect(notice()).toBeInTheDocument();
    expect(slider("Spending")).toHaveValue("0.8");
    expect(row("What-if")).toEqual(answersFor(disk["home/base"] as Plan, 0.8));
  });
});

describe("another scenario", () => {
  async function dialled() {
    await open();
    drag("Spending", 0.8);
    await settle();
    fireEvent.change(nameField(), { target: { value: "Lean years" } });
    await go("Plan");
  }

  async function expectUntouched() {
    await go("What-if");
    expect(slider("Spending")).toHaveValue("1");
    expect(screen.getByText("Nothing changed yet")).toBeInTheDocument();
    expect((nameField() as HTMLInputElement).value).toMatch(/ copy$/);
    expect(notice()).toBeNull();
    expect(save()).toBeDisabled();
  }

  it("starts with the sliders at rest, and so does the first on the way back", async () => {
    await dialled();
    await switchTo("home/other");
    await switchTo("home/base");
    await expectUntouched();
  });

  it("keeps nothing for another household's scenario of the same id", async () => {
    disk["cabin/base"] = scenario("cabin/base", "Base plan");
    await dialled();
    await switchTo("cabin/base");
    await expectUntouched();
  });

  it("starts at rest after the scenario is deleted", async () => {
    await dialled();
    await act(async () => {
      await store().deleteScenario("home/base");
    });
    await settle();
    await expectUntouched();
  });

  it("is not opened by deleting a scenario that isn't open", async () => {
    await dialled();
    await act(async () => {
      await store().deleteScenario("home/other");
    });
    await settle();
    await go("What-if");

    expect(slider("Spending")).toHaveValue("0.8");
    expect(nameField()).toHaveValue("Lean years");
  });

  it("starts at rest in another folder, whatever its ids", async () => {
    await dialled();
    vi.mocked(api.setStorageDir).mockResolvedValue("opened_existing");
    await act(async () => {
      await store().changeStorageDir("/elsewhere");
    });
    await settle();
    await expectUntouched();
  });
});

describe("saving", () => {
  async function cut(multiplier: number) {
    await open();
    drag("Spending", multiplier);
    await settle();
  }

  const spending = (plan: Plan | undefined) =>
    plan?.streams.find((s) => s.id === "spending-working")?.annual_amount;

  it("opens the new scenario at rest, and leaves the source at rest too", async () => {
    await cut(0.8);
    await act(async () => fireEvent.click(save()));
    await settle();

    expect(store().plan?.id).toBe("home/copy-2");
    expect(slider("Spending")).toHaveValue("1");
    await switchTo("home/base");
    expect(slider("Spending")).toHaveValue("1");
    expect(spending(disk["home/base"])).toBe(150_000);
  });

  it("applies nothing a second time as the new scenario opens", async () => {
    await cut(0.8);
    await act(async () => fireEvent.click(save()));
    // Sooner than a moved slider settles.
    await advance(100);
    expect(store().plan?.id).toBe("home/copy-2");

    expect(screen.getByText("Nothing changed yet")).toBeInTheDocument();
    expect((nameField() as HTMLInputElement).value).toMatch(/spending −20% copy$/);
    expect(row("What-if")).toEqual(answersFor(store().plan as Plan, 1));
    expect(save()).toBeDisabled();
    fireEvent.click(save());
    await settle();

    expect(api.duplicatePlan).toHaveBeenCalledTimes(1);
    expect(spending(store().plan ?? undefined)).toBe(120_000);
  });

  it("waits for a slider that has just moved, and keeps the move", async () => {
    await cut(0.8);
    drag("Spending", 0.6);
    fireEvent.click(save());

    expect(api.duplicatePlan).not.toHaveBeenCalled();
    await settle();
    await act(async () => fireEvent.click(save()));
    await settle();

    expect(api.duplicatePlan).toHaveBeenCalledTimes(1);
    expect(spending(disk["home/copy-2"])).toBe(90_000);
  });

  it("isn't offered again to someone who leaves and returns during it", async () => {
    await cut(0.8);
    const write = holdNext(api.duplicatePlan, duplicate);
    await act(async () => fireEvent.click(save()));
    await go("Plan");
    await go("What-if");

    expect(slider("Spending")).toHaveValue("0.8");
    expect(row("What-if")).toEqual(answersFor(disk["home/base"] as Plan, 0.8));
    expect(save()).toBeDisabled();

    await act(async () => write.land());
    await settle();

    expect(api.duplicatePlan).toHaveBeenCalledTimes(1);
    expect(store().plan?.id).toBe("home/copy-2");
    expect(slider("Spending")).toHaveValue("1");
  });

  it("resets though the screen is elsewhere when it succeeds", async () => {
    await cut(0.8);
    const write = holdNext(api.duplicatePlan, duplicate);
    await act(async () => fireEvent.click(save()));
    await go("Plan");
    await act(async () => write.land());
    await settle();
    await go("What-if");

    expect(slider("Spending")).toHaveValue("1");
    await switchTo("home/base");
    expect(slider("Spending")).toHaveValue("1");
  });

  it.each(["stays", "leaves"])(
    "keeps the settings when it fails and the user %s",
    async (where) => {
      await cut(0.8);
      fireEvent.change(nameField(), { target: { value: "Lean years" } });
      const write = holdNext(api.duplicatePlan, duplicate);
      await act(async () => fireEvent.click(save()));
      if (where === "leaves") await go("Plan");
      await act(async () => write.fail("the disk is full"));
      await settle();
      if (where === "leaves") await go("What-if");

      expect(screen.getByRole("alert")).toHaveTextContent("the disk is full");
      expect(slider("Spending")).toHaveValue("0.8");
      expect(nameField()).toHaveValue("Lean years");
      expect(row("What-if")).toEqual(answersFor(disk["home/base"] as Plan, 0.8));
      expect(save()).toBeEnabled();
    },
  );
});
