import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../fixtures/demo/screens/demo-base.json";
import { planSummary } from "../test/fixtures";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

vi.mock("../lib/api");

import * as api from "../lib/api";
import { usePlanStore } from "./planStore";

// Edits that can't be saved (#245). Everything that leaves or replaces the
// open plan is run against a small stand-in for the backend: scenarios on a
// "disk", and a save that refuses an impossible inflation rate the way the
// real one refuses an invalid plan.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const REFUSED = "Inflation can't be that high.";
const PAST_DEBOUNCE_MS = 400;

let disk: Map<string, Plan>;
/** Every backend call that writes or replaces something, in order. */
let calls: string[];

const store = () => usePlanStore.getState();
const onDisk = (id: string) => disk.get(id) as Plan;
const settle = () => vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS);

function scenario(id: string, name: string): Plan {
  return { ...structuredClone(demo.plan), id, name };
}

const setInflation = (rate: number) =>
  store().updatePlan((draft) => {
    draft.assumptions.inflation = rate;
  });
const rename = (name: string) =>
  store().updatePlan((draft) => {
    draft.name = name;
  });

const invalid = (plan: Plan) => plan.assumptions.inflation > 1;

/** Makes the next call to a mocked command wait until told to go on. */
function hold(command: (...args: never[]) => Promise<unknown>) {
  const mock = vi.mocked(command);
  const real = mock.getMockImplementation();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mock.mockImplementationOnce(async (...args: never[]) => {
    // Done now, answered later: what a reply still on its way looks like.
    const result = await real?.(...args);
    await gate;
    return result;
  });
  return () => release();
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  disk = new Map([
    ["base", scenario("base", "Base plan")],
    ["other", scenario("other", "Sell the home")],
  ]);
  calls = [];

  vi.mocked(api.listPlans).mockImplementation(async () =>
    [...disk.values()].map((p) => planSummary(p.id, p.name)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => onDisk("base"));
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => {
    calls.push(`load ${id}`);
    return onDisk(id);
  });
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    calls.push(`save ${plan.id}`);
    if (invalid(plan)) throw REFUSED;
    disk.set(plan.id, plan);
  });
  vi.mocked(api.duplicatePlan).mockImplementation(async (id, name) => {
    calls.push(`duplicate ${id}`);
    const copy = { ...onDisk(id), id: "copy", name };
    disk.set("copy", copy);
    return copy;
  });
  vi.mocked(api.deletePlan).mockImplementation(async (id) => {
    calls.push(`delete ${id}`);
    disk.delete(id);
  });
  vi.mocked(api.refreshHousehold).mockImplementation(async (request) => {
    calls.push(`refresh ${request.scenario_id}`);
    const before = onDisk(request.scenario_id);
    const after = {
      ...before,
      sim_config: { ...before.sim_config, start: request.as_of },
    };
    disk.set(after.id, after);
    return after;
  });
  vi.mocked(api.restoreSnapshot).mockImplementation(async (id) => {
    calls.push(`restore ${id}`);
    const restored = scenario(id, "As it was");
    disk.set(id, restored);
    return restored;
  });
  vi.mocked(api.setStorageDir).mockImplementation(async () => {
    calls.push("change folder");
    disk = new Map([["base", scenario("base", "In the new folder")]]);
    return "opened_existing";
  });
  vi.mocked(api.createPlan).mockImplementation(async (name) => {
    calls.push("create");
    const plan = scenario("new", name);
    disk.set("new", plan);
    return plan;
  });
  vi.mocked(api.createSamplePlan).mockImplementation(async () => {
    calls.push("create sample");
    const plan = scenario("new", "Example");
    disk.set("new", plan);
    return plan;
  });
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.getPresets).mockResolvedValue({} as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });

  await store().init();
});

afterEach(() => {
  vi.useRealTimers();
});

const JUNE = { year: 2030, month: 6 };
const refresh = () =>
  store().refreshHousehold({ as_of: JUNE, accounts: [], benefits: [], rates: [] });

/** Everything that leaves or replaces the open plan and asks first. `does` is
 * the backend call that would lose the edit; `opens` names what comes up. */
const leaving: {
  name: string;
  run: () => Promise<unknown>;
  does: string;
  opens: string;
}[] = [
  {
    name: "switching",
    run: () => store().switchScenario("other"),
    does: "load other",
    opens: "Sell the home",
  },
  {
    name: "duplicating",
    run: () => store().duplicateActive("A copy"),
    does: "duplicate base",
    opens: "A copy",
  },
  {
    name: "saving a What-if",
    run: () =>
      store().promoteToScenario("What if", (draft) => {
        draft.assumptions.plan_end_age = 99;
      }),
    does: "duplicate base",
    opens: "What if",
  },
  {
    name: "updating balances",
    run: refresh,
    does: "refresh base",
    opens: "Base plan",
  },
  {
    name: "restoring a snapshot",
    run: () => store().restoreSnapshot("2026-09-01T10-00-00-000Z"),
    does: "restore base",
    opens: "As it was",
  },
  {
    name: "changing the storage folder",
    run: () => store().changeStorageDir("/new"),
    does: "change folder",
    opens: "In the new folder",
  },
  {
    name: "creating a plan",
    run: () => store().createPlan("My plan", []),
    does: "create",
    opens: "My plan",
  },
  {
    name: "loading the example",
    run: () => store().loadSample(),
    does: "create sample",
    opens: "Example",
  },
];

describe.each(leaving)("$name", ({ run, does, opens }) => {
  it("asks nothing and saves nothing when nothing is unsaved", async () => {
    const asked = vi.fn();
    const stop = usePlanStore.subscribe((s) => s.unsavedPrompt && asked());
    await run();
    stop();

    expect(asked).not.toHaveBeenCalled();
    expect(calls[0]).toBe(does);
    expect(calls).not.toContain("save base");
    expect(store().plan?.name).toBe(opens);
  });

  it("saves an edit that can be saved first, without asking", async () => {
    setInflation(0.05);
    await run();

    expect(calls.slice(0, 2)).toEqual(["save base", does]);
    expect(store().unsavedPrompt).toBeNull();
    expect(store().plan?.name).toBe(opens);
  });

  // Before the save has been tried, and after it has already failed: the
  // second used to go without even trying.
  it.each([
    { when: "just typed", wait: false },
    { when: "whose save already failed", wait: true },
  ])("asks about an edit $when, and staying keeps it", async ({ wait }) => {
    setInflation(9);
    if (wait) await settle();
    const done = run();
    await settle();

    expect(store().unsavedPrompt).toMatchObject({
      planName: "Base plan",
      reason: REFUSED,
    });
    expect(calls).not.toContain(does);

    store().unsavedPrompt?.answer("stay");
    await done;
    await settle();

    expect(calls).not.toContain(does);
    expect(store()).toMatchObject({
      unsavedPrompt: null,
      error: REFUSED,
      saveState: "failed",
      projecting: false,
    });
    expect(store().plan?.id).toBe("base");
    expect(store().plan?.assumptions.inflation).toBe(9);

    // And it can then be fixed, and saves as usual.
    setInflation(0.04);
    await settle();
    expect(onDisk("base").assumptions.inflation).toBe(0.04);
    expect(store()).toMatchObject({ error: null, saveState: "saved" });
  });

  it("goes ahead from the last saved copy once the edit is discarded", async () => {
    setInflation(9);
    const done = run();
    await settle();
    store().unsavedPrompt?.answer("discard");
    await done;
    await settle();

    expect(calls).toContain(does);
    expect(store().plan?.name).toBe(opens);
    expect(store().plan?.assumptions.inflation).toBe(demo.plan.assumptions.inflation);
    expect(store()).toMatchObject({ error: null, saveState: "saved" });
  });

  it("keeps the edits on screen if what followed the question fails", async () => {
    setInflation(9);
    const failing = {
      "load other": api.loadPlanNamed,
      "duplicate base": api.duplicatePlan,
      "refresh base": api.refreshHousehold,
      "restore base": api.restoreSnapshot,
      "change folder": api.setStorageDir,
      create: api.createPlan,
      "create sample": api.createSamplePlan,
    }[does];
    vi.mocked(failing as () => Promise<unknown>).mockRejectedValue("the disk is gone");
    const done = Promise.resolve(run()).catch(() => {});
    await settle();
    store().unsavedPrompt?.answer("discard");
    await done;
    await settle();

    expect(store().plan?.assumptions.inflation).toBe(9);
    expect(store().saveState).toBe("failed");
    expect(store().projecting).toBe(false);
  });
});

describe("deleting", () => {
  it("leaves the open scenario's unsaved edits alone when another is deleted", async () => {
    setInflation(9);
    await settle();
    await store().deleteScenario("other");

    expect(store().unsavedPrompt).toBeNull();
    expect(store().plan?.assumptions.inflation).toBe(9);
    expect(store().saveState).toBe("failed");
  });

  it("still saves an edit waiting its turn when another is deleted", async () => {
    setInflation(0.05);
    await store().deleteScenario("other");
    await settle();
    expect(onDisk("base").assumptions.inflation).toBe(0.05);
  });

  it("saves the deleted scenario's own edits first, for what the household shares", async () => {
    setInflation(0.05);
    await store().deleteScenario("base");
    await settle();
    expect(calls).toEqual(["save base", "delete base", "load other"]);
    expect(store().plan?.id).toBe("other");
    expect(store().error).toBeNull();
  });

  it("asks nothing about a scenario's own edits when it is the one deleted", async () => {
    setInflation(9);
    await store().deleteScenario("base");
    await settle();
    expect(store().unsavedPrompt).toBeNull();
    expect(store().plan?.id).toBe("other");
    expect([...disk.keys()]).toEqual(["other"]);
  });
});

describe("an edit made while another action is running", () => {
  it("is saved to the scenario being switched away from", async () => {
    const release = hold(api.loadPlanNamed);
    const done = store().switchScenario("other");
    await vi.advanceTimersByTimeAsync(0);
    setInflation(0.05);
    // However long it takes, the timer doesn't save under the action.
    await settle();
    expect(calls).toEqual(["load other"]);
    release();
    await done;

    expect(onDisk("base").assumptions.inflation).toBe(0.05);
    expect(store().plan?.id).toBe("other");
  });

  it("is saved to the scenario being duplicated, and the copy is read again", async () => {
    const release = hold(api.duplicatePlan);
    const done = store().duplicateActive("A copy");
    await vi.advanceTimersByTimeAsync(0);
    setInflation(0.05);
    release();
    await done;

    expect(calls).toEqual(["duplicate base", "save base", "load copy"]);
    expect(onDisk("base").assumptions.inflation).toBe(0.05);
    expect(store().plan?.id).toBe("copy");
  });

  it("is asked about when it can't be saved, and staying keeps it", async () => {
    const release = hold(api.duplicatePlan);
    const done = store().duplicateActive("A copy");
    await vi.advanceTimersByTimeAsync(0);
    setInflation(9);
    release();
    await settle();
    store().unsavedPrompt?.answer("stay");
    await done;

    expect(store().plan?.id).toBe("base");
    expect(store().plan?.assumptions.inflation).toBe(9);
    // The copy was made, so it is listed.
    expect(store().scenarios.map((s) => s.id)).toContain("copy");
  });

  it.each([
    { name: "a balance update", command: api.refreshHousehold, run: refresh },
    {
      name: "a restore",
      command: api.restoreSnapshot,
      run: () => store().restoreSnapshot("2026-09-01T10-00-00-000Z"),
    },
  ])("is made again on top of $name", async ({ command, run }) => {
    const release = hold(command as () => Promise<unknown>);
    const done = run();
    await vi.advanceTimersByTimeAsync(0);
    setInflation(0.05);
    store().setRealDollars(!demo.plan.sim_config.display_real_dollars);
    await settle();
    // Saving the old plan now would write over what was just written.
    expect(calls).not.toContain("save base");
    release();
    await done;
    const replaced = onDisk("base");
    await settle();

    expect(onDisk("base")).toEqual({
      ...replaced,
      assumptions: { ...replaced.assumptions, inflation: 0.05 },
      sim_config: {
        ...replaced.sim_config,
        display_real_dollars: !demo.plan.sim_config.display_real_dollars,
      },
    });
    expect(store().realDollars).toBe(!demo.plan.sim_config.display_real_dollars);
  });

  it("is reported when a restore took away what it was about", async () => {
    vi.mocked(api.restoreSnapshot).mockImplementation(async () => {
      const restored = { ...scenario("base", "As it was"), accounts: [] };
      disk.set("base", restored);
      return restored;
    });
    const release = hold(api.restoreSnapshot);
    const done = store().restoreSnapshot("2026-09-01T10-00-00-000Z");
    await vi.advanceTimersByTimeAsync(0);
    store().updatePlan((draft) => {
      const [first] = draft.accounts;
      if (!first) throw new Error("no such account");
      first.balance = 1;
    });
    release();
    await done;
    expect(store().error).toMatch(/couldn't be kept/);
  });

  it("is kept when the action fails", async () => {
    let fail = () => {};
    vi.mocked(api.duplicatePlan).mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = () => reject("the disk is full");
      }),
    );
    const done = store().duplicateActive("A copy");
    await vi.advanceTimersByTimeAsync(0);
    setInflation(0.05);
    fail();
    await done;
    await settle();

    expect(onDisk("base").assumptions.inflation).toBe(0.05);
    expect(store()).toMatchObject({
      saveState: "saved",
      projecting: false,
      error: "the disk is full",
    });
  });

  it("runs a second action only once the first has opened its plan", async () => {
    const release = hold(api.loadPlanNamed);
    const first = store().switchScenario("other");
    const second = store().duplicateActive("A copy");
    await settle();
    expect(calls).toEqual(["load other"]);
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(["load other", "duplicate other"]);
    expect(store().plan?.name).toBe("A copy");
  });
});

describe("saveState", () => {
  it("says whether anything is unsaved and whether a save is on its way", async () => {
    expect(store().saveState).toBe("saved");
    const release = hold(api.savePlan);
    setInflation(0.05);
    expect(store().saveState).toBe("waiting");
    await settle();
    expect(store().saveState).toBe("saving");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(store().saveState).toBe("saved");

    setInflation(9);
    await settle();
    expect(store().saveState).toBe("failed");
  });

  it("is not settled by the save of an older edit", async () => {
    const release = hold(api.savePlan);
    setInflation(0.05);
    await settle();
    setInflation(0.06);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(store().saveState).toBe("waiting");
    await settle();
    expect(onDisk("base").assumptions.inflation).toBe(0.06);
    expect(store().saveState).toBe("saved");
  });

  it("waits for a save on its way before leaving, and doesn't repeat it", async () => {
    const release = hold(api.savePlan);
    setInflation(0.05);
    await settle();
    const done = store().switchScenario("other");
    await settle();
    expect(calls).toEqual(["save base"]);
    release();
    await done;
    expect(calls).toEqual(["save base", "load other"]);
  });
});

describe("a failed save", () => {
  it("does not hold back a projection that worked", async () => {
    const fresh = { ...demo.projection };
    vi.mocked(api.runProjection).mockResolvedValue(fresh);
    setInflation(9);
    await settle();
    expect(store().projection).toBe(fresh);
    expect(store()).toMatchObject({ projecting: false, error: REFUSED });
  });

  it("is tried again on leaving, since the cause may have gone", async () => {
    vi.mocked(api.savePlan).mockRejectedValueOnce("the disk is full");
    rename("Renamed");
    await settle();
    expect(store().saveState).toBe("failed");
    await store().switchScenario("other");
    expect(store().unsavedPrompt).toBeNull();
    expect(onDisk("base").name).toBe("Renamed");
    // And the switcher follows the rename.
    expect(store().scenarios.map((s) => s.name)).toContain("Renamed");
  });
});
