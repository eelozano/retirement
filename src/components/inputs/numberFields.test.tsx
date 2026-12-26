import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { NO_EFFECTS, planSummary } from "../../test/fixtures";
import type { Plan } from "../../types/generated/Plan";
import type { Presets } from "../../types/generated/Presets";

// Every number on the Inputs screen, against the real store. Looking at a field
// changes nothing and saves nothing (#253), and a half-typed or erased one puts
// back what was there rather than becoming a number nobody meant (#254).

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { AccountsSection } from "./AccountsSection";
import { AssumptionsSection } from "./AssumptionsSection";
import { DrawdownSection } from "./DrawdownSection";
import { PeopleSection } from "./PeopleSection";
import { SpendingSection } from "./SpendingSection";

/** The demo household, with every optional number filled in. Each figure that
 * can be is one the box shows rounded, so writing the box back would move it. */
function everyField(): Plan {
  const plan = structuredClone(demoJson.plan) as unknown as Plan;
  const [alex, jordan] = plan.people;
  const account = (id: string) => {
    const found = plan.accounts.find((a) => a.id === id);
    if (!found) throw new Error(`no account ${id}`);
    return found;
  };

  const brokerage = account("joint-brokerage");
  brokerage.balance = 150_000;
  brokerage.cost_basis = 88_000.005;
  const [flat] = brokerage.contributions;
  flat.rule = { FlatAmount: { amount: 10_000, growth: "None" } };
  brokerage.one_time_contributions = [
    {
      id: "sale",
      name: "House sale",
      amount: 350_000,
      growth: "Inflation",
      date: { AtAge: [alex.id, 60] },
    },
  ];
  const workplace = account("alex-401k");
  workplace.contributions[0].rule = {
    PercentOfSalary: {
      percent: 0.103125,
      step_up: { points_per_year: 0.010125, cap: 0.153125 },
    },
  };
  if (workplace.employer_match) {
    workplace.employer_match.nonelective_percent = 0.013125;
    workplace.employer_match.tiers[0].employee_percent = 0.033125;
  }
  // A Roth with nothing entered: the box shows 0, and the file holds nothing.
  account("jordan-roth-ira").cost_basis = null;
  account("emergency-savings").allocation = { FixedRate: 0.03125 };

  const pensioner = jordan ?? alex;
  plan.streams.push({
    id: "pension",
    name: "State pension",
    owner: pensioner.id,
    direction: "Income",
    annual_amount: 10_000,
    start: { Date: { year: 2046, month: 9 } },
    end: "PlanEnd",
    growth: { Fixed: 0.018125 },
    survivor_percentage: 0.503125,
    kind: "Pension",
  });

  const [benefit] = plan.social_security;
  benefit.full_retirement_age = { years: 66, months: 8 };
  benefit.cola_override = 0.026125;

  plan.assumptions.inflation = 0.03125;
  plan.assumptions.social_security_reduction = {
    from: { year: 2033, month: 1 },
    payable_fraction: 0.772525,
  };
  plan.assumptions.state_tax = {
    state: plan.assumptions.state_tax.state,
    standard_deduction: 5_540,
    brackets: [
      { up_to: 10_000, rate: 0.046125 },
      { up_to: null, rate: 0.053125 },
    ],
  };
  plan.assumptions.drawdown = {
    Phased: [
      {
        id: "first",
        name: "First",
        start: { Boundary: "PlanStart" },
        rule: "Stack",
        stack: [{ source: { Account: "joint-brokerage" }, floor: 20_000 }],
      },
      {
        id: "second",
        name: "Second",
        start: { Boundary: { AtAge: [alex.id, 65] } },
        rule: { MagiTarget: { target: 80_000 } },
        stack: [],
      },
    ],
  };
  return plan;
}

function Everything() {
  return (
    <>
      <PeopleSection />
      <AccountsSection />
      <SpendingSection />
      <DrawdownSection />
      <AssumptionsSection />
    </>
  );
}

const store = () => usePlanStore.getState();
const saved = () => vi.mocked(api.savePlan).mock.calls.map(([plan]) => plan);

/** Past every debounce, and through whatever resolves behind it. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.resetAllMocks();
  const plan = everyField();
  vi.mocked(api.listPlans).mockResolvedValue([planSummary(plan.id, plan.name)]);
  vi.mocked(api.loadPlan).mockResolvedValue(plan);
  vi.mocked(api.getPresets).mockResolvedValue(demoJson.presets as unknown as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 5000,
  });
  vi.mocked(api.getHousehold).mockRejectedValue("not asked about here");
  vi.mocked(api.runProjection).mockRejectedValue("not asked about here");
  vi.mocked(api.runMonteCarlos).mockResolvedValue([]);
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue();
  vi.mocked(api.setActivePlan).mockResolvedValue();
  vi.mocked(api.savePlan).mockResolvedValue(NO_EFFECTS);
  vi.mocked(api.settleAccounts).mockImplementation(async (next) => ({
    plan: next,
    changed: [],
  }));
  await act(async () => {
    await store().init();
  });
  await settle();
});

afterEach(() => {
  vi.useRealTimers();
});

const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTimeAsync });

describe("looking at a number", () => {
  // Walks every field of every account, which is slow on a busy machine.
  it("changes nothing and saves nothing, in any field", { timeout: 30_000 }, async () => {
    const clicks = user();
    const before = structuredClone(store().plan);
    render(<Everything />);
    const seen = new Set<string>();

    async function lookAtEach() {
      for (const box of screen.getAllByRole("spinbutton")) {
        // Focus and blur rather than a click and a Tab, which take seconds
        // over a screen this size. `fields.test.tsx` does it the long way.
        act(() => box.focus());
        act(() => box.blur());
        seen.add(box.getAttribute("aria-label") ?? "");
      }
    }

    // The account editor shows one account at a time.
    for (const account of before?.accounts ?? []) {
      await clicks.click(screen.getByRole("button", { name: account.name }));
      // The flat amounts, per month too: the yearly figure divided and rounded.
      for (const unit of screen.queryAllByRole("combobox", { name: "Amount ($) unit" })) {
        await lookAtEach();
        await clicks.selectOptions(unit, "month");
      }
      await lookAtEach();
    }
    await settle();

    expect(store().plan).toEqual(before);
    expect(saved()).toEqual([]);
    // Guards the loop itself: these are the kinds of field it has to have met.
    for (const label of [
      "Born year",
      "Life expectancy (age)",
      "Amount ($)",
      "Of salary (%)",
      "Matches the first (%)",
      "Contributions to date ($)",
      "Cost basis ($)",
      "Fixed rate (%)",
      "Full retirement age (years)",
      "Monthly benefit ($)",
      "Survivor share (%)",
      "Landing age",
      "Keep at least in Joint brokerage",
      "Keep MAGI near (today's $ a year)",
      "Inflation (%)",
      "Bracket 1 upper bound",
      "Cut starts year",
    ]) {
      expect(seen).toContain(label);
    }
  });
});

describe("a half-typed or erased number", () => {
  const born = () => store().plan?.people[0]?.birth.year;
  const brokerage = () => store().plan?.accounts.find((a) => a.id === "joint-brokerage");

  async function retype(label: string, text: string) {
    const clicks = user();
    const box = screen.getAllByLabelText(label)[0];
    await clicks.clear(box);
    if (text !== "") await clicks.type(box, text);
    return { box, clicks };
  }

  it("keeps the year that was there when one is left at 204", async () => {
    render(<PeopleSection />);
    const { box, clicks } = await retype("Born year", "204");
    // While it is still in the box, too: quitting now saves nothing wrong.
    await settle();
    expect(born()).toBe(1979);

    await clicks.tab();
    await settle();
    expect(box).toHaveValue(1979);
    expect(born()).toBe(1979);
    expect(saved()).toEqual([]);
  });

  it("keeps the balance that was there when the box is emptied", async () => {
    render(<AccountsSection />);
    const clicks = user();
    const box = screen.getByLabelText(/^Balance as of/);
    await clicks.click(box);
    // One digit at a time, so each shorter figure reaches the plan on the way.
    await clicks.keyboard("{End}{Backspace>6/}");
    await settle();
    expect(brokerage()?.balance).toBe(150_000);

    await clicks.tab();
    await settle();
    expect(box).toHaveValue(150_000);
    for (const plan of saved()) {
      expect(plan.accounts[0]?.balance).toBe(150_000);
    }
  });

  it("refuses a decimal in the full retirement age", async () => {
    render(<PeopleSection />);
    const { box, clicks } = await retype("Full retirement age (years)", "66.5");
    await settle();
    await clicks.tab();
    await settle();

    expect(box).toHaveValue(66);
    expect(store().plan?.social_security[0]?.full_retirement_age?.years).toBe(66);
    for (const plan of saved()) {
      expect(plan.social_security[0]?.full_retirement_age?.years).toBe(66);
    }
  });

  it("leaves a missing figure missing, not 0", async () => {
    render(<AccountsSection />);
    const clicks = user();
    await clicks.click(screen.getByRole("button", { name: "Jordan Roth IRA" }));
    const { box } = await retype("Contributions to date ($)", "");
    await clicks.tab();
    await settle();

    expect(box).toHaveValue(0);
    const roth = store().plan?.accounts.find((a) => a.id === "jordan-roth-ira");
    expect(roth?.cost_basis).toBeNull();
  });

  it("leaves a pension's COLA following inflation when one is typed and erased", async () => {
    // Only a hand-edited file can say this; the box shows the plan's rate.
    store().updatePlan((draft) => {
      const found = draft.streams.find((s) => s.id === "pension");
      if (found) found.growth = "Inflation";
    });
    render(<PeopleSection />);
    const clicks = user();
    // Not the Social Security box of the same name.
    const card = screen.getByText("State pension", { selector: "legend" }).parentElement;
    const box = within(card as HTMLElement).getByLabelText("COLA (%)");
    await clicks.clear(box);
    await clicks.type(box, "2");
    await clicks.clear(box);

    const pension = store().plan?.streams.find((s) => s.id === "pension");
    expect(pension?.growth).toBe("Inflation");
  });

  it("puts a pension's yearly figure back, not twelve of its rounded month", async () => {
    render(<PeopleSection />);
    const { clicks } = await retype("Monthly benefit ($)", "");
    await clicks.tab();
    await settle();

    const pension = store().plan?.streams.find((s) => s.id === "pension");
    expect(pension?.annual_amount).toBe(10_000);
  });
});
