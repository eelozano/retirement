import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { usePlanStore } from "../../store/planStore";
import type { Plan } from "../../types/generated/Plan";
import { AssumptionsSection } from "./AssumptionsSection";

const plan = {
  people: [
    {
      id: "p1",
      name: "Alex",
      birth: { year: 1970, month: 1 },
      retirement: { year: 2032, month: 1 },
      life_expectancy_age: 90,
    },
  ],
  accounts: [],
  streams: [],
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
    social_security_cola: 0.025,
    social_security_reduction: null,
    reinvest_into: null,
    drawdown: "Proportional",
    dividend_yield: 0,
  },
  sim_config: { start: { year: 2026, month: 1 }, period: "Year" },
} as unknown as Plan;

beforeEach(() => {
  usePlanStore.setState({
    plan: structuredClone(plan),
    presets: null,
    updatePlan: (recipe) =>
      usePlanStore.setState((s) => {
        const draft = structuredClone(s.plan) as Plan;
        recipe(draft);
        return { plan: draft };
      }),
  } as Partial<ReturnType<typeof usePlanStore.getState>> as never);
});

function cut() {
  return usePlanStore.getState().plan?.assumptions.social_security_reduction;
}

describe("Social Security cut", () => {
  it("assumes none until asked, then starts from the Trustees' figures", async () => {
    render(<AssumptionsSection />);
    expect(cut()).toBeNull();
    expect(screen.queryByLabelText("Share of benefits still paid (%)")).toBeNull();

    await userEvent.click(
      screen.getByRole("checkbox", { name: /Assume a Social Security cut/ }),
    );
    expect(cut()).toEqual({ from: { year: 2034, month: 1 }, payable_fraction: 0.81 });
    expect(screen.getByLabelText("Share of benefits still paid (%)")).toBeTruthy();

    await userEvent.click(
      screen.getByRole("checkbox", { name: /Assume a Social Security cut/ }),
    );
    expect(cut()).toBeNull();
  });
});

describe("Investment strategies", () => {
  const defaults = {
    very_aggressive: 0.0692,
    aggressive: 0.0635,
    moderate: 0.0573,
    conservative: 0.0506,
    very_conservative: 0.0435,
  };
  const defaultVolatility = {
    very_aggressive: 0.1303,
    aggressive: 0.1102,
    moderate: 0.0912,
    conservative: 0.0742,
    very_conservative: 0.0609,
  };
  const withPresets = () =>
    usePlanStore.setState({
      presets: {
        default_assumptions: {
          strategy_returns: defaults,
          strategy_volatility: defaultVolatility,
        },
        strategy_stock_share: {
          very_aggressive: 1,
          aggressive: 0.8,
          moderate: 0.6,
          conservative: 0.4,
          very_conservative: 0.2,
        },
        state_tax_presets: {},
      },
    } as never);
  const assumptions = () => usePlanStore.getState().plan?.assumptions;
  const reset = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Reset to defaults" });

  it("lists five tiers in risk order, each naming its mix in a tooltip", () => {
    withPresets();
    render(<AssumptionsSection />);
    const headings = screen
      .getAllByRole("heading", { level: 4 })
      .map((h) => h.textContent);
    const names = [
      "Very Aggressive",
      "Aggressive",
      "Moderate",
      "Conservative",
      "Very Conservative",
    ];
    const mixes = ["100/0", "80/20", "60/40", "40/60", "20/80"];
    names.forEach((name, i) => {
      expect(headings[i]).toContain(name);
      expect(headings[i]).toContain(`${mixes[i]} stocks/bonds`);
    });
  });

  it("resets every return and volatility to the shipped defaults", async () => {
    withPresets();
    render(<AssumptionsSection />);
    expect(reset().disabled).toBe(false);

    await userEvent.click(reset());
    expect(assumptions()?.strategy_returns).toEqual(defaults);
    expect(assumptions()?.strategy_volatility).toEqual(defaultVolatility);
    expect(reset().disabled).toBe(true);
  });

  it("cannot reset before the presets have loaded", () => {
    render(<AssumptionsSection />);
    expect(reset().disabled).toBe(true);
  });
});

describe("Reinvest leftover cash into (#227)", () => {
  function reinvestInto(id: string, accounts: { id: string; kind: string }[]) {
    usePlanStore.setState((s) => {
      const draft = structuredClone(s.plan) as Plan;
      draft.accounts = accounts.map((a) => ({
        ...a,
        name: `The ${a.id}`,
      })) as unknown as Plan["accounts"];
      draft.assumptions.reinvest_into = id;
      return { plan: draft };
    });
  }
  const select = () =>
    screen.getByLabelText("Reinvest leftover cash into") as HTMLSelectElement;
  const shown = () => select().selectedOptions[0]?.text;

  it("shows an account that can't take the money as such, and can be put back to the default", async () => {
    reinvestInto("roth", [
      { id: "brokerage", kind: "Taxable" },
      { id: "roth", kind: "Roth" },
    ]);
    render(<AssumptionsSection />);
    expect(shown()).toBe("The roth (can't receive this money)");

    await userEvent.selectOptions(select(), "Default");
    expect(usePlanStore.getState().plan?.assumptions.reinvest_into).toBeNull();
    expect(shown()).toBe("First taxable or savings account (The brokerage)");
  });

  it("says when the account is gone", () => {
    reinvestInto("gone", [{ id: "brokerage", kind: "Taxable" }]);
    render(<AssumptionsSection />);
    expect(shown()).toBe("An account that was removed");
  });

  it("names a savings account the plan file chose, which the engine does pay into", () => {
    reinvestInto("savings", [
      { id: "brokerage", kind: "Taxable" },
      { id: "savings", kind: "Savings" },
    ]);
    render(<AssumptionsSection />);
    expect(shown()).toBe("The savings");
  });
});

describe("Reinvest leftover cash into, with savings accounts (#251)", () => {
  function accounts(list: { id: string; kind: string }[]) {
    usePlanStore.setState((s) => {
      const draft = structuredClone(s.plan) as Plan;
      draft.accounts = list.map((a) => ({
        ...a,
        name: `The ${a.id}`,
      })) as unknown as Plan["accounts"];
      return { plan: draft };
    });
  }
  const select = () =>
    screen.getByLabelText("Reinvest leftover cash into") as HTMLSelectElement;
  const offered = () => [...select().options].map((o) => o.text);
  const chosen = () => usePlanStore.getState().plan?.assumptions.reinvest_into;

  // The engine's default is the first of either kind in plan order.
  it("names a savings account listed first as the default", () => {
    accounts([
      { id: "savings", kind: "Savings" },
      { id: "brokerage", kind: "Taxable" },
    ]);
    render(<AssumptionsSection />);
    expect(select().selectedOptions[0]?.text).toBe(
      "First taxable or savings account (The savings)",
    );
  });

  it("offers every taxable and savings account, in plan order, and no other", async () => {
    accounts([
      { id: "savings", kind: "Savings" },
      { id: "roth", kind: "Roth" },
      { id: "brokerage", kind: "Taxable" },
    ]);
    render(<AssumptionsSection />);
    expect(offered()).toEqual([
      "First taxable or savings account (The savings)",
      "The savings",
      "The brokerage",
    ]);

    await userEvent.selectOptions(select(), "brokerage");
    expect(chosen()).toBe("brokerage");
    await userEvent.selectOptions(select(), "savings");
    expect(chosen()).toBe("savings");
  });

  it("says there is none yet when the household has no such account", () => {
    accounts([{ id: "roth", kind: "Roth" }]);
    render(<AssumptionsSection />);
    expect(offered()).toEqual(["First taxable or savings account (none yet)"]);
  });
});

describe("State tax defaults (#218)", () => {
  const colorado = (standard_deduction: number) => ({
    state: "Colorado",
    brackets: [
      { up_to: 25_000, rate: 0.037 },
      { up_to: null, rate: 0.044 },
    ],
    standard_deduction,
  });
  const california = (first: number, standard_deduction: number) => ({
    state: "California",
    brackets: [
      { up_to: first, rate: 0.01 },
      { up_to: null, rate: 0.02 },
    ],
    standard_deduction,
  });
  const ohio = {
    state: "Ohio",
    brackets: [{ up_to: null, rate: 0.035 }],
    standard_deduction: 0,
  };
  const state_tax_presets = {
    California: {
      profile: {
        single: california(11_456, 5_900),
        married_filing_jointly: california(22_912, 11_800),
      },
      checked_tax_year: 2026,
      note: null,
    },
    Colorado: {
      profile: { single: colorado(16_100), married_filing_jointly: colorado(32_200) },
      checked_tax_year: 2027,
      note: "A note about Colorado.",
    },
    Ohio: {
      profile: { single: ohio, married_filing_jointly: ohio },
      checked_tax_year: null,
      note: null,
    },
    // As the engine ships it: no tax at all, to be typed in.
    Other: {
      profile: {
        single: {
          state: "Other",
          brackets: [{ up_to: null, rate: 0 }],
          standard_deduction: 0,
        },
        married_filing_jointly: {
          state: "Other",
          brackets: [{ up_to: null, rate: 0 }],
          standard_deduction: 0,
        },
      },
      checked_tax_year: null,
      note: null,
    },
  };

  beforeEach(() => {
    usePlanStore.setState({
      presets: { ...demoJson.presets, state_tax_presets },
    } as never);
  });

  const stateTax = () => usePlanStore.getState().plan?.assumptions.state_tax;
  const startFrom = (filing_status: string, state_tax: unknown) =>
    usePlanStore.getState().updatePlan((d) => {
      Object.assign(d.assumptions, { filing_status, state_tax });
    });
  const pickState = (state: string) =>
    userEvent.selectOptions(screen.getByLabelText("State"), state);
  const pickStatus = (status: string) =>
    userEvent.selectOptions(screen.getByLabelText("Filing status"), status);

  it("fills in the schedule for the plan's filing status", async () => {
    render(<AssumptionsSection />);
    await pickState("California");
    expect(stateTax()).toEqual(california(11_456, 5_900));

    await pickState("Other");
    await pickStatus("MarriedFilingJointly");
    await pickState("California");
    expect(stateTax()).toEqual(california(22_912, 11_800));
  });

  it("keeps the preset's brackets and deduction when switching to Other / custom (#255)", async () => {
    render(<AssumptionsSection />);
    await pickState("California");
    await pickState("Other");
    expect(stateTax()).toEqual({ ...california(11_456, 5_900), state: "Other" });
    // And the figures stay the plan's to change.
    await pickStatus("MarriedFilingJointly");
    expect(stateTax()).toEqual({ ...california(11_456, 5_900), state: "Other" });
  });

  it("keeps typed figures when switching to Other / custom (#255)", async () => {
    render(<AssumptionsSection />);
    await pickState("California");
    const field = screen.getByLabelText("Standard deduction ($)");
    await userEvent.clear(field);
    await userEvent.type(field, "7000");
    await pickState("Other");
    expect(stateTax()).toEqual({ ...california(11_456, 7_000), state: "Other" });
  });

  it("loads a preset again when switching back from Other / custom (#255)", async () => {
    render(<AssumptionsSection />);
    await pickState("California");
    await pickState("Other");
    await pickState("Colorado");
    expect(stateTax()).toEqual(colorado(16_100));
  });

  it("follows a change of filing status while the figures are untouched", async () => {
    render(<AssumptionsSection />);
    await pickState("California");
    await pickStatus("MarriedFilingJointly");
    expect(stateTax()).toEqual(california(22_912, 11_800));
    await pickStatus("Single");
    expect(stateTax()).toEqual(california(11_456, 5_900));
  });

  it.each([
    ["Bracket 1 rate (%)", "1.5", () => stateTax()?.brackets[0].rate, 0.015],
    ["Bracket 1 upper bound", "12000", () => stateTax()?.brackets[0].up_to, 12_000],
    ["Standard deduction ($)", "7000", () => stateTax()?.standard_deduction, 7_000],
  ])(
    "keeps an edited %s when filing status changes",
    async (label, typed, read, value) => {
      render(<AssumptionsSection />);
      await pickState("California");
      const field = screen.getByLabelText(label);
      await userEvent.clear(field);
      await userEvent.type(field, typed);
      await userEvent.tab();
      expect(read()).toBeCloseTo(value);
      const edited = stateTax();

      await pickStatus("MarriedFilingJointly");
      expect(stateTax()).toEqual(edited);
      expect(screen.getByText(/The figures below are different/)).toBeTruthy();
    },
  );

  it("leaves an earlier release's preset alone until a state is picked", async () => {
    // What Colorado filled in up to v1.6: one rate and no deduction.
    const earlier = {
      state: "Colorado",
      brackets: [{ up_to: null, rate: 0.044 }],
      standard_deduction: 0,
    };
    startFrom("MarriedFilingJointly", earlier);
    render(<AssumptionsSection />);
    expect(stateTax()).toEqual(earlier);
    expect(screen.getByText(/The figures below are different/)).toBeTruthy();

    await pickStatus("Single");
    await pickStatus("MarriedFilingJointly");
    expect(stateTax()).toEqual(earlier);

    await pickState("Ohio");
    await pickState("Colorado");
    expect(stateTax()).toEqual(colorado(32_200));
    expect(screen.queryByText(/The figures below are different/)).toBeNull();
  });

  it("gives the plan its own copy of a preset", async () => {
    render(<AssumptionsSection />);
    await pickState("California");
    expect(stateTax()?.brackets).not.toBe(
      state_tax_presets.California.profile.single.brackets,
    );
  });

  it("says what the figures are, and which states nobody has checked", async () => {
    render(<AssumptionsSection />);
    expect(screen.queryByText(/exempt retirement income/)).toBeNull();

    await pickState("Colorado");
    const checked = screen.getByText(/exempt retirement income/).textContent;
    expect(checked).toContain("approximate figures for tax year 2027");
    expect(checked).toContain("A note about Colorado.");
    expect(checked).not.toContain("checked against");

    await pickState("Ohio");
    const unchecked = screen.getByText(/exempt retirement income/).textContent;
    expect(unchecked).toContain("haven't been checked against the state's own");
  });
});

describe("Taxable dividend yield", () => {
  it("starts at zero and stores what is typed as a rate", async () => {
    render(<AssumptionsSection />);
    const field = screen.getByLabelText("Taxable dividend yield (%)");
    expect(usePlanStore.getState().plan?.assumptions.dividend_yield).toBe(0);

    await userEvent.clear(field);
    await userEvent.type(field, "1.3");
    expect(usePlanStore.getState().plan?.assumptions.dividend_yield).toBeCloseTo(0.013);
  });
});

// The plan stays invalid until a number is typed: validation refuses a blank
// inflation rate, so passing through the field must leave it blank (#228).
describe("a blank inflation rate", () => {
  it("is still blank after clicking in and tabbing out", async () => {
    const user = userEvent.setup();
    usePlanStore.getState().updatePlan((d) => {
      d.assumptions.inflation = null as unknown as number;
    });
    render(<AssumptionsSection />);

    const field = screen.getByLabelText("Inflation (%)");
    expect(field).toHaveValue(null);
    await user.click(field);
    await user.tab();

    expect(usePlanStore.getState().plan?.assumptions.inflation).toBeNull();
    expect(field).toHaveValue(null);
  });
});
