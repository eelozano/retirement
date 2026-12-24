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
// takes the employer match off an account that isn't an employer plan, and
// what matters is that the plan shown, projected and saved is the same one.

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

function settled(plan: Plan): api.SettledPlan {
  const next = structuredClone(plan);
  const changed: string[] = [];
  for (const account of next.accounts) {
    if (account.plan_type !== "EmployerPlan" && account.employer_match) {
      account.employer_match = null;
      changed.push(NO_MATCH);
    }
  }
  return { plan: next, changed };
}

const refused = (plan: Plan) =>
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
  vi.mocked(api.settleAccounts).mockImplementation(async (plan) => settled(plan));
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    if (refused(plan)) throw "refused";
    const before = disk.get(plan.id) as Plan;
    disk.set(plan.id, plan);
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
    auto_run_max_paths: 5000,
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
    let answer = () => {};
    vi.mocked(api.settleAccounts).mockImplementationOnce(async (plan) => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return settled(plan);
    });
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
    let answer = () => {};
    vi.mocked(api.settleAccounts).mockImplementationOnce(async (plan) => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return settled(plan);
    });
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
