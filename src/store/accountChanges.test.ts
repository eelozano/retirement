import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../fixtures/demo/screens/demo-base.json";
import { planSummary } from "../test/fixtures";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

vi.mock("../lib/api");

import * as api from "../lib/api";
import { usePlanStore } from "./planStore";

// An edit to an account is settled by the engine before anything uses the plan
// (#202, #227). The rules are the engine's and tested there; here a stand-in
// takes the employer match off an account that isn't an employer plan, and has
// contributions that end at the owner's retirement follow a new owner. What
// matters is that the plan shown, projected and saved is the same one.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const PAST_DEBOUNCE_MS = 400;
const NO_MATCH = '"Alex 401(k)" no longer has employer contributions';

let disk: Map<string, Plan>;

const store = () => usePlanStore.getState();
const settle = (ms = PAST_DEBOUNCE_MS) => vi.advanceTimersByTimeAsync(ms);
const match = (plan: Plan | null | undefined) =>
  plan?.accounts.find((a) => a.id === "alex-401k")?.employer_match;

const toIra = () =>
  store().updatePlan((draft) => {
    const account = draft.accounts.find((a) => a.id === "alex-401k");
    if (account) account.plan_type = "Ira";
  });

const giveTo = (owner: string, id = "jordan-403b") =>
  store().updatePlan((draft) => {
    const account = draft.accounts.find((a) => a.id === id);
    if (account) account.owner = owner;
  });

const endsAt = (plan: Plan | null | undefined, id = "jordan-403b") =>
  plan?.accounts.find((a) => a.id === id)?.contributions[0].end;

const setInflation = (inflation: number) =>
  store().updatePlan((draft) => {
    draft.assumptions.inflation = inflation;
  });

/** The engine's rules, near enough. Like the engine, it goes by what `before`
 * says and changes nothing when no account differs from it. */
function settled(plan: Plan, before: Plan): api.SettledPlan {
  const next = structuredClone(plan);
  const changed: string[] = [];
  for (const account of next.accounts) {
    const was = before.accounts.find((a) => a.id === account.id);
    if (was?.owner === account.owner && was.plan_type === account.plan_type) continue;
    for (const entry of account.contributions) {
      const { end } = entry;
      if (typeof end !== "object" || !("AtRetirement" in end)) continue;
      if (was && was.owner !== account.owner && end.AtRetirement === was.owner) {
        entry.end = { AtRetirement: account.owner };
        changed.push(`"${account.name}" follows ${account.owner}`);
      }
    }
    if (account.plan_type !== "EmployerPlan" && account.employer_match) {
      account.employer_match = null;
      changed.push(NO_MATCH);
    }
  }
  return changed.length > 0 ? { plan: next, changed } : { plan, changed };
}

/** Makes the next settling wait until the function returned is called. */
function holdNextSettling(): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(api.settleAccounts).mockImplementationOnce(async (plan, before) => {
    await held;
    return settled(plan, before);
  });
  return release;
}

const refused = (plan: Plan) =>
  plan.assumptions.inflation < 0 ||
  plan.accounts.some((a) => a.plan_type !== "EmployerPlan" && a.employer_match);

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  const named = (id: string, name: string) => ({
    ...structuredClone(demo.plan),
    id,
    name,
  });
  disk = new Map([
    ["base", named("base", "Base plan")],
    ["other", named("other", "Sell the home")],
  ]);
  vi.mocked(api.listPlans).mockImplementation(async () =>
    [...disk.values()].map((p) => planSummary(p.id, p.name)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => disk.get("base") as Plan);
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => disk.get(id) as Plan);
  vi.mocked(api.settleAccounts).mockImplementation(async (plan, before) =>
    settled(plan, before),
  );
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    if (refused(plan)) throw "refused";
    const before = disk.get(plan.id) as Plan;
    // The save settles against what the file held, whatever the screen did.
    disk.set(plan.id, settled(plan, before).plan);
    const changed = before.accounts.some(
      (a, i) => a.plan_type !== plan.accounts[i]?.plan_type,
    );
    return {
      changed: changed ? [{ what: NO_MATCH, scenarios: ["Sell the home"] }] : [],
      left: [],
    };
  });
  vi.mocked(api.runProjection).mockImplementation(async (plan) => {
    if (refused(plan)) throw "refused";
    return demo.projection;
  });
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.getPresets).mockResolvedValue({} as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  } as api.MonteCarloLimits);
  await store().init();
  await settle();
  vi.mocked(api.runProjection).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an edit to an account", () => {
  it("is settled before the plan is projected and saved, which is then the plan on screen", async () => {
    expect(match(store().plan)).toBeTruthy();
    const before = store().plan;
    toIra();
    await settle();

    expect(vi.mocked(api.settleAccounts).mock.calls[0]?.[1]).toBe(before);
    expect(match(store().plan)).toBeNull();
    expect(disk.get("base")).toBe(store().plan);
    expect(vi.mocked(api.runProjection).mock.calls).toEqual([[store().plan]]);
    expect(store()).toMatchObject({
      saveState: "saved",
      projecting: false,
      projectionError: null,
      error: null,
    });
  });

  it("names every scenario it changed, the open one first, until dismissed", async () => {
    toIra();
    await settle();
    const said = {
      changed: [{ what: NO_MATCH, scenarios: ["Base plan", "Sell the home"] }],
      left: [],
    };
    expect(store().accountEffects).toEqual(said);

    // Still there in the scenario the user goes to look at.
    await store().switchScenario("other");
    expect(store().accountEffects).toEqual(said);
    store().dismissAccountEffects();
    expect(store().accountEffects).toBeNull();
  });

  it("does not wait for a pause in typing", async () => {
    toIra();
    await settle(1);
    expect(match(store().plan)).toBeNull();
    expect(disk.get("base")).toBe(store().plan);
  });

  it("is compared with the plan as last saved, so a refused save is made up for later", async () => {
    vi.mocked(api.savePlan).mockRejectedValueOnce("the disk is full");
    const saved = store().plan;
    toIra();
    await settle();
    expect(store().saveState).toBe("failed");
    // It projects even so.
    expect(store().projectionError).toBeNull();

    store().updatePlan((draft) => {
      draft.assumptions.inflation = 0.03;
    });
    await settle();
    expect(vi.mocked(api.settleAccounts).mock.lastCall?.[1]).toBe(saved);
    expect(store().saveState).toBe("saved");

    // Saved now, so the next edit has nothing to settle.
    vi.mocked(api.settleAccounts).mockClear();
    store().updatePlan((draft) => {
      draft.assumptions.inflation = 0.04;
    });
    await settle();
    expect(api.settleAccounts).not.toHaveBeenCalled();
  });

  it("is settled when the plan is left at once", async () => {
    toIra();
    await store().switchScenario("other");
    expect(store().unsavedPrompt).toBeNull();
    expect(store().plan?.id).toBe("other");
    expect(match(disk.get("base"))).toBeNull();
  });

  it("is saved and projected once when the plan is left while it is being settled", async () => {
    const answer = holdNextSettling();
    toIra();
    await settle(1);
    const switched = store().switchScenario("other");
    await settle();
    answer();
    await switched;
    await settle();
    expect(store().plan?.id).toBe("other");
    expect(match(disk.get("base"))).toBeNull();
    expect(match(disk.get("other"))).toBeTruthy();
    expect(api.savePlan).toHaveBeenCalledTimes(1);
    expect(store()).toMatchObject({ saveState: "saved", projecting: false });
  });

  it("keeps an edit made while it is being settled", async () => {
    const answer = holdNextSettling();
    toIra();
    await settle(1);
    store().updatePlan((draft) => {
      draft.assumptions.inflation = 0.03;
    });
    answer();
    await settle();
    expect(store().plan?.assumptions.inflation).toBe(0.03);
    expect(match(store().plan)).toBeNull();
    expect(disk.get("base")).toBe(store().plan);
    expect(store()).toMatchObject({ saveState: "saved", projecting: false });
  });
});

describe("an account changed again before the first change was saved", () => {
  const JORDAN = { AtRetirement: "jordan" };
  const ALEX = { AtRetirement: "alex" };

  it("follows the owner it has now, after a save that failed", async () => {
    vi.mocked(api.savePlan).mockRejectedValueOnce("the disk is full");
    giveTo("alex");
    await settle();
    expect(store().saveState).toBe("failed");
    expect(endsAt(store().plan)).toEqual(ALEX);

    giveTo("jordan");
    await settle();
    expect(store().saveState).toBe("saved");
    expect(endsAt(store().plan)).toEqual(JORDAN);
    expect(disk.get("base")).toEqual(store().plan);
  });

  it("follows the owner it has now, after a mistake elsewhere held the save back", async () => {
    setInflation(-0.05);
    await settle();
    giveTo("alex");
    await settle();
    expect(store().saveState).toBe("failed");
    giveTo("jordan");
    await settle();
    setInflation(0.03);
    await settle();
    expect(store().saveState).toBe("saved");
    expect(endsAt(store().plan)).toEqual(JORDAN);
    expect(disk.get("base")).toEqual(store().plan);
  });

  it("is on screen as it was saved, even where the save goes by an older owner", async () => {
    vi.mocked(api.savePlan).mockRejectedValueOnce("the disk is full");
    giveTo("jordan", "alex-401k");
    await settle();
    // Valid, and not what the save will make of it: the file still has Alex as
    // the owner, so there "until Alex retires" means until the owner does.
    store().updatePlan((draft) => {
      const account = draft.accounts.find((a) => a.id === "alex-401k");
      if (account) account.contributions[0].end = { AtRetirement: "alex" };
    });
    await settle();
    expect(store().saveState).toBe("saved");
    expect(disk.get("base")).toEqual(store().plan);
  });

  it("is saved once both are settled, whichever is settled first", async () => {
    for (const lastFirst of [false, true]) {
      vi.mocked(api.savePlan).mockClear();
      const first = holdNextSettling();
      toIra();
      await settle(1);
      const second = holdNextSettling();
      giveTo("alex");
      await settle(1);
      for (const answer of lastFirst ? [second, first] : [first, second]) {
        answer();
        await settle(1);
      }
      await settle();
      expect(store()).toMatchObject({
        saveState: "saved",
        projecting: false,
        projectionError: null,
        error: null,
      });
      // Never the plan as it was before it was settled.
      for (const [plan] of vi.mocked(api.savePlan).mock.calls) {
        expect(refused(plan)).toBeFalsy();
      }
      expect(match(store().plan)).toBeNull();
      expect(endsAt(store().plan)).toEqual(ALEX);
      expect(disk.get("base")).toEqual(store().plan);

      await store().switchScenario("other");
      disk.set("base", { ...structuredClone(demo.plan), id: "base", name: "Base plan" });
      await store().switchScenario("base");
      await settle();
    }
  });

  it("says why it could not be saved", async () => {
    vi.mocked(api.savePlan).mockRejectedValue("the disk is full");
    const first = holdNextSettling();
    toIra();
    await settle(1);
    const second = holdNextSettling();
    giveTo("alex");
    await settle(1);
    first();
    await settle(1);
    second();
    await settle();
    expect(store()).toMatchObject({ saveState: "failed", error: "the disk is full" });
  });

  it("is settled too when the plan is being left", async () => {
    for (const leave of [() => store().switchScenario("other"), () => store().quit()]) {
      const answer = holdNextSettling();
      setInflation(0.031);
      toIra();
      const left = leave();
      await settle(1);
      giveTo("alex");
      answer();
      await settle();
      expect(store().unsavedPrompt).toBeNull();
      await left;
      await settle();
      expect(match(disk.get("base"))).toBeNull();
      expect(endsAt(disk.get("base"))).toEqual(ALEX);
      expect(store().saveState).toBe("saved");

      disk.set("base", { ...structuredClone(demo.plan), id: "base", name: "Base plan" });
      if (store().plan?.id === "base") break;
      await store().switchScenario("base");
      await settle();
    }
    expect(api.answerQuit).toHaveBeenLastCalledWith(true);
  });
});

describe("the scenarios that can't be projected until something is removed", () => {
  const HOUSE_SALE = '"House sale" can\'t go into "Joint brokerage" any more';
  const left = (...scenarios: string[]) => [{ what: HOUSE_SALE, scenarios }];
  const projectable = new Set<string>();

  beforeEach(() => {
    projectable.clear();
    projectable.add("base");
    disk.set("third", { ...structuredClone(demo.plan), id: "third", name: "Third" });
    vi.mocked(api.runProjections).mockImplementation(async (plans) =>
      plans.map((p) =>
        projectable.has(p.id) ? { Ok: demo.projection } : { Err: "House sale" },
      ),
    );
    vi.mocked(api.savePlan).mockImplementationOnce(async (plan) => {
      disk.set(plan.id, plan);
      return { changed: [], left: left("Sell the home", "Third") };
    });
  });

  it("are named until each projects again", async () => {
    toIra();
    await settle();
    expect(store().accountEffects?.left).toEqual(left("Sell the home", "Third"));

    // An edit that fixes neither.
    setInflation(0.031);
    await settle();
    expect(store().accountEffects?.left).toEqual(left("Sell the home", "Third"));

    await store().switchScenario("other");
    projectable.add("other");
    setInflation(0.032);
    await settle();
    expect(store().accountEffects?.left).toEqual(left("Third"));

    projectable.add("third");
    setInflation(0.033);
    await settle();
    // The open scenario's own change is still worth reading.
    expect(store().accountEffects?.left).toEqual([]);
    expect(store().accountEffects?.changed).toHaveLength(1);
    store().dismissAccountEffects();
  });

  it("are not named once deleted, and an empty note goes away", async () => {
    setInflation(0.031);
    await settle();
    expect(store().accountEffects).toEqual({
      changed: [],
      left: left("Sell the home", "Third"),
    });
    vi.mocked(api.deletePlan).mockImplementation(async (id) => {
      disk.delete(id);
    });
    await store().deleteScenario("other");
    await settle();
    expect(store().accountEffects?.left).toEqual(left("Third"));
    await store().deleteScenario("third");
    await settle();
    expect(store().accountEffects).toBeNull();
  });

  it("stay named when they can't be read", async () => {
    vi.mocked(api.runProjections).mockRejectedValue("no answer");
    setInflation(0.031);
    await settle();
    projectable.add("other");
    setInflation(0.032);
    await settle();
    expect(store().accountEffects?.left).toEqual(left("Sell the home", "Third"));
    expect(store().error).toBeNull();
  });
});

it("asks nothing of the engine for an edit that changes no account", async () => {
  store().updatePlan((draft) => {
    draft.accounts[0].balance += 1;
    draft.accounts[0].name = "Renamed";
  });
  await settle();
  expect(api.settleAccounts).not.toHaveBeenCalled();
  expect(store().accountEffects).toBeNull();
  expect(store().saveState).toBe("saved");
});
