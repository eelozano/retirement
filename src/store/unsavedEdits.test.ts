import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../fixtures/demo/screens/demo-base.json";
import { NO_EFFECTS, planSummary } from "../test/fixtures";
import type { Household } from "../types/generated/Household";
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
    return NO_EFFECTS;
  });
  vi.mocked(api.duplicatePlan).mockImplementation(async (id, name, changes) => {
    calls.push(`duplicate ${id}`);
    const copy = { ...(changes ?? onDisk(id)), id: "copy", name };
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
  vi.mocked(api.restoreUnreadableFile).mockImplementation(async (file) => {
    calls.push(`restore ${file}`);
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
  // Called only if a run is still going when it is stopped, so only on a
  // slow machine.
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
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
    // What it writes starts from this read, so it must follow the save.
    does: "load base",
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
  {
    name: "deleting the open scenario",
    run: () => store().deleteScenario("base"),
    does: "delete base",
    opens: "Sell the home",
  },
];

/** What rewrites a household file but leaves the open plan alone. */
const beside: {
  name: string;
  command: (...args: never[]) => Promise<unknown>;
  start: () => Promise<void>;
  does: string;
}[] = [
  {
    name: "deleting another scenario",
    command: api.deletePlan,
    start: () => store().deleteScenario("third"),
    does: "delete third",
  },
  {
    name: "restoring another household's file",
    command: api.restoreUnreadableFile,
    start: () => store().restoreUnreadableFile("parents.yaml", "2026-09-01"),
    does: "restore parents.yaml",
  },
];

/** For `beside`: something to delete, and a household whose file isn't the one
 * to restore. */
function setUpBeside() {
  disk.set("third", scenario("third", "A third"));
  usePlanStore.setState({ household: { id: "ours" } as Household });
}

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
      "load base": api.loadPlanNamed,
      "duplicate base": api.duplicatePlan,
      "refresh base": api.refreshHousehold,
      "restore base": api.restoreSnapshot,
      "change folder": api.setStorageDir,
      create: api.createPlan,
      "create sample": api.createSamplePlan,
      "delete base": api.deletePlan,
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

describe("a What-if that can't be written (#248)", () => {
  const promote = () =>
    store().promoteToScenario("What if", (draft) => {
      draft.assumptions.plan_end_age = 99;
    });

  /** The next write of a new scenario is refused when told to be. */
  function refuseWrite() {
    let refuse = () => {};
    vi.mocked(api.duplicatePlan).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          refuse = () => reject("the disk is full");
        }),
    );
    return () => refuse();
  }

  it("saves the waiting edit, and adds nothing", async () => {
    const refuse = refuseWrite();
    setInflation(0.05);
    const done = promote();
    await settle();
    refuse();
    await done;
    await settle();

    expect([...disk.keys()]).toEqual(["base", "other"]);
    expect(onDisk("base").assumptions.inflation).toBe(0.05);
    expect(store().plan?.id).toBe("base");
    expect(store()).toMatchObject({ error: "the disk is full", saveState: "saved" });
  });

  it("doesn't hold up a switch asked for meanwhile", async () => {
    const refuse = refuseWrite();
    const done = promote();
    await settle();
    const switched = store().switchScenario("other");
    refuse();
    await Promise.all([done, switched]);

    expect([...disk.keys()]).toEqual(["base", "other"]);
    expect(store().plan?.id).toBe("other");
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

  it("asks when one refused edit holds back a balance the others share", async () => {
    store().updatePlan((draft) => {
      const [first] = draft.accounts;
      if (first) first.balance = 123_456;
    });
    setInflation(9);
    const done = store().deleteScenario("base");
    await settle();
    expect(store().unsavedPrompt?.action).toBe("delete the scenario");
    store().unsavedPrompt?.answer("stay");
    await done;

    expect([...disk.keys()]).toEqual(["base", "other"]);
    setInflation(0.04);
    await store().deleteScenario("base");
    // Saved before the delete, so the household has the balance.
    expect(calls.slice(-3)).toEqual(["save base", "delete base", "load other"]);
    expect(vi.mocked(api.savePlan).mock.lastCall?.[0].accounts[0]?.balance).toBe(123_456);
  });

  it("leaves a working app with no plan once the last one is deleted", async () => {
    await store().deleteScenario("other");
    setInflation(0.05);
    await store().deleteScenario("base");
    await settle();
    expect(store()).toMatchObject({
      plan: null,
      projection: null,
      projecting: false,
      saveState: "saved",
      error: null,
      initialized: true,
    });

    // Nothing is left holding the queue, and edits save again.
    await store().createPlan("My plan", []);
    setInflation(0.04);
    await settle();
    expect(onDisk("new").assumptions.inflation).toBe(0.04);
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
});

describe("an action asked for while another is running", () => {
  it("waits until the first has opened its plan", async () => {
    const release = hold(api.loadPlanNamed);
    const first = store().switchScenario("other");
    const second = store().createPlan("My plan", []);
    await settle();
    expect(calls).toEqual(["load other"]);
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(["load other", "create"]);
    expect(store().plan?.name).toBe("My plan");
  });

  // Each of these carries something worked out from the scenario that was
  // open: its id, its balances, its knobs.
  it.each(
    leaving.filter(({ name }) =>
      ["duplicating", "saving a What-if", "updating balances"].includes(name),
    ),
  )("is refused when $name and another scenario has opened", async ({ run, does }) => {
    const release = hold(api.loadPlanNamed);
    const first = store().switchScenario("other");
    const second = run();
    await settle();
    release();
    await Promise.all([first, second]);
    await settle();

    // Nothing was done to either scenario.
    expect(calls).toEqual(["load other"]);
    expect(store().plan?.id).toBe("other");
    // The message outlives the other scenario's own projection.
    expect(store().error).toMatch(/Another scenario opened/);
    expect(store().projecting).toBe(false);

    // It is about that one attempt: the same action now goes ahead.
    await run();
    expect(calls[1]).toBe(does.replace("base", "other"));
    expect(store().error).toBeNull();
  });

  // Its list of snapshots was that scenario's too. Settings, which asked, is
  // told rather than the banner behind it (#281).
  it("refuses a restore when another scenario has opened", async () => {
    const restore = () => store().restoreSnapshot("2026-09-01T10-00-00-000Z");
    const release = hold(api.loadPlanNamed);
    const first = store().switchScenario("other");
    const second = expect(restore()).rejects.toMatch(/Another scenario opened/);
    await settle();
    release();
    await Promise.all([first, second]);
    await settle();

    expect(calls).toEqual(["load other"]);
    expect(store().plan?.id).toBe("other");
    expect(store().error).toBeNull();

    await restore();
    expect(calls[1]).toBe("restore other");
  });

  it("goes ahead when the same scenario is still open", async () => {
    const release = hold(api.refreshHousehold);
    const first = refresh();
    const second = store().duplicateActive("A copy");
    await settle();
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(["refresh base", "duplicate base"]);
  });

  // The new folder's plan has the same id here, so the id alone can't tell.
  it.each([
    { name: "saving a What-if", run: () => store().promoteToScenario("W", () => {}) },
    { name: "deleting", run: () => store().deleteScenario("base") },
  ])("is refused when $name and the folder has changed", async ({ run }) => {
    const release = hold(api.setStorageDir);
    const first = store().changeStorageDir("/new");
    const second = run();
    await settle();
    release();
    await Promise.all([first, second]);
    await settle();
    expect(calls).toEqual(["change folder"]);
    expect(store().plan?.name).toBe("In the new folder");
    expect(store().error).toMatch(/Another scenario opened/);
  });

  it("waits for a new folder's plan to open, not just for the old one to go", async () => {
    const releaseChange = hold(api.setStorageDir);
    const change = store().changeStorageDir("/new");
    const create = store().createPlan("My plan", []);
    await settle();
    const releaseLoad = hold(api.loadPlan);
    releaseChange();
    await settle();
    expect(store().plan).toBeNull();
    expect(calls).toEqual(["change folder"]);

    releaseLoad();
    await Promise.all([change, create]);
    expect(calls).toEqual(["change folder", "create"]);
    expect(store().plan?.name).toBe("My plan");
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

// Quitting (#249). The backend waits for `answerQuit(true)`, and stops counting
// down once it gets a false.
describe("quitting", () => {
  /** What the backend has been told, in order. */
  const answers = () => vi.mocked(api.answerQuit).mock.calls.map(([quit]) => quit);
  const PAST_SLOW_MS = 3500;

  /** Makes saves hang until told to go on. */
  function hangSaves() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = vi.mocked(api.savePlan).getMockImplementation();
    vi.mocked(api.savePlan).mockImplementation(async (plan) => {
      await gate;
      await real?.(plan);
      return NO_EFFECTS;
    });
    return () => release();
  }

  beforeEach(() => {
    vi.mocked(api.answerQuit).mockImplementation(async (quit) => {
      calls.push(quit ? "quit" : "stay open");
    });
  });

  it("goes ahead at once when nothing is unsaved", async () => {
    await store().quit();
    expect(calls).toEqual(["quit"]);
  });

  it("goes ahead with no plan open", async () => {
    usePlanStore.setState({ plan: null });
    await store().quit();
    expect(calls).toEqual(["quit"]);
  });

  it("saves an edit still waiting for its timer first", async () => {
    setInflation(0.05);
    await store().quit();
    expect(calls).toEqual(["save base", "quit"]);
    expect(onDisk("base").assumptions.inflation).toBe(0.05);
  });

  it("waits for a save under way, and for an edit made during it", async () => {
    const release = hangSaves();
    setInflation(0.05);
    await settle();
    setInflation(0.06);
    const done = store().quit();
    await settle();
    expect(answers()).toEqual([]);
    release();
    await done;
    expect(calls).toEqual(["save base", "save base", "quit"]);
    expect(onDisk("base").assumptions.inflation).toBe(0.06);
  });

  it("waits for an action under way", async () => {
    const release = hold(api.refreshHousehold);
    const refreshing = refresh();
    await vi.advanceTimersByTimeAsync(0);
    const done = store().quit();
    await settle();
    expect(answers()).toEqual([]);
    release();
    await Promise.all([refreshing, done]);
    expect(calls).toEqual(["refresh base", "quit"]);
  });

  it("stays open to ask about an edit that can't be saved, and quits on discard", async () => {
    setInflation(9);
    const done = store().quit();
    await settle();
    expect(store().unsavedPrompt).toMatchObject({ reason: REFUSED, action: "quit" });
    expect(answers()).toEqual([false]);

    store().unsavedPrompt?.answer("discard");
    await done;
    expect(answers()).toEqual([false, true]);
    await settle();
    expect(onDisk("base").assumptions.inflation).toBe(demo.plan.assumptions.inflation);
  });

  it("carries on when the user stays, and can quit once it is fixed", async () => {
    setInflation(9);
    const done = store().quit();
    await settle();
    store().unsavedPrompt?.answer("stay");
    await done;
    expect(answers()).toEqual([false]);
    expect(store()).toMatchObject({ error: REFUSED, saveState: "failed" });

    setInflation(0.04);
    await store().quit();
    expect(answers()).toEqual([false, true]);
    expect(onDisk("base").assumptions.inflation).toBe(0.04);
  });

  it("keeps the question up when asked to quit again", async () => {
    setInflation(9);
    const done = store().quit();
    await settle();
    const prompt = store().unsavedPrompt;
    await store().quit();
    expect(store().unsavedPrompt).toBe(prompt);
    // Each time the backend asks, it has to hear that the app stays open.
    expect(answers()).toEqual([false, false]);
    prompt?.answer("stay");
    await done;
  });

  it("takes over from a question about something else", async () => {
    setInflation(9);
    const switching = store().switchScenario("other");
    await settle();
    expect(store().unsavedPrompt?.action).toBe("switch scenario");
    const done = store().quit();
    await settle();
    expect(store().unsavedPrompt?.action).toBe("quit");

    store().unsavedPrompt?.answer("discard");
    await Promise.all([switching, done]);
    expect(calls).not.toContain("load other");
    expect(answers()).toEqual([false, true]);
  });

  it("takes over from an action that has yet to ask its own question", async () => {
    setInflation(9);
    const switching = store().switchScenario("other");
    const done = store().quit();
    await settle();
    expect(store().unsavedPrompt?.action).toBe("quit");
    store().unsavedPrompt?.answer("stay");
    await Promise.all([switching, done]);
    expect(store().unsavedPrompt).toBeNull();
    expect(store().plan?.id).toBe("base");
  });

  // A number field saves its value again when the question takes its focus.
  it.each([
    { when: "at once", ms: 0 },
    { when: "after longer than a save may take", ms: 4000 },
  ])(
    "asks only once when a field commits meanwhile and the user answers $when",
    async ({ ms }) => {
      setInflation(9);
      const done = store().quit();
      await settle();
      const prompt = store().unsavedPrompt;
      setInflation(9);
      await vi.advanceTimersByTimeAsync(ms);
      prompt?.answer("discard");
      await settle();
      expect(store().unsavedPrompt).toBeNull();
      expect(answers()).toEqual([false, true]);
      await done;
    },
  );

  describe.each(beside)("during $name", ({ command, start }) => {
    beforeEach(setUpBeside);

    it("waits for it", async () => {
      const release = hold(command);
      const working = start();
      await vi.advanceTimersByTimeAsync(0);
      const done = store().quit();
      await settle();
      expect(answers()).toEqual([]);
      release();
      await Promise.all([working, done]);
      expect(answers()).toEqual([true]);
    });

    it("quits in time when it hangs and nothing is unsaved", async () => {
      const release = hold(command);
      const working = start();
      await vi.advanceTimersByTimeAsync(0);
      const done = store().quit();
      // The backend waits five seconds in all.
      await vi.advanceTimersByTimeAsync(PAST_SLOW_MS);
      expect(answers()).toEqual([true]);
      release();
      await Promise.all([working, done]);
    });

    it("still asks in time when it hangs and holds up the save", async () => {
      const release = hold(command);
      const working = start();
      await vi.advanceTimersByTimeAsync(0);
      const releaseSaves = hangSaves();
      setInflation(0.05);
      const done = store().quit();
      await vi.advanceTimersByTimeAsync(PAST_SLOW_MS);
      expect(answers()).toEqual([false]);
      store().unsavedPrompt?.answer("discard");
      await done;
      expect(answers()).toEqual([false, true]);
      release();
      releaseSaves();
      await working;
      await settle();
    });
  });

  it("takes the message down once a stuck save lands", async () => {
    const release = hangSaves();
    setInflation(0.05);
    const done = store().quit();
    await vi.advanceTimersByTimeAsync(PAST_SLOW_MS);
    store().unsavedPrompt?.answer("stay");
    await done;
    expect(store().error).toMatch(/taking far too long/);
    release();
    await settle();
    expect(store()).toMatchObject({ error: null, saveState: "saved" });
  });

  it("puts no such message up if the save landed before the user stayed", async () => {
    const release = hangSaves();
    setInflation(0.05);
    const done = store().quit();
    await vi.advanceTimersByTimeAsync(PAST_SLOW_MS);
    release();
    await settle();
    store().unsavedPrompt?.answer("stay");
    await done;
    expect(store()).toMatchObject({ error: null, saveState: "saved" });
  });

  it("says why a stuck save was refused before the user stayed", async () => {
    const release = hangSaves();
    setInflation(9);
    const done = store().quit();
    await vi.advanceTimersByTimeAsync(PAST_SLOW_MS);
    release();
    await settle();
    store().unsavedPrompt?.answer("stay");
    await done;
    expect(store()).toMatchObject({ error: REFUSED, saveState: "failed" });
  });

  it("leaves any other message alone when a stuck save lands", async () => {
    const release = hangSaves();
    setInflation(0.05);
    const done = store().quit();
    await vi.advanceTimersByTimeAsync(PAST_SLOW_MS);
    store().unsavedPrompt?.answer("stay");
    await done;
    usePlanStore.setState({ error: "Something else." });
    release();
    await settle();
    expect(store().error).toBe("Something else.");
  });

  // Hung before quitting, when the app is only told so, and by the quit's own
  // save.
  it.each([
    { when: "already under way", wait: true },
    { when: "of its own", wait: false },
  ])("asks about a save $when that hangs, instead of waiting", async ({ wait }) => {
    const release = hangSaves();
    setInflation(0.05);
    if (wait) await vi.advanceTimersByTimeAsync(PAST_SLOW_MS + PAST_DEBOUNCE_MS);
    if (wait) expect(store().error).toMatch(/taking far too long/);
    const done = store().quit();
    await vi.advanceTimersByTimeAsync(PAST_SLOW_MS);
    expect(store().unsavedPrompt?.reason).toMatch(/taking far too long/);
    expect(answers()).toEqual([false]);

    store().unsavedPrompt?.answer("discard");
    await done;
    expect(answers()).toEqual([false, true]);
    release();
    await settle();
  });
});

// These run beside the main thread, so nothing else keeps the two apart.
describe.each(beside)("while $name", ({ command, start, does: first }) => {
  beforeEach(setUpBeside);

  // Deleting the open one and changing folder are in the list too.
  it.each([
    ...leaving,
    ...beside.map(({ name, start, does }) => ({ name, run: start, does })),
    {
      name: "restoring the open plan's own file",
      run: () => store().restoreUnreadableFile("ours.yaml", "2026-09-01"),
      does: "restore ours.yaml",
    },
  ])("$name waits for it", async ({ run, does }) => {
    const release = hold(command);
    const working = start();
    await vi.advanceTimersByTimeAsync(0);
    const done = run();
    await settle();
    expect(calls).toEqual([first]);
    calls = [];
    release();
    await Promise.all([working, done]);
    expect(calls).toContain(does);
  });

  it("carries on once it fails", async () => {
    vi.mocked(command).mockRejectedValueOnce("the disk is gone" as never);
    await Promise.all([start(), refresh()]);
    expect(calls).toEqual(["refresh base"]);
  });
});

describe("restoring a file with no plan open", () => {
  it("opens what it holds before anything else starts", async () => {
    usePlanStore.setState({ plan: null, household: null });
    const release = hold(api.restoreUnreadableFile);
    const restoring = store().restoreUnreadableFile("ours.yaml", "2026-09-01");
    await vi.advanceTimersByTimeAsync(0);
    const opened: (string | undefined)[] = [];
    vi.mocked(api.createPlan).mockImplementationOnce(async (name) => {
      opened.push(store().plan?.name);
      return scenario("new", name);
    });
    const creating = store().createPlan("My plan", []);
    await settle();
    expect(opened).toEqual([]);
    release();
    await Promise.all([restoring, creating]);
    expect(opened).toEqual(["Base plan"]);
    expect(store().plan?.name).toBe("My plan");
  });
});

describe("saves", () => {
  it("reach the disk in the order they were made, however slow one is", async () => {
    const release = hold(api.savePlan);
    setInflation(0.05);
    await settle();
    setInflation(0.06);
    await settle();
    expect(calls).toEqual(["save base"]);
    release();
    await settle();
    expect(calls).toEqual(["save base", "save base"]);
    expect(onDisk("base").assumptions.inflation).toBe(0.06);
    expect(store().saveState).toBe("saved");
  });
});
