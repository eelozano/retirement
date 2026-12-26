import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { NO_EFFECTS, planSummary } from "../../test/fixtures";
import type { Plan } from "../../types/generated/Plan";
import type { Presets } from "../../types/generated/Presets";
import type { Projection } from "../../types/generated/Projection";

// An account that is made a Savings account is put on a 2% rate, and gets its
// earlier allocation back when it stops being one, unless the user has chosen
// something themselves in between (#308). Remembered in the running app only.

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { AccountsSection } from "./AccountsSection";

const demo = demoJson as unknown as { plan: Plan; projection: Projection };
const APP_RATE = { FixedRate: 0.02 };

/** Two scenarios of one household, and a second household whose accounts have
 * the same ids. */
const HOUSEHOLDS: Record<string, string> = {
  "base-plan": "ours",
  "retire-early": "ours",
  "their-plan": "theirs",
};

let disk: Map<string, Plan>;
const store = () => usePlanStore.getState();

const account = (plan: Plan | null | undefined, id = "alex-401k") =>
  plan?.accounts.find((a) => a.id === id);
const allocation = (id = "alex-401k") => account(store().plan, id)?.allocation;

/** A save writes the accounts to the household, so its other scenarios have
 * them too. */
function write(plan: Plan) {
  disk.set(plan.id, structuredClone(plan));
  for (const [id, other] of disk) {
    if (id !== plan.id && HOUSEHOLDS[id] === HOUSEHOLDS[plan.id]) {
      disk.set(id, { ...other, accounts: structuredClone(plan.accounts) });
    }
  }
}

beforeEach(async () => {
  vi.resetAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  disk = new Map(
    Object.keys(HOUSEHOLDS).map((id) => [id, { ...structuredClone(demo.plan), id }]),
  );
  vi.mocked(api.listPlans).mockImplementation(async () =>
    [...disk.keys()].map((id) =>
      planSummary(id, id, { household_id: HOUSEHOLDS[id] ?? "" }),
    ),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () =>
    structuredClone(disk.get("base-plan") as Plan),
  );
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) =>
    structuredClone(disk.get(id) as Plan),
  );
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    write(plan);
    return NO_EFFECTS;
  });
  vi.mocked(api.settleAccounts).mockImplementation(async (plan) => ({
    plan,
    changed: [],
  }));
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.listIgnoredFiles).mockResolvedValue([]);
  vi.mocked(api.getPresets).mockResolvedValue({
    savings_rates: [],
    bonus_percents: [],
    employer_matches: [],
    irs_limits: {},
  } as unknown as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });
  await store().init();
});

const newestAccountId = () => {
  const accounts = store().plan?.accounts ?? [];
  return accounts[accounts.length - 1]?.id;
};
const select = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const setType = (value: string) =>
  userEvent.selectOptions(screen.getByLabelText("Type"), value);
const toSavings = () => setType("savings");
const to401k = () => setType("employer_pretax");
const pickAllocation = (value: string) =>
  userEvent.selectOptions(screen.getByLabelText("Allocation"), value);
const rateBox = () => screen.getByLabelText("Fixed rate (%)");
async function typeRate(text: string) {
  await userEvent.clear(rateBox());
  await userEvent.type(rateBox(), text);
}

/** The demo's Aggressive 401(k), made a Savings account. */
async function aggressiveMadeSavings() {
  const screenShown = render(<AccountsSection />);
  await select("Alex 401(k)");
  expect(allocation()).toBe("Aggressive");
  await toSavings();
  expect(allocation()).toEqual(APP_RATE);
  return screenShown;
}

describe("an account that leaves Savings", () => {
  it("gets its earlier allocation back", async () => {
    await aggressiveMadeSavings();
    await to401k();

    expect(allocation()).toBe("Aggressive");
    await vi.waitFor(() => expect(store().saveState).toBe("saved"));
    expect(account(disk.get("base-plan"))).toEqual(account(demo.plan));
  });

  it("gets back a fixed rate it had of its own", async () => {
    render(<AccountsSection />);
    await select("Alex 401(k)");
    await pickAllocation("FixedRate");
    await typeRate("5");

    await toSavings();
    await to401k();

    expect(allocation()).toEqual({ FixedRate: 0.05 });
  });

  it.each([
    ["another rate", ["3"], 0.03],
    ["the same 2%", ["2"], 0.02],
    ["another rate and then 2% again", ["3", "2"], 0.02],
  ])("keeps the rate when the user has typed %s", async (_, typed, rate) => {
    await aggressiveMadeSavings();
    for (const text of typed) await typeRate(text);

    await to401k();

    expect(allocation()).toEqual({ FixedRate: rate });
  });

  it("still gets it back after a rate is typed and then given up", async () => {
    await aggressiveMadeSavings();
    await typeRate("3");
    await userEvent.clear(rateBox());
    expect(allocation()).toEqual(APP_RATE);

    await to401k();

    expect(allocation()).toBe("Aggressive");
  });

  it("keeps what the user has picked in between", async () => {
    await aggressiveMadeSavings();
    await pickAllocation("Conservative");
    await pickAllocation("FixedRate");

    await to401k();

    expect(allocation()).toEqual(APP_RATE);
  });

  it("gets a new account's allocation if it was new when made Savings", async () => {
    render(<AccountsSection />);
    await userEvent.click(screen.getByRole("button", { name: "Add account" }));
    const id = newestAccountId();
    await toSavings();

    await setType("taxable");

    expect(allocation(id)).toBe("Moderate");
  });

  it("keeps its rate if it was Savings when the plan was opened", async () => {
    render(<AccountsSection />);
    await select("Emergency savings");
    expect(store().plan).toEqual(demo.plan);
    expect(api.savePlan).not.toHaveBeenCalled();

    await to401k();

    expect(allocation("emergency-savings")).toEqual(APP_RATE);
  });
});

describe("what is remembered", () => {
  it("lasts while another account and another screen are looked at", async () => {
    const first = await aggressiveMadeSavings();
    await select("Emergency savings");
    await to401k();
    expect(allocation("emergency-savings")).toEqual(APP_RATE);
    first.unmount();

    render(<AccountsSection />);
    await select("Alex 401(k)");
    await to401k();

    expect(allocation()).toBe("Aggressive");
  });

  it("is the household's, whichever of its scenarios is open", async () => {
    await aggressiveMadeSavings();
    await store().switchScenario("retire-early");
    await select("Alex 401(k)");
    expect(allocation()).toEqual(APP_RATE);

    await to401k();

    expect(allocation()).toBe("Aggressive");
    await store().switchScenario("base-plan");
    expect(allocation()).toBe("Aggressive");
  });

  it("never reaches another household's account with the same id", async () => {
    const theirs = disk.get("their-plan") as Plan;
    const found = account(theirs);
    if (found) Object.assign(found, { kind: "Savings", allocation: APP_RATE });
    await aggressiveMadeSavings();

    await store().switchScenario("their-plan");
    await select("Alex 401(k)");
    await to401k();
    expect(allocation()).toEqual(APP_RATE);

    // And ours is still remembered.
    await store().switchScenario("base-plan");
    await select("Alex 401(k)");
    await to401k();
    expect(allocation()).toBe("Aggressive");
  });

  it("is forgotten when a snapshot is restored", async () => {
    await aggressiveMadeSavings();
    vi.mocked(api.restoreSnapshot).mockImplementation(async () =>
      structuredClone(disk.get("base-plan") as Plan),
    );

    await store().restoreSnapshot("2026-01-01T00-00-00");
    await select("Alex 401(k)");
    await to401k();

    expect(allocation()).toEqual(APP_RATE);
  });

  it("is forgotten when the storage folder changes", async () => {
    await aggressiveMadeSavings();
    // A copy of the folder: the same ids all over.
    vi.mocked(api.setStorageDir).mockResolvedValue("changed" as never);

    await store().changeStorageDir("/somewhere/else");
    await select("Alex 401(k)");
    await to401k();

    expect(allocation()).toEqual(APP_RATE);
  });

  it("does not pass to an account added after one is removed", async () => {
    await aggressiveMadeSavings();
    await userEvent.click(screen.getByRole("button", { name: "Remove account" }));
    await userEvent.click(screen.getByRole("button", { name: "Add account" }));
    const id = newestAccountId();

    await toSavings();
    await setType("taxable");

    expect(allocation(id)).toBe("Moderate");
  });

  it("survives a change made while the balances are being updated", async () => {
    await aggressiveMadeSavings();
    await vi.waitFor(() => expect(store().saveState).toBe("saved"));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(api.refreshHousehold).mockImplementation(async () => {
      await held;
      return structuredClone(disk.get("base-plan") as Plan);
    });
    const refreshed = store().refreshHousehold({} as never);
    await vi.waitFor(() => expect(api.refreshHousehold).toHaveBeenCalled());

    // Made now, and made again on top of the refreshed plan.
    await to401k();
    release();
    await refreshed;

    expect(account(store().plan)?.kind).toBe("TraditionalPreTax");
    expect(allocation()).toBe("Aggressive");
  });
});
