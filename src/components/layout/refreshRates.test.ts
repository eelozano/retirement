import { describe, expect, it } from "vitest";
import type { Plan } from "../../types/generated/Plan";
import {
  fixedReason,
  grownRate,
  listRates,
  monthsBetween,
  oneTimeSkippedBy,
  refreshMonths,
  siblingsToUpdate,
} from "./refreshRates";

const plan = {
  people: [
    { id: "alex", name: "Alex" },
    { id: "jordan", name: "Jordan" },
  ],
  streams: [
    {
      id: "alex-salary",
      name: "Alex salary",
      owner: "alex",
      direction: "Income",
      annual_amount: 140_000,
      growth: "Inflation",
    },
    {
      id: "household-spending",
      name: "Household spending",
      owner: null,
      direction: "Expense",
      annual_amount: 96_000,
      growth: "Inflation",
    },
  ],
  accounts: [
    {
      id: "taxable-brokerage",
      name: "Taxable Brokerage",
      owner: "alex",
      contributions: [
        {
          id: "transfer",
          name: "",
          rule: { FlatAmount: { amount: 40_000, growth: "None" } },
          start: "PlanStart",
          end: { AtRetirement: "alex" },
        },
        // Intent, not a figure: it rides the salary it is a percentage of.
        {
          id: "escalating",
          rule: { PercentOfSalary: { percent: 0.1, step_up: null } },
        },
      ],
      // A sale price is exactly the kind of figure a sitting re-estimates.
      one_time_contributions: [
        {
          id: "house-sale",
          name: "House sale",
          amount: 350_000,
          growth: "Inflation",
          date: { AtRetirement: "alex" },
        },
      ],
    },
    {
      id: "alex-401k",
      name: "Alex 401(k)",
      owner: "alex",
      // Intent again: the engine indexes the statutory figure forward.
      contributions: [{ id: "max", rule: "FederalMaximum" }],
      one_time_contributions: [],
    },
  ],
} as unknown as Plan;

describe("listRates", () => {
  it("lists every start-dollar figure and nothing that is intent", () => {
    expect(listRates(plan).map((r) => r.key)).toEqual([
      "stream:alex-salary",
      "stream:household-spending",
      "contribution:taxable-brokerage:transfer",
      "one-time:taxable-brokerage:house-sale",
    ]);
  });

  it("names each figure and where it lives, so two salaries are tellable apart", () => {
    const [salary, spending, transfer] = listRates(plan);
    expect(salary.label).toBe("Alex salary");
    expect(salary.detail).toBe("Income · Alex");
    expect(spending.detail).toBe("Spending · Household");
    expect(transfer.label).toBe("Into Taxable Brokerage");
    // An unnamed entry is called by where its money goes, so its window is
    // what tells two entries on the same account apart.
    expect(transfer.detail).toBe("Alex · plan start to Alex retires");
    expect(transfer.amount).toBe(40_000);
  });

  it("addresses a contribution by its account and its entry, not by name", () => {
    expect(listRates(plan)[2].target).toEqual({
      Contribution: { account: "taxable-brokerage", id: "transfer" },
    });
  });

  it("calls a named contribution by its name, and says where its money goes", () => {
    const named = structuredClone(plan);
    named.accounts[0].contributions[0].name = "Auto-invest";
    const transfer = listRates(named)[2];
    expect(transfer.label).toBe("Auto-invest");
    expect(transfer.detail).toBe("Into Taxable Brokerage · plan start to Alex retires");
  });

  it("lists a one-time contribution as a figure the sitting can re-estimate", () => {
    const sale = listRates(plan)[3];
    expect(sale.label).toBe("House sale");
    expect(sale.detail).toBe("One-time · into Taxable Brokerage · Alex retires");
    expect(sale.amount).toBe(350_000);
    expect(sale.growth).toBe("Inflation");
    expect(sale.target).toEqual({
      OneTimeContribution: { account: "taxable-brokerage", id: "house-sale" },
    });
  });
});

describe("oneTimeSkippedBy", () => {
  /** The fixture's brokerage, holding one sale dated `year`-`month`. */
  const saleIn = (year: number, month: number) =>
    ({
      ...plan,
      accounts: [
        {
          ...plan.accounts[0],
          one_time_contributions: [
            {
              id: "sale",
              name: "House sale",
              amount: 1,
              growth: "None",
              date: { Date: { year, month } },
            },
          ],
        },
      ],
    }) as unknown as Plan;
  const onFile = { year: 2026, month: 9 };
  const newStart = { year: 2026, month: 12 };

  it("names a one-time contribution the new start moves past", () => {
    expect(oneTimeSkippedBy(saleIn(2026, 11), onFile, newStart)).toEqual([
      {
        key: "taxable-brokerage:sale",
        name: "House sale",
        account: "Taxable Brokerage",
        month: { year: 2026, month: 11 },
      },
    ]);
  });

  it("leaves alone one already before the balances on file, and one the new start still reaches", () => {
    expect(oneTimeSkippedBy(saleIn(2026, 8), onFile, newStart)).toEqual([]);
    expect(oneTimeSkippedBy(saleIn(2026, 12), onFile, newStart)).toEqual([]);
  });
});

describe("fixedReason", () => {
  const dec = { year: 2026, month: 12 };

  /** The first rate of the fixture plan with its salary made a pension, or
   * whatever else `patch` says. */
  const stream = (patch: object) => {
    const edited = structuredClone(plan);
    Object.assign(edited.streams[0], patch);
    return listRates(edited)[0];
  };

  it("calls anything that does not grow flat", () => {
    expect(fixedReason(stream({ growth: "None" }), dec)).toBe("flat");
    expect(fixedReason(stream({ growth: { Fixed: 0 } }), dec)).toBe("flat");
  });

  it("leaves a growing stream to be re-stated, whenever it starts", () => {
    expect(fixedReason(stream({ growth: "Inflation" }), dec)).toBeNull();
    expect(fixedReason(stream({ growth: { Fixed: 0.03 } }), dec)).toBeNull();
    // Stated in the plan's start dollars even before it begins.
    const later = { start: { Date: { year: 2040, month: 1 } }, growth: "Inflation" };
    expect(fixedReason(stream(later), dec)).toBeNull();
  });

  // `sim::growth_anchor`: a pension's COLA counts from its first payment.
  it("holds a pension at its quoted amount until it is paying", () => {
    const pension = (start: unknown) =>
      stream({ kind: "Pension", growth: { Fixed: 0.02 }, start });
    const from = (year: number, month: number) => pension({ Date: { year, month } });

    expect(fixedReason(from(2030, 1), dec)).toBe("unpaid-pension");
    expect(fixedReason(from(2026, 12), dec)).toBe("unpaid-pension");
    expect(fixedReason(from(2026, 11), dec)).toBeNull();
    expect(fixedReason(pension("PlanStart"), dec)).toBeNull();
  });

  it("finds a first payment tied to an age or a retirement", () => {
    const edited = structuredClone(plan);
    Object.assign(edited.people[0], {
      birth: { year: 1966, month: 6 },
      retirement: { year: 2026, month: 3 },
    });
    Object.assign(edited.streams[0], { kind: "Pension", growth: "Inflation" });
    const first = (start: unknown) => {
      Object.assign(edited.streams[0], { start });
      return fixedReason(listRates(edited)[0], dec);
    };

    expect(first({ AtAge: ["alex", 65] })).toBe("unpaid-pension");
    expect(first({ AtRetirement: "alex" })).toBeNull();
  });

  it("reads a one-time amount and a flat contribution by their growth", () => {
    const [, , transfer, sale] = listRates(plan);
    expect(fixedReason(transfer, dec)).toBe("flat");
    expect(fixedReason(sale, dec)).toBeNull();
    expect(fixedReason({ ...sale, growth: "None" }, dec)).toBe("flat");
  });
});

describe("siblingsToUpdate", () => {
  const dec = { year: 2026, month: 12 };

  /** A copy of the fixture plan as another scenario. */
  const sibling = (id: string, edit: (p: Plan) => void = () => {}) => {
    const copy = structuredClone(plan);
    copy.id = id;
    edit(copy);
    return copy;
  };

  const ids = (plans: Plan[]) => plans.map((p) => p.id);

  it("matches contributions and one-time amounts the way the backend does", () => {
    const [, , transfer, sale] = listRates(plan);
    const siblings = [
      sibling("same"),
      sibling("other-figures", (p) => {
        p.accounts[0].contributions[0].rule = {
          FlatAmount: { amount: 1, growth: "None" },
        };
        p.accounts[0].one_time_contributions = [];
      }),
    ];

    expect(ids(siblingsToUpdate(transfer, siblings, dec, false).matching)).toEqual([
      "same",
    ]);
    expect(ids(siblingsToUpdate(sale, siblings, dec, true).matching)).toEqual(["same"]);
  });
});

describe("grownRate", () => {
  it("restores what the figure bought, over the months elapsed", () => {
    // Eleven months of 2.5%: 140,000 × 1.025^(11/12).
    expect(grownRate(140_000, 0.025, 11)).toBe(143_205);
    // A whole year is the plain rate.
    expect(grownRate(140_000, 0.025, 12)).toBe(143_500);
  });

  it("is the identity over no elapsed months", () => {
    expect(grownRate(96_000, 0.03, 0)).toBe(96_000);
  });
});

describe("refreshMonths", () => {
  it("offers this month first and never one before the balances on file", () => {
    const months = refreshMonths(
      { year: 2026, month: 9 },
      new Date("2026-12-04T12:00:00"),
    );
    expect(months).toEqual([
      { year: 2026, month: 12 },
      { year: 2026, month: 11 },
      { year: 2026, month: 10 },
      { year: 2026, month: 9 },
    ]);
  });

  it("crosses the year boundary", () => {
    expect(
      refreshMonths({ year: 2026, month: 11 }, new Date("2027-01-15T12:00:00")),
    ).toEqual([
      { year: 2027, month: 1 },
      { year: 2026, month: 12 },
      { year: 2026, month: 11 },
    ]);
  });

  it("still offers the month on file when the clock is behind it", () => {
    expect(
      refreshMonths({ year: 2026, month: 9 }, new Date("2026-07-04T12:00:00")),
    ).toEqual([{ year: 2026, month: 9 }]);
  });
});

describe("monthsBetween", () => {
  it("counts whole months across years and never goes negative", () => {
    expect(monthsBetween({ year: 2026, month: 1 }, { year: 2026, month: 12 })).toBe(11);
    expect(monthsBetween({ year: 2026, month: 11 }, { year: 2027, month: 2 })).toBe(3);
    expect(monthsBetween({ year: 2026, month: 12 }, { year: 2026, month: 1 })).toBe(0);
  });
});
