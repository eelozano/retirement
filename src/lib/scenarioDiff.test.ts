import { describe, expect, it } from "vitest";
import { basePlan as base } from "../test/fixtures";
import type { Plan } from "../types/generated/Plan";
import { changeSummary, scenarioChanges } from "./scenarioDiff";

/** A branch of `base`: its own id and name, then whatever `edit` changes. */
function branch(edit: (plan: Plan) => void): Plan {
  const plan = base();
  plan.id = "branch";
  plan.name = "Branch";
  edit(plan);
  return plan;
}

describe("scenarioChanges", () => {
  it("finds nothing between a scenario and an unedited copy of it", () => {
    expect(
      scenarioChanges(
        base(),
        branch(() => {}),
      ),
    ).toEqual([]);
  });

  it("ignores the name, the id and how the charts open", () => {
    const other = branch((p) => {
      p.sim_config.display_real_dollars = false;
    });
    expect(scenarioChanges(base(), other)).toEqual([]);
  });

  it("reports a removed lump sum by name, with what it was", () => {
    const stay = branch((p) => {
      p.accounts[1].one_time_contributions = [];
    });
    expect(scenarioChanges(base(), stay)).toEqual([
      {
        what: "House sale removed",
        now: null,
        was: "$350,000 in today's dollars in Jun 2040, into Joint Brokerage",
      },
    ]);
  });

  it("reports a retirement move once, not again on every window tied to it", () => {
    const early = branch((p) => {
      p.people[0].retirement = { year: 2031, month: 6 };
    });
    expect(scenarioChanges(base(), early)).toEqual([
      { what: "Alex's retirement", now: "Jun 2031", was: "Jun 2033" },
    ]);
  });

  it("matches list entries by id, so removing the first does not shift the rest", () => {
    const noMain = branch((p) => {
      p.accounts[0].contributions.shift();
    });
    const changes = scenarioChanges(base(), noMain);
    expect(changes).toHaveLength(1);
    expect(changes[0].what).toBe("Alex 401(k) contribution removed");
    expect(changes[0].was).toBe(
      "10.0% of salary from plan start until Alex retires (Jun 2033)",
    );
  });

  it("names a changed recurring contribution and says both rules", () => {
    const more = branch((p) => {
      p.accounts[0].contributions[1].rule = {
        FlatAmount: { amount: 10_000, growth: "Inflation" },
      };
    });
    const [change] = scenarioChanges(base(), more);
    expect(change.what).toBe("Alex 401(k) · Catch-up");
    expect(change.now).toMatch(/^\$10,000\/yr, \+inflation from Alex turns 50/);
    expect(change.was).toMatch(/^\$7,500\/yr, \+inflation from Alex turns 50/);
  });

  it("reports added and changed cash flows", () => {
    const other = branch((p) => {
      p.streams[0].annual_amount = 80_000;
      p.streams.push({
        id: "rent",
        name: "Rent",
        owner: null,
        direction: "Expense",
        annual_amount: 30_000,
        start: { Date: { year: 2040, month: 7 } },
        end: "PlanEnd",
        growth: "Inflation",
        survivor_percentage: null,
        kind: "General",
      });
    });
    expect(scenarioChanges(base(), other)).toEqual([
      {
        what: "Household spending",
        now: "$80,000/yr spending from plan start until plan end, +inflation",
        was: "$90,000/yr spending from plan start until plan end, +inflation",
      },
      {
        what: "Rent added",
        now: "$30,000/yr spending from Jul 2040 until plan end, +inflation",
        was: null,
      },
    ]);
  });

  it("says when only an entry's name changed", () => {
    const renamed = branch((p) => {
      p.streams[0].name = "Boston expenses";
    });
    expect(scenarioChanges(base(), renamed)).toEqual([
      {
        what: "Household spending renamed",
        now: "Boston expenses",
        was: "Household spending",
      },
    ]);
  });

  it("covers claiming, returns and the withdrawal order", () => {
    const other = branch((p) => {
      p.social_security[0].claiming_age = 70;
      p.assumptions.strategy_returns.moderate = 0.06;
      p.assumptions.inflation = 0.025;
      p.assumptions.drawdown = {
        Phased: [
          {
            id: "bridge",
            name: "Bridge",
            start: { Boundary: "PlanStart" },
            rule: "Stack",
            stack: [{ source: { Kind: "Taxable" }, floor: 0 }],
          },
        ],
      };
    });
    expect(scenarioChanges(base(), other).map((c) => [c.what, c.now, c.was])).toEqual([
      ["Alex's Social Security claiming age", "age 70", "age 67"],
      ["Moderate return", "6.0%", "6.5%"],
      ["Withdrawal order", "Bridge", "proportional to balances"],
      ["Inflation", "2.5%", "3.0%"],
    ]);
  });

  it("never reports a household fact, even one a stale copy disagrees on", () => {
    // Saving a scenario rewrites the household its siblings compose from, so
    // a balance cannot actually differ; if it ever did, it is not something
    // this scenario chose.
    const stale = branch((p) => {
      p.accounts[0].balance = 1;
      p.people[0].birth = { year: 1980, month: 1 };
      p.sim_config.start = { year: 2025, month: 1 };
    });
    expect(scenarioChanges(base(), stale)).toEqual([]);
  });
});

/** A change as its three strings, for short expectations. */
const lines = (reference: Plan, scenario: Plan) =>
  scenarioChanges(reference, scenario).map((c) => [c.what, c.now, c.was]);

describe("lines that would read the same on both sides", () => {
  it("shows a return to as many decimals as it has", () => {
    const was = branch((p) => {
      p.assumptions.strategy_returns.moderate = 0.0692;
    });
    const now = branch((p) => {
      p.assumptions.strategy_returns.moderate = 0.0694;
    });
    expect(lines(was, now)).toEqual([["Moderate return", "6.94%", "6.92%"]]);
  });

  it("says a stream's growth changed, not that it was renamed", () => {
    const grows = (rate: number) =>
      branch((p) => {
        p.streams[0].growth = { Fixed: rate };
      });
    expect(lines(grows(0.0321), grows(0.0324))).toEqual([
      [
        "Household spending",
        "$90,000/yr spending from plan start until plan end, +3.24%/yr",
        "$90,000/yr spending from plan start until plan end, +3.21%/yr",
      ],
    ]);
  });

  it("says which lower state tax bracket changed", () => {
    const taxed = (lower: number) =>
      branch((p) => {
        p.assumptions.state_tax.brackets = [
          { up_to: 10_000, rate: lower },
          { up_to: null, rate: 0.05 },
        ];
      });
    expect(lines(taxed(0.04), taxed(0.045))).toEqual([
      ["State tax brackets", "4.5% up to $10,000", "4.0% up to $10,000"],
    ]);
  });

  it("goes to the cent only when whole dollars would not tell two amounts apart", () => {
    const spends = (amount: number) =>
      branch((p) => {
        p.streams[0].annual_amount = amount;
      });
    const [change] = scenarioChanges(spends(90_000), spends(90_000.4));
    expect(change.now).toMatch(/^\$90,000\.40\/yr/);
    expect(change.was).toMatch(/^\$90,000\.00\/yr/);
  });

  it.each([
    ["kept its id", "house-sale"],
    ["was made again", "another-id"],
  ])("names both accounts when a lump sum that %s moves", (_how, id) => {
    const moved = branch((p) => {
      const [sale] = p.accounts[1].one_time_contributions.splice(0);
      p.accounts[0].one_time_contributions.push({ ...sale, id });
    });
    const sale = "$350,000 in today's dollars in Jun 2040, into";
    expect(lines(base(), moved)).toEqual([
      ["House sale moved", `${sale} Alex 401(k)`, `${sale} Joint Brokerage`],
    ]);
  });

  it("tells two accounts of one name apart by their owners", () => {
    const shared = (edit: (plan: Plan) => void) =>
      branch((p) => {
        p.people.push({ ...p.people[0], id: "sam", name: "Sam" });
        p.accounts[1] = { ...p.accounts[1], owner: "sam", name: "Alex 401(k)" };
        edit(p);
      });
    const other = shared((p) => {
      p.assumptions.reinvest_into = "brokerage";
    });
    const reference = shared((p) => {
      p.assumptions.reinvest_into = "k401";
    });
    expect(lines(reference, other)).toEqual([
      ["Reinvestment account", "Alex 401(k) (Sam's)", "Alex 401(k) (Alex's)"],
    ]);
  });

  it("reports a rename and a change to the same entry as a line each", () => {
    const both = branch((p) => {
      p.streams[0].name = "Boston expenses";
      p.streams[0].annual_amount = 80_000;
    });
    expect(scenarioChanges(base(), both).map((c) => c.what)).toEqual([
      "Household spending renamed",
      "Boston expenses",
    ]);
  });

  it("numbers phases that share a name when only their order changed", () => {
    const ordered = (ids: string[]) =>
      branch((p) => {
        p.assumptions.drawdown = {
          Phased: ids.map((id) => ({
            id,
            name: "Later",
            start: { Boundary: "PlanStart" },
            rule: "Stack",
            stack: [],
          })),
        };
      });
    expect(lines(ordered(["a", "b"]), ordered(["b", "a"]))).toEqual([
      ["Withdrawal phase order", "Later (2) → Later (1)", "Later (1) → Later (2)"],
    ]);
  });

  it("words the Social Security rates a saved What-if moves with inflation", () => {
    const shifted = (by: number) =>
      branch((p) => {
        p.assumptions.inflation = 0.03 + by;
        p.assumptions.social_security_cola = 0.025 + by;
        p.social_security[0].cola_override = 0.02 + by;
      });
    expect(lines(shifted(0), shifted(0.0025))).toEqual([
      ["Alex's Social Security COLA", "2.25%", "2.0%"],
      ["Inflation", "3.25%", "3.0%"],
      ["Social Security COLA", "2.75%", "2.5%"],
    ]);
  });
});

/** `base` with every optional part filled in, so there is something of every
 * kind to edit. */
function everything(): Plan {
  const plan = base();
  plan.people.push({ ...plan.people[0], id: "sam", name: "Sam" });
  const [k401, brokerage] = plan.accounts;
  k401.contributions[0].rule = {
    PercentOfSalary: { percent: 0.1, step_up: { points_per_year: 0.01, cap: 0.15 } },
  };
  k401.contributions[1].rule = { FlatAmount: { amount: 7_500, growth: { Fixed: 0.02 } } };
  k401.employer_match = {
    nonelective_percent: 0.02,
    tiers: [{ employee_percent: 0.06, match_percent: 0.5 }],
    destination: "PreTax",
    deposit_into: "k401",
  };
  brokerage.one_time_contributions[0].growth = { Fixed: 0.01 };
  plan.streams[0].survivor_percentage = 0.75;
  plan.streams.push({
    id: "pension",
    name: "Pension",
    owner: "sam",
    direction: "Income",
    annual_amount: 20_000,
    start: { AtAge: ["sam", 65] },
    end: { AtDeath: "sam" },
    growth: "None",
    survivor_percentage: null,
    kind: "Pension",
  });
  plan.social_security[0].cola_override = 0.02;
  Object.assign(plan.assumptions, {
    state_tax: {
      state: "Other",
      brackets: [
        { up_to: 10_000, rate: 0.04 },
        { up_to: null, rate: 0.05 },
      ],
      standard_deduction: 5_000,
    },
    sweep_surplus_from: { Date: { year: 2030, month: 1 } },
    social_security_reduction: { from: { year: 2034, month: 1 }, payable_fraction: 0.77 },
    reinvest_into: "brokerage",
    drawdown: {
      Phased: [
        {
          id: "bridge",
          name: "Bridge",
          start: { PenaltyFree: "alex" },
          rule: "Stack",
          stack: [
            { source: { Account: "brokerage" }, floor: 10_000 },
            { source: { Kind: "Roth" }, floor: 0 },
          ],
        },
        {
          id: "later",
          name: "Later",
          start: { Boundary: { AtRetirement: "alex" } },
          rule: { MagiTarget: { target: 60_000 } },
          stack: [],
        },
      ],
    },
  } satisfies Partial<Plan["assumptions"]>);
  return plan;
}

type Path = (string | number)[];

/** Every value in a plan that holds no others. */
function leaves(value: unknown, path: Path = []): [Path, unknown][] {
  if (value === null || typeof value !== "object") return [[path, value]];
  return Object.entries(value).flatMap(([key, inner]) =>
    leaves(inner, [...path, Array.isArray(value) ? Number(key) : key]),
  );
}

/** The other choice, for a string that is one of a few, or names an entry. */
const SWAPS: Record<string, unknown> = {
  alex: "sam",
  sam: "alex",
  k401: "brokerage",
  brokerage: "k401",
  Income: "Expense",
  Expense: "Income",
  General: "Pension",
  Pension: "General",
  PreTax: "Roth",
  Roth: "PreTax",
  Inflation: "None",
  None: "Inflation",
  PlanStart: "PlanEnd",
  PlanEnd: "PlanStart",
  Single: "MarriedFilingJointly",
  Other: "PA",
  Stack: { MagiTarget: { target: 50_000 } },
};

/** What an unset value is set to. */
const SET: Record<string, unknown> = {
  survivor_percentage: 0.5,
  cola_override: 0.02,
  owner: "alex",
  up_to: 90_000,
  employer_match: {
    nonelective_percent: 0.01,
    tiers: [],
    destination: "PreTax",
    deposit_into: null,
  },
};

/** The smallest edit of each kind: a month or an age on by one, a rate by a
 * hundredth of a percent, an amount by less than a dollar. */
function edited(path: Path, value: unknown): unknown {
  const key = String(path[path.length - 1]);
  if (typeof value === "boolean") return !value;
  if (value === null) return SET[key];
  if (typeof value === "string") {
    return key === "name" ? `${value} x` : SWAPS[value];
  }
  const amount = value as number;
  const counted =
    ["year", "life_expectancy_age", "claiming_age"].includes(key) ||
    path[path.length - 2] === "AtAge";
  if (key === "month") return amount === 12 ? 11 : amount + 1;
  if (counted) return amount + 1;
  return amount + (Math.abs(amount) <= 1.5 ? 0.0001 : 0.4);
}

/** What the household owns, or is no choice: see the tables in the module. */
const NOT_LISTED = new RegExp(
  [
    "^(id|schema_version|name|sample|sim_config)\\b",
    "^people\\.\\d+\\.(name|birth)\\b",
    "^accounts\\.\\d+\\.(owner|kind|name|balance|cost_basis|allocation|plan_type)\\b",
    "^social_security\\.\\d+\\.(owner|benefit_at_fra|full_retirement_age)\\b",
    "^assumptions\\.plan_end_age$",
  ].join("|"),
);

describe("any small edit", () => {
  // Entry ids are how the two sides are matched, not something to edit.
  const editable = leaves(everything()).filter(
    ([path]) => path[path.length - 1] !== "id",
  );

  it("is listed if it is a choice, and never reads the same on both sides", () => {
    const wrong: string[] = [];
    for (const [path, value] of editable) {
      const name = path.join(".");
      const scenario = everything();
      let at = scenario as unknown as Record<string | number, unknown>;
      for (const key of path.slice(0, -1)) at = at[key] as typeof at;
      // A fact is never listed, so any other value will do for one.
      const next =
        edited(path, value) ?? (NOT_LISTED.test(name) ? "something else" : undefined);
      if (next === undefined) {
        wrong.push(`${name}: the test has no edit for ${JSON.stringify(value)}`);
        continue;
      }
      at[path[path.length - 1] as string] = next;

      const changes = scenarioChanges(everything(), scenario);

      if (NOT_LISTED.test(name)) {
        if (changes.length > 0) wrong.push(`${name}: listed, but not a choice`);
        continue;
      }
      if (changes.length === 0) wrong.push(`${name}: not listed`);
      for (const c of changes) {
        if (c.now === c.was) wrong.push(`${name}: ${c.what} says ${c.now} twice`);
      }
    }
    expect(wrong).toEqual([]);
    // Guards the walk itself: a plan that stopped being filled in would pass.
    expect(editable.length).toBeGreaterThan(100);
  });
});

describe("changeSummary", () => {
  it("says a scenario matches its reference by the reference's name", () => {
    expect(changeSummary([], "Base plan")).toBe("Same as Base plan");
  });

  it("lists the first three changes and counts the rest", () => {
    const change = (what: string) => ({ what, now: null, was: null });
    expect(changeSummary([change("A")], "Base plan")).toBe("1 change: A");
    expect(changeSummary(["A", "B", "C", "D", "E"].map(change), "Base plan")).toBe(
      "5 changes: A, B, C, +2 more",
    );
  });
});
