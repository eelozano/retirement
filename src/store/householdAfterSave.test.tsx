import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../fixtures/demo/screens/demo-base.json";
import { RefreshScreen } from "../components/layout/RefreshScreen";
import { NO_EFFECTS, planSummary } from "../test/fixtures";
import type { Household } from "../types/generated/Household";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

vi.mock("../lib/api");

import * as api from "../lib/api";
import { usePlanStore } from "./planStore";

// The store's copy of the household after a save (#226): a balance edited and
// saved has to reach the screens that read it from there. The backend is a
// stand-in with two households of one scenario each.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const PAST_DEBOUNCE_MS = 400;
const account = demo.plan.accounts[0] as Plan["accounts"][number];
const READ_IN = { year: 2026, month: 1 };
const STARTS_IN = { year: 2026, month: 9 };

let plans: Map<string, Plan>;
let households: Map<string, Household>;

const store = () => usePlanStore.getState();
const settle = () => act(() => vi.advanceTimersByTimeAsync(PAST_DEBOUNCE_MS));

function scenario(id: string): Plan {
  const plan = structuredClone(demo.plan);
  return { ...plan, id, sim_config: { ...plan.sim_config, start: STARTS_IN } };
}

function householdOf(plan: Plan): Household {
  return {
    id: plan.id,
    name: "The household",
    sample: true,
    as_of: plan.sim_config.start,
    people: plan.people.map((p) => ({ id: p.id, name: p.name, birth: p.birth })),
    accounts: plan.accounts.map((a) => ({
      id: a.id,
      owner: a.owner,
      kind: a.kind,
      plan_type: a.plan_type,
      name: a.name,
      allocation: a.allocation,
      observations: [{ as_of: READ_IN, balance: a.balance, cost_basis: a.cost_basis }],
    })),
    social_security: [],
  };
}

/** What a save does to the household: a changed balance is dated `as_of`. */
function written(household: Household, plan: Plan): Household {
  return {
    ...household,
    accounts: household.accounts.map((held) => {
      const balance = plan.accounts.find((a) => a.id === held.id)?.balance ?? 0;
      const last = held
        .observations[0] as Household["accounts"][number]["observations"][0];
      return balance === last.balance
        ? held
        : { ...held, observations: [{ ...last, as_of: STARTS_IN, balance }] };
    }),
  };
}

const setBalance = (balance: number) =>
  act(() => {
    store().updatePlan((draft) => {
      (draft.accounts[0] as Plan["accounts"][number]).balance = balance;
    });
  });

/** The "Last read" cell of the edited account on Update balances. */
function lastRead() {
  const row = screen.getByRole("row", { name: new RegExp(account.name) });
  return within(row).getAllByRole("cell")[1]?.textContent;
}

const storedBalance = () => store().household?.accounts[0]?.observations[0]?.balance;

/** Makes the next household read answer only when told to, with what was on
 * disk when it was asked. */
function holdNextRead() {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(api.getHousehold).mockImplementationOnce(async (id) => {
    const answer = structuredClone(households.get(id) as Household);
    await gate;
    return answer;
  });
  return () => act(async () => release());
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  plans = new Map(["base", "other"].map((id) => [id, scenario(id)]));
  households = new Map([...plans].map(([id, plan]) => [id, householdOf(plan)]));

  vi.mocked(api.listPlans).mockImplementation(async () =>
    [...plans.keys()].map((id) => planSummary(id, id, { household_id: id })),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => plans.get("base") as Plan);
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => plans.get(id) as Plan);
  vi.mocked(api.getHousehold).mockImplementation(async (id) =>
    structuredClone(households.get(id) as Household),
  );
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    plans.set(plan.id, plan);
    households.set(plan.id, written(households.get(plan.id) as Household, plan));
    return NO_EFFECTS;
  });
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.getPresets).mockResolvedValue({} as unknown as Presets);
  // No path count, so no Monte Carlo runs: they have no part in this.
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(null as unknown as number);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue(
    null as unknown as api.MonteCarloLimits,
  );

  await store().init();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the household after a save", () => {
  it("shows an edited balance on Update balances without a switch", async () => {
    render(<RefreshScreen />);
    expect(lastRead()).toContain("Jan 2026");

    await setBalance(175_000);
    await settle();

    expect(lastRead()).toBe("$175,000 · Sep 2026");
  });

  it("ignores an answer that arrives after another scenario was opened", async () => {
    const release = holdNextRead();
    await setBalance(175_000);
    await settle();

    await act(() => store().switchScenario("other"));
    await release();

    expect(store().household?.id).toBe("other");
  });

  it("ignores an answer that a later save has overtaken", async () => {
    const release = holdNextRead();
    await setBalance(175_000);
    await settle();

    await setBalance(180_000);
    await settle();
    await release();

    expect(storedBalance()).toBe(180_000);
  });

  it("keeps the household it has when the read fails", async () => {
    vi.mocked(api.getHousehold).mockRejectedValueOnce("unreadable");
    await setBalance(175_000);
    await settle();

    expect(storedBalance()).toBe(account.balance);
    expect(store().saveState).toBe("saved");
    expect(store().error).toBeNull();
  });
});
