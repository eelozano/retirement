import { describe, expect, it } from "vitest";
import casesJson from "../../../fixtures/demo/growth-cases.json";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { buildProjectionCsv } from "../../lib/csvExport";
import type { CohortDetail } from "../../types/generated/CohortDetail";
import type { PeriodSnapshot } from "../../types/generated/PeriodSnapshot";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { cohortLedgerRows } from "./backtestData";
import { growthRows, growthSummary } from "./growthData";
import { yearDetail } from "./planData";

// The Growth screen's parts have to add up to net worth, in every year and
// both kinds of dollars (#258), over what the engine really returns: every
// demo scenario, and invented plans with partial years, early deaths, an HSA
// paid from withdrawals and accounts that run dry.

interface GrowthCase {
  name: string;
  starting_balance: number;
  snapshots: PeriodSnapshot[];
}
const cases = casesJson as unknown as GrowthCase[];
const named = (name: string) => cases.find((c) => c.name === name) as GrowthCase;

const rowsOf = (c: GrowthCase, realDollars: boolean) =>
  growthRows(
    { snapshots: c.snapshots } as Projection,
    { accounts: [{ balance: c.starting_balance }] } as Plan,
    realDollars,
  );

/** Takes no account back: see the case in `demo_fixtures.rs`. */
const NOWHERE = "distributions-with-nowhere-to-go";
/** Invests income that was never in an account. */
const LEFTOVER = "leftover-income-into-savings";

/** What left the accounts for good, by the engine's own rule for what goes
 * back (`settle` in `sim/period.rs`) rather than by the difference in net
 * worth that `growthRows` reads: what is left of a distribution after the
 * year's spending and tax. */
function leftForGood(c: GrowthCase, s: PeriodSnapshot): number {
  const gross = Object.values(s.withdrawals).reduce<number>(
    (sum, v) => sum + (v ?? 0),
    0,
  );
  return c.name === NOWHERE
    ? gross
    : gross - Math.min(s.surplus, s.required_distributions);
}

describe.each([
  ["today's dollars", true],
  ["nominal dollars", false],
])("in %s", (_, realDollars) => {
  it.each(cases)(
    "$name: opening balance + put in + growth − withdrawals = net worth, every year",
    (c) => {
      let opening = c.starting_balance;
      rowsOf(c, realDollars).forEach((row, i) => {
        const s = c.snapshots[i];
        const withdrawn = leftForGood(c, s) / (realDollars ? s.deflator : 1);
        expect(opening + row.added + row.growth - withdrawn, `${row.year}`).toBeCloseTo(
          row.netWorth,
          1,
        );
        opening = row.netWorth;
      });
    },
  );
});

describe("income left over and invested", () => {
  const c = named(LEFTOVER);
  // The engine invests what is left over from the first full year after the
  // first retirement: every year with some, in this plan, from 2043.
  const both = c.snapshots.filter((s) => s.required_distributions > 0 && s.surplus > 0);

  it.each([true, false])(
    "is put in only beyond the distribution that went back, with today's dollars %s",
    (realDollars) => {
      const rows = rowsOf(c, realDollars);
      let beyond = 0;
      let within = 0;
      c.snapshots.forEach((s, i) => {
        if (s.period_start.year < 2043) return;
        const fresh = Math.max(0, s.surplus - s.required_distributions);
        const d = realDollars ? s.deflator : 1;
        const recorded = s.contributions + s.employer_match + s.one_time_contributions;
        expect(rows[i].added, `${rows[i].year}`).toBeCloseTo((recorded + fresh) / d, 1);
        if (both.includes(s)) {
          if (fresh > 0) beyond += 1;
          else within += 1;
        }
      });
      // Both kinds of year occur, or this would prove one side only.
      expect(beyond).toBeGreaterThan(0);
      expect(within).toBeGreaterThan(0);
    },
  );

  it("counts for nothing in the demo scenarios, whose leftover is all distributions", () => {
    for (const c of cases.slice(0, 7)) {
      for (const s of c.snapshots) {
        if (s.period_start.year >= 2045) {
          expect(s.surplus).toBeLessThanOrEqual(s.required_distributions + 0.01);
        }
      }
    }
  });
});

describe("growth above inflation", () => {
  it("is zero for money growing exactly at inflation, whatever goes in or out", () => {
    const rows = rowsOf(named("grows-exactly-at-inflation"), true);
    expect(rows.map((r) => r.growth)).toEqual(rows.map(() => 0));
    expect(growthSummary(rows)).toMatchObject({
      totalGrowth: 0,
      perDollar: 0,
      crossoverYear: null,
    });
    // The case is not an empty one: its nominal growth is real money.
    expect(
      growthSummary(rowsOf(named("grows-exactly-at-inflation"), false)).totalGrowth,
    ).toBeGreaterThan(1_000_000);
  });

  it("is negative for money growing slower than prices", () => {
    const rows = rowsOf(named("grows-slower-than-inflation"), true);
    expect(rows.every((r) => r.growth < 0)).toBe(true);
    expect(growthSummary(rows).perDollar).toBeLessThan(0);
    expect(growthSummary(rows).crossoverYear).toBeNull();
  });
});

describe("everything that shows growth agrees", () => {
  const demo = demoJson as unknown as {
    plan: Plan;
    projection: Projection;
    cohort: CohortDetail;
  };

  // The History ledger draws its year details from a start year's own prices.
  describe.each([
    ["the plan", demo.projection],
    ["a historical start year", demo.cohort.projection],
  ])("for %s", (_, projection) => {
    it.each([true, false])("with today's dollars %s", (realDollars) => {
      const rows = growthRows(projection, demo.plan, realDollars);
      const lines = buildProjectionCsv(demo.plan, projection, realDollars).split("\r\n");
      // Below the metadata, whose length depends on the plan (#277).
      const header = lines.findIndex((line) => line.startsWith("Year,"));
      const column = lines[header]
        .split(",")
        .indexOf(realDollars ? "Growth above inflation" : "Growth");
      rows.forEach((row, i) => {
        const detail = yearDetail(demo.plan, projection, row.year, [], realDollars);
        expect(detail?.growth.value, `${row.year}`).toBeCloseTo(row.growth, 6);
        expect(
          Number(lines[header + 1 + i].split(",")[column]),
          `${row.year}`,
        ).toBeCloseTo(row.growth, 1);
      });
    });
  });

  it("including the return after inflation in History's year table", () => {
    const { projection } = demo.cohort;
    const rows = growthRows(projection, demo.plan, true);
    const ledger = cohortLedgerRows(demo.plan, demo.cohort, true);
    let compared = 0;
    ledger.forEach((year, i) => {
      if (year.portfolioRealReturn === null) return;
      const s = projection.snapshots[i];
      const atWork = (s.net_worth - s.growth) / s.deflator;
      expect(rows[i].growth, `${year.planYear}`).toBeCloseTo(
        year.portfolioRealReturn * atWork,
        1,
      );
      compared += 1;
    });
    expect(compared).toBeGreaterThan(20);
  });
});
