import { describe, expect, it } from "vitest";
import type { Household } from "../types/generated/Household";
import type { Plan } from "../types/generated/Plan";
import type { StreamBoundary } from "../types/generated/StreamBoundary";
import {
  applyOverrides,
  BASELINE,
  fitOverrides,
  isBaseline,
  lifeExpectancyShiftBounds,
  overrideLabels,
  retirementLimitNotes,
  retirementShiftBounds,
  savedSsPayable,
  ssCutYear,
  suggestScenarioName,
  type WhatIfOverrides,
} from "./whatIf";

// Alex retires 2038-12 and holds a 403(b) whose contributions end at their own
// retirement; Sam retires 2042-06 and holds an IRA, which is not an employer
// plan and so never constrains a shift.
const plan = {
  id: "base",
  name: "Base",
  sample: false,
  people: [
    {
      id: "p1",
      name: "Alex",
      birth: { year: 1983, month: 8 },
      retirement: { year: 2038, month: 12 },
      life_expectancy_age: 90,
    },
    {
      id: "p2",
      name: "Sam",
      birth: { year: 1987, month: 6 },
      retirement: { year: 2042, month: 6 },
      life_expectancy_age: 92,
    },
  ],
  accounts: [
    {
      id: "a1",
      owner: "p1",
      name: "403(b)",
      kind: "TraditionalPreTax",
      plan_type: "EmployerPlan",
      balance: 210_000,
      cost_basis: null,
      allocation: "Aggressive",
      contributions: [
        {
          id: "c1",
          rule: { FlatAmount: { amount: 1000 } },
          start: "PlanStart",
          end: { AtRetirement: "p1" },
        },
      ],
    },
    {
      id: "a2",
      owner: "p2",
      name: "IRA",
      kind: "Roth",
      plan_type: "Ira",
      balance: 65_000,
      cost_basis: null,
      allocation: "Moderate",
      contributions: [
        {
          id: "c2",
          rule: { FlatAmount: { amount: 500 } },
          start: "PlanStart",
          end: "PlanEnd",
        },
      ],
    },
  ],
  streams: [
    {
      id: "s1",
      name: "Salary",
      owner: "p1",
      direction: "Income",
      annual_amount: 120_000,
    },
    {
      id: "s2",
      name: "Spending",
      owner: null,
      direction: "Expense",
      annual_amount: 80_000,
    },
    {
      id: "s3",
      name: "Travel",
      owner: null,
      direction: "Expense",
      annual_amount: 10_000,
    },
  ],
  social_security: [
    {
      id: "ss1",
      owner: "p1",
      benefit_at_fra: 42_000,
      full_retirement_age: { years: 67, months: 0 },
      claiming_age: 70,
      cola_override: null,
    },
  ],
  assumptions: {
    inflation: 0.025,
    social_security_cola: 0.025,
    strategy_returns: {
      very_aggressive: 0.07,
      aggressive: 0.07,
      moderate: 0.05,
      conservative: 0.03,
      very_conservative: 0.03,
    },
    strategy_volatility: {
      very_aggressive: 0.16,
      aggressive: 0.16,
      moderate: 0.11,
      conservative: 0.06,
      very_conservative: 0.06,
    },
  },
  sim_config: { start: { year: 2026, month: 1 } },
} as unknown as Plan;

function overrides(patch: Partial<WhatIfOverrides> = {}): WhatIfOverrides {
  return { ...BASELINE, ...patch };
}

/** The household half of a plan: exactly what `engine::model::decompose`
 * puts on the `Household` rather than on the `Scenario` (#109).
 *
 * Typed as the generated `Household` minus the two fields a plan does not
 * carry, so this cannot drift: adding a fact to the Rust struct fails the
 * type check here until it is picked out below, and the invariant test then
 * covers it too. */
function facts(plan: Plan): Omit<Household, "id" | "name"> {
  return {
    sample: plan.sample,
    as_of: plan.sim_config.start,
    people: plan.people.map((p) => ({ id: p.id, name: p.name, birth: p.birth })),
    accounts: plan.accounts.map((a) => ({
      id: a.id,
      owner: a.owner,
      kind: a.kind,
      plan_type: a.plan_type,
      name: a.name,
      allocation: a.allocation,
      observations: [
        { as_of: plan.sim_config.start, balance: a.balance, cost_basis: a.cost_basis },
      ],
    })),
    social_security: plan.social_security.map((b) => ({
      id: b.id,
      owner: b.owner,
      benefit_at_fra: b.benefit_at_fra,
      full_retirement_age: b.full_retirement_age,
    })),
  };
}

/** Every knob, at a setting that moves it. */
const EVERY_KNOB: [string, Partial<WhatIfOverrides>][] = [
  ["retirement", { retirementShiftYears: { p1: -3, p2: 2 } }],
  ["spending", { spendingMultiplier: 0.75 }],
  ["returns", { returnShiftBp: -250 }],
  ["volatility", { volatilityMultiplier: 1.8 }],
  ["inflation", { inflationShiftBp: 300 }],
  ["life expectancy", { lifeExpectancyShiftYears: 5 }],
  ["social security", { ssPayableFraction: 0.77 }],
];

describe("applyOverrides", () => {
  it("leaves the plan it was given untouched", () => {
    const before = structuredClone(plan);
    applyOverrides(plan, overrides({ spendingMultiplier: 0.5, returnShiftBp: -300 }));
    expect(plan).toEqual(before);
  });

  it("is the identity at rest", () => {
    expect(applyOverrides(plan, BASELINE)).toEqual(plan);
  });

  // The sandbox asks "what if we decided differently", never "what if we
  // had different money". Every knob is policy, so none of them may move a
  // household fact — and since the household is shared by every scenario,
  // a knob that did would silently rewrite the others too if promoted.
  it.each(EVERY_KNOB)("leaves every household fact alone: %s", (_name, patch) => {
    const draft = applyOverrides(plan, overrides(patch));
    expect(facts(draft)).toEqual(facts(plan));
  });

  it("leaves every household fact alone with every knob at once", () => {
    const all: Partial<WhatIfOverrides> = {};
    for (const [, patch] of EVERY_KNOB) Object.assign(all, patch);
    expect(facts(applyOverrides(plan, overrides(all)))).toEqual(facts(plan));
  });

  it("shifts one person's retirement without moving the other's", () => {
    const draft = applyOverrides(plan, overrides({ retirementShiftYears: { p1: -3 } }));
    expect(draft.people[0]?.retirement).toEqual({ year: 2035, month: 12 });
    expect(draft.people[1]?.retirement).toEqual({ year: 2042, month: 6 });
  });

  it("scales expense streams and leaves income alone", () => {
    const draft = applyOverrides(plan, overrides({ spendingMultiplier: 0.9 }));
    expect(draft.streams.map((s) => s.annual_amount)).toEqual([120_000, 72_000, 9_000]);
  });

  it("shifts every strategy's return by the same amount", () => {
    const draft = applyOverrides(plan, overrides({ returnShiftBp: -150 }));
    expect(draft.assumptions.strategy_returns.aggressive).toBeCloseTo(0.055, 10);
    expect(draft.assumptions.strategy_returns.moderate).toBeCloseTo(0.035, 10);
    expect(draft.assumptions.strategy_returns.conservative).toBeCloseTo(0.015, 10);
  });

  it("scales volatility without touching returns", () => {
    const draft = applyOverrides(plan, overrides({ volatilityMultiplier: 1.5 }));
    expect(draft.assumptions.strategy_volatility.aggressive).toBeCloseTo(0.24, 10);
    expect(draft.assumptions.strategy_volatility.moderate).toBeCloseTo(0.165, 10);
    expect(draft.assumptions.strategy_volatility.conservative).toBeCloseTo(0.09, 10);
    expect(draft.assumptions.strategy_returns).toEqual(plan.assumptions.strategy_returns);
  });

  it("shifts inflation", () => {
    const draft = applyOverrides(plan, overrides({ inflationShiftBp: 100 }));
    expect(draft.assumptions.inflation).toBeCloseTo(0.035, 10);
  });

  it("moves everyone's life expectancy together", () => {
    const draft = applyOverrides(plan, overrides({ lifeExpectancyShiftYears: 8 }));
    expect(draft.people.map((p) => p.life_expectancy_age)).toEqual([98, 100]);
  });

  it("cuts Social Security from the Trustees' year when the plan assumes no cut", () => {
    const draft = applyOverrides(plan, overrides({ ssPayableFraction: 0.77 }));
    expect(draft.assumptions.social_security_reduction).toEqual({
      from: { year: 2034, month: 1 },
      payable_fraction: 0.77,
    });
  });

  it("keeps the plan's own cut date and moves only its share", () => {
    const cut = structuredClone(plan);
    cut.assumptions.social_security_reduction = {
      from: { year: 2031, month: 7 },
      payable_fraction: 0.81,
    };
    const draft = applyOverrides(cut, overrides({ ssPayableFraction: 0.6 }));
    expect(draft.assumptions.social_security_reduction).toEqual({
      from: { year: 2031, month: 7 },
      payable_fraction: 0.6,
    });
    expect(savedSsPayable(cut)).toBe(0.81);
    expect(ssCutYear(cut)).toBe(2031);
  });

  it("keeps life expectancy a serializable age however far the knob is pushed", () => {
    const draft = applyOverrides(plan, overrides({ lifeExpectancyShiftYears: -200 }));
    expect(draft.people.every((p) => p.life_expectancy_age >= 1)).toBe(true);
  });
});

describe("the inflation knob and Social Security (#232)", () => {
  /** A plan rate of 3%, one benefit with a rate of its own and one without. */
  const twoRates = (): Plan => {
    const edited = structuredClone(plan);
    edited.assumptions.social_security_cola = 0.03;
    const first = edited.social_security[0];
    if (first) {
      edited.social_security = [
        { ...first, cola_override: 0.01 },
        { ...first, id: "ss2", owner: "p2", cola_override: null },
      ];
    }
    return edited;
  };

  it.each([100, -100])("moves both rates with inflation, by %i bp", (bp) => {
    const draft = applyOverrides(twoRates(), overrides({ inflationShiftBp: bp }));
    const shift = bp / 10_000;
    expect(draft.assumptions.inflation).toBeCloseTo(0.025 + shift, 10);
    expect(draft.assumptions.social_security_cola).toBeCloseTo(0.03 + shift, 10);
    expect(draft.social_security[0]?.cola_override).toBeCloseTo(0.01 + shift, 10);
    expect(draft.social_security[1]?.cola_override).toBeNull();
  });

  // Equal rather than close, or a benefit would creep in today's dollars.
  it("keeps a rate that started equal to inflation equal to it", () => {
    for (let bp = -300; bp <= 300; bp += 10) {
      const { assumptions } = applyOverrides(plan, overrides({ inflationShiftBp: bp }));
      expect(assumptions.social_security_cola).toBe(assumptions.inflation);
    }
  });

  it("changes nothing at rest", () => {
    expect(applyOverrides(twoRates(), BASELINE)).toEqual(twoRates());
  });

  it("leaves a stream with a set increase, a pension's, as it is", () => {
    const edited = twoRates();
    const pension = edited.streams[0];
    if (pension) pension.growth = { Fixed: 0.02 };
    const draft = applyOverrides(edited, overrides({ inflationShiftBp: 200 }));
    expect(draft.streams[0]?.growth).toEqual({ Fixed: 0.02 });
  });

  // Inflation itself can go below zero, and the engine judges both the same
  // way: -100% or lower is refused, on screen, with its reason.
  it("follows inflation below zero rather than stopping there", () => {
    const low = structuredClone(plan);
    low.assumptions.social_security_cola = 0.01;
    const draft = applyOverrides(low, overrides({ inflationShiftBp: -300 }));
    expect(draft.assumptions.social_security_cola).toBeCloseTo(-0.02, 10);
  });
});

describe("isBaseline", () => {
  it("is true at rest, and for a shift recorded as zero", () => {
    expect(isBaseline(BASELINE)).toBe(true);
    expect(isBaseline(overrides({ retirementShiftYears: { p1: 0 } }))).toBe(true);
  });

  it("is false once any knob moves", () => {
    expect(isBaseline(overrides({ retirementShiftYears: { p1: 1 } }))).toBe(false);
    expect(isBaseline(overrides({ volatilityMultiplier: 1.01 }))).toBe(false);
    expect(isBaseline(overrides({ ssPayableFraction: 0.9 }))).toBe(false);
  });
});

describe("retirementShiftBounds", () => {
  it("always contains zero", () => {
    for (const id of ["p1", "p2"]) {
      const bounds = retirementShiftBounds(plan, id);
      expect(bounds.min).toBeLessThanOrEqual(0);
      expect(bounds.max).toBeGreaterThanOrEqual(0);
    }
  });

  it("stops short of a retirement date on or before the person's birth", () => {
    const infant = structuredClone(plan);
    infant.people[0]!.birth = { year: 2030, month: 1 };
    // Retirement 2038-12, birth 2030-01: eight years and eleven months of
    // room, so eight whole years back is the last legal step.
    expect(retirementShiftBounds(infant, "p1").min).toBe(-8);
  });

  it("stops where an employer-plan contribution would outlive the retirement", () => {
    const dated = structuredClone(plan);
    dated.accounts[0]!.contributions[0]!.end = { Date: { year: 2036, month: 6 } };
    expect(retirementShiftBounds(dated, "p1").min).toBe(-2);
  });

  it("ignores a contribution to an account that is not an employer plan", () => {
    const ira = structuredClone(plan);
    ira.accounts[0]!.plan_type = "Ira";
    ira.accounts[0]!.contributions[0]!.end = { Date: { year: 2036, month: 6 } };
    expect(retirementShiftBounds(ira, "p1").min).toBe(-10);
  });

  it("caps a shift that would push this retirement past an account owner's", () => {
    // Sam's employer plan stops contributing when *Alex* retires — so Alex
    // cannot be moved past Sam's own retirement in 2042-06.
    const linked = structuredClone(plan);
    linked.accounts[1]!.plan_type = "EmployerPlan";
    linked.accounts[1]!.contributions[0]!.end = { AtRetirement: "p1" };
    expect(retirementShiftBounds(linked, "p1").max).toBe(3);
  });

  it("is inert for a person who is not on the plan", () => {
    expect(retirementShiftBounds(plan, "nobody")).toEqual({ min: 0, max: 0 });
  });
});

describe("retirementLimitNotes (#310)", () => {
  const notes = (p: Plan, id: string) =>
    retirementLimitNotes(p, id, retirementShiftBounds(p, id));

  /** The plan with Alex's 403(b) contribution ending at `end` instead. */
  const alexEnding = (end: StreamBoundary) => {
    const edited = structuredClone(plan);
    edited.accounts[0]!.contributions[0]!.end = end;
    return edited;
  };

  /** Sam's account as an employer plan whose contribution ends when Alex
   * retires, so Alex cannot be moved past Sam. */
  const samTiedToAlex = () => {
    const edited = structuredClone(plan);
    edited.accounts[1]!.name = "Sam 401(k)";
    edited.accounts[1]!.plan_type = "EmployerPlan";
    edited.accounts[1]!.contributions[0]!.end = { AtRetirement: "p1" };
    return edited;
  };

  it("names the person and the account that stop an earlier retirement", () => {
    expect(notes(alexEnding({ Date: { year: 2036, month: 6 } }), "p1")).toEqual([
      "A contribution to 403(b) ends in Jun 2036, so Alex can't retire before then here. Change it in Inputs.",
    ]);
  });

  it("gives the month an end at an age falls in", () => {
    expect(notes(alexEnding({ AtAge: ["p1", 53] }), "p1")[0]).toContain(
      "ends in Aug 2036",
    );
  });

  it("says whose retirement ends it, as saved, when another person's does", () => {
    const edited = alexEnding({ AtRetirement: "p2" });
    edited.people[1]!.retirement = { year: 2036, month: 6 };
    expect(notes(edited, "p1")).toEqual([
      "A contribution to 403(b) ends when Sam retires (Jun 2036 as saved), so Alex can't retire before then here. Change it in Inputs.",
    ]);
  });

  it("names the person and the account that stop a later retirement", () => {
    expect(notes(samTiedToAlex(), "p1")).toEqual([
      "Alex can't retire after Sam here (Jun 2042 as saved), because a contribution to Sam 401(k) runs until Alex retires. Change it in Inputs.",
    ]);
  });

  it("calls an account with no name what Inputs does, at either end", () => {
    const edited = samTiedToAlex();
    edited.accounts[0]!.contributions[0]!.end = { Date: { year: 2036, month: 6 } };
    edited.accounts[0]!.name = "";
    edited.accounts[1]!.name = "  ";
    const found = notes(edited, "p1");
    expect(found[0]).toContain("A contribution to Untitled account ends in Jun 2036");
    expect(found[1]).toContain("a contribution to Untitled account runs until");
  });

  it("says both when contributions stop each end", () => {
    const edited = samTiedToAlex();
    edited.accounts[0]!.contributions[0]!.end = { Date: { year: 2036, month: 6 } };
    expect(notes(edited, "p1")).toHaveLength(2);
  });

  it("names the contribution that stops it soonest", () => {
    const edited = alexEnding({ Date: { year: 2030, month: 1 } });
    edited.accounts.push({
      ...structuredClone(edited.accounts[0]!),
      id: "a3",
      name: "457(b)",
      plan_type: "Plan457b",
    });
    edited.accounts[2]!.contributions[0]!.end = { Date: { year: 2036, month: 6 } };
    const found = notes(edited, "p1");
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("457(b)");
  });

  it("says nothing when only the ordinary range limits the slider", () => {
    expect(notes(plan, "p1")).toEqual([]);
    expect(notes(plan, "p2")).toEqual([]);
    // Ten years or more before retirement: no tighter than the range itself.
    expect(notes(alexEnding({ Date: { year: 2028, month: 12 } }), "p1")).toEqual([]);
    expect(notes(alexEnding({ Date: { year: 2020, month: 1 } }), "p1")).toEqual([]);
  });

  it("says nothing when a birth date is what stops it", () => {
    const infant = structuredClone(plan);
    infant.people[0]!.birth = { year: 2030, month: 1 };
    expect(notes(infant, "p1")).toEqual([]);
  });
});

describe("lifeExpectancyShiftBounds", () => {
  it("keeps at least a year of plan on the shortest life", () => {
    // Alex is 90 in 2073, Sam 92 in 2079; the plan starts in 2026, so the
    // binding constraint is Alex's, at 46 years of room.
    expect(lifeExpectancyShiftBounds(plan)).toEqual({ min: -15, max: 15 });

    const old = structuredClone(plan);
    old.sim_config.start = { year: 2070, month: 1 };
    // Alex dies 2073-08; one year of plan from 2070-01 needs 2071-01, so the
    // knob can give back two whole years and no more.
    expect(lifeExpectancyShiftBounds(old).min).toBe(-2);
  });
});

describe("fitting kept knobs to the plan", () => {
  const cut = (payable: number): Plan => {
    const edited = structuredClone(plan);
    edited.assumptions.social_security_reduction = {
      from: { year: 2034, month: 1 },
      payable_fraction: payable,
    };
    return edited;
  };

  it("hands back the same object when everything still fits", () => {
    const all = overrides(Object.assign({}, ...EVERY_KNOB.map(([, patch]) => patch)));
    const fit = fitOverrides(plan, all);
    expect(fit.overrides).toBe(all);
    expect(fit.moved).toBe(false);
  });

  it("drops the shift of someone who is not on the plan", () => {
    const fit = fitOverrides(
      plan,
      overrides({ retirementShiftYears: { p1: -2, gone: 3 } }),
    );
    expect(fit.overrides.retirementShiftYears).toEqual({ p1: -2 });
    expect(fit.moved).toBe(true);
  });

  it("says nothing moved when the shift it drops was zero", () => {
    const fit = fitOverrides(plan, overrides({ retirementShiftYears: { gone: 0 } }));
    expect(fit.overrides.retirementShiftYears).toEqual({});
    expect(fit.moved).toBe(false);
  });

  it("pulls a shift back to its limit", () => {
    const fit = fitOverrides(
      plan,
      overrides({
        retirementShiftYears: { p2: 40 },
        lifeExpectancyShiftYears: -40,
      }),
    );
    expect(fit.overrides.retirementShiftYears.p2).toBe(
      retirementShiftBounds(plan, "p2").max,
    );
    expect(fit.overrides.lifeExpectancyShiftYears).toBe(
      lifeExpectancyShiftBounds(plan).min,
    );
    expect(fit.moved).toBe(true);
  });

  it("rests the Social Security knob once the plan says the same", () => {
    const fit = fitOverrides(cut(0.77), overrides({ ssPayableFraction: 0.77 }));
    expect(fit.overrides.ssPayableFraction).toBeNull();
    expect(fit.moved).toBe(false);
  });

  it("raises a Social Security figure the knob no longer reaches", () => {
    // Below half is only reachable while the plan itself assumes less.
    const fit = fitOverrides(cut(0.8), overrides({ ssPayableFraction: 0.4 }));
    expect(fit.overrides.ssPayableFraction).toBe(0.5);
    expect(fit.moved).toBe(true);
  });
});

describe("labels", () => {
  it("names only the knobs that moved", () => {
    expect(
      overrideLabels(
        plan,
        overrides({ retirementShiftYears: { p1: -2, p2: 0 }, spendingMultiplier: 0.9 }),
      ),
    ).toEqual(["Alex retires 2 years earlier", "Spending −10%"]);
  });

  it("says when and how far Social Security is cut", () => {
    expect(overrideLabels(plan, overrides({ ssPayableFraction: 0.77 }))).toEqual([
      "Social Security pays 77% from 2034",
    ]);
    expect(suggestScenarioName(plan, overrides({ ssPayableFraction: 0.77 }))).toBe(
      "Base — Social Security 77%",
    );
  });

  it("says nothing when nothing moved", () => {
    expect(overrideLabels(plan, BASELINE)).toEqual([]);
  });

  it("suggests a name that says what the scenario is", () => {
    expect(
      suggestScenarioName(
        plan,
        overrides({ retirementShiftYears: { p1: -2 }, returnShiftBp: 100 }),
      ),
    ).toBe("Base — Alex retires −2y, returns +100 bp");
  });

  it("falls back to a copy name when nothing moved", () => {
    expect(suggestScenarioName(plan, BASELINE)).toBe("Base copy");
  });
});
