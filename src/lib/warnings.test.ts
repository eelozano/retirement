import { describe, expect, it } from "vitest";
import type { PeriodSnapshot } from "../types/generated/PeriodSnapshot";
import type { Plan } from "../types/generated/Plan";
import type { Projection } from "../types/generated/Projection";
import { readableWarnings } from "./warnings";

const plan = {
  accounts: [{ id: "acct-1", name: "Alex 403(b)" }],
  streams: [{ id: "salary", name: "Alex salary" }],
  social_security: [],
  people: [],
  sim_config: { start: { year: 2026, month: 1 } },
} as unknown as Plan;

function projection(warnings: Projection["warnings"]): Projection {
  return {
    snapshots: [
      { period: 0, period_start: { year: 2026, month: 1 } } as PeriodSnapshot,
      { period: 1, period_start: { year: 2027, month: 1 } } as PeriodSnapshot,
    ],
    warnings,
    streams: [],
    one_time: [],
  };
}

describe("readableWarnings", () => {
  it("names the account and both figures behind a clamped contribution", () => {
    const [w] = readableWarnings(
      plan,
      projection([
        {
          ContributionClamped: {
            account: "acct-1",
            period: 0,
            requested: 37200,
            allowed: 24500,
          },
        },
      ]),
    );
    expect(w.title).toContain("Alex 403(b)");
    expect(w.title).toContain("$24,500");
    expect(w.title).toContain("$37,200");
  });

  it("dates the clamp, since indexed limits mean it starts in a particular year", () => {
    const [w] = readableWarnings(
      plan,
      projection([
        {
          ContributionClamped: {
            account: "acct-1",
            period: 1,
            requested: 37200,
            allowed: 24500,
          },
        },
      ]),
    );
    expect(w.title).toContain("from 2027");
  });

  it("keeps the two payload-free-looking unallocated warnings apart", () => {
    const [surplus, forced] = readableWarnings(
      plan,
      projection([
        "SurplusUnallocated",
        { RequiredDistributionUnallocated: { period: 1 } },
      ]),
    );
    expect(surplus.title).toContain("Surplus cash");
    expect(forced.title).toContain("Required withdrawals");
    expect(forced.title).toContain("2027");
    // The one that destroys money has to say so; the one that merely leaves
    // cash uninvested must not.
    expect(forced.detail).toContain("net worth");
    expect(surplus.detail).not.toContain("net worth");
  });

  it("tells an unresolvable sweep boundary apart from a missing taxable account", () => {
    const [unresolved] = readableWarnings(plan, projection(["SweepBoundaryUnresolved"]));
    expect(unresolved.detail).toContain("no longer in this plan");
    expect(unresolved.detail).not.toContain("taxable account");
  });

  it("explains a fully crowded-out account differently from a trimmed one", () => {
    const [crowded] = readableWarnings(
      plan,
      projection([
        {
          ContributionClamped: {
            account: "acct-1",
            period: 0,
            requested: 24500,
            allowed: 0,
          },
        },
      ]),
    );
    expect(crowded.detail).toContain("Nothing is being contributed here");
  });

  it("falls back to the raw id when the account is gone", () => {
    const [w] = readableWarnings(
      plan,
      projection([
        {
          ContributionClamped: {
            account: "ghost",
            period: 0,
            requested: 100,
            allowed: 0,
          },
        },
      ]),
    );
    expect(w.title).toContain("ghost");
  });

  it("resolves a depletion period to its calendar year", () => {
    const [w] = readableWarnings(plan, projection([{ DepletedFunds: { period: 1 } }]));
    expect(w.title).toBe("Funds run out in 2027");
  });

  it("explains a match with nowhere to land, and one cut by the annual cap", () => {
    const [unallocated, capped] = readableWarnings(
      plan,
      projection([
        { MatchUnallocated: { account: "acct-1" } },
        {
          AnnualAdditionsClamped: {
            account: "acct-1",
            period: 1,
            requested: 20000,
            allowed: 12000,
          },
        },
      ]),
    );
    expect(unallocated.title).toContain("nowhere to go");
    expect(capped.title).toContain("$12,000");
    expect(capped.title).toContain("from 2027");
    // The distinction that matters: the employee's own contributions are not
    // what gave way.
    expect(capped.detail).toContain("Your own contributions are untouched");
  });

  it("covers the unit-variant and stream-reference warnings", () => {
    const [surplus, unknown] = readableWarnings(
      plan,
      projection(["SurplusUnallocated", { UnknownPersonRef: { stream: "salary" } }]),
    );
    expect(surplus.title).toContain("Surplus");
    expect(unknown.title).toBe("Alex salary was skipped");
  });

  it("names the account whose contribution window could not be resolved", () => {
    const [skipped] = readableWarnings(
      plan,
      projection([{ ContributionBoundaryUnresolved: { account: "acct-1" } }]),
    );
    expect(skipped.title).toContain("a contribution was skipped");
    expect(skipped.detail).toContain("no longer in this plan");
  });

  it("names the phase, the year and the cause of a MAGI overrun, in today's dollars", () => {
    const targetPlan = {
      ...plan,
      assumptions: {
        drawdown: {
          Phased: [
            {
              id: "aca",
              name: "Keep MAGI near $80k",
              start: { Boundary: "PlanStart" },
              rule: { MagiTarget: { target: 80000 } },
              stack: [],
            },
          ],
        },
      },
    } as unknown as Plan;
    const p = projection([
      {
        MagiTargetExceeded: {
          phase: "aca",
          period: 1,
          target: 82400,
          magi: 103000,
          reason: "RanOut",
        },
      },
      {
        MagiTargetExceeded: {
          phase: "aca",
          period: 0,
          target: 80000,
          magi: 90000,
          reason: "OtherIncome",
        },
      },
    ]);
    // 2027 is a year of 3% inflation on: $82,400 nominal is the $80,000 typed.
    p.snapshots[0].deflator = 1;
    p.snapshots[1].deflator = 1.03;
    const [ranOut, otherIncome] = readableWarnings(targetPlan, p);
    expect(ranOut.title).toContain("Keep MAGI near $80k");
    expect(ranOut.title).toContain("2027");
    expect(ranOut.detail).toContain("$80,000");
    expect(ranOut.detail).toContain("$100,000");
    expect(ranOut.detail).toContain("ran out");
    expect(otherIncome.detail).toContain("before anything was withdrawn");
  });

  it("gives every warning a distinct key", () => {
    const ws = readableWarnings(
      plan,
      projection([
        {
          ContributionClamped: { account: "acct-1", period: 0, requested: 2, allowed: 1 },
        },
        {
          ContributionClamped: { account: "acct-1", period: 1, requested: 2, allowed: 1 },
        },
      ]),
    );
    expect(new Set(ws.map((w) => w.key)).size).toBe(2);
  });

  it("does not call a part year's amounts yearly ones (#262)", () => {
    const december = {
      ...plan,
      sim_config: { start: { year: 2026, month: 12 } },
    } as Plan;
    const [w] = readableWarnings(
      december,
      projection([
        {
          ContributionClamped: {
            account: "acct-1",
            period: 0,
            requested: 3100,
            allowed: 2041,
          },
        },
      ]),
    );
    expect(w.title).toBe("Alex 403(b): contributing $2,041, not $3,100, in Dec 2026");
  });

  it("does not say a part year's match stays cut (#262)", () => {
    const december = {
      ...plan,
      sim_config: { start: { year: 2026, month: 12 } },
    } as Plan;
    const [w] = readableWarnings(
      december,
      projection([
        {
          AnnualAdditionsClamped: {
            account: "acct-1",
            period: 0,
            requested: 900,
            allowed: 400,
          },
        },
      ]),
    );
    // The limit rises, so the same figure can fit from the next year.
    expect(w.title).toBe("Alex 403(b): match cut to $400 in Dec 2026");
  });

  // A contribution can run on past the last death, so the last year's
  // warnings name no months.
  it.each([
    ["ContributionClamped", "contributing $400, not $900, in 2027"],
    ["AnnualAdditionsClamped", "match cut to $400 in 2027"],
  ])("gives the plain year for a %s in the last year (#262)", (kind, said) => {
    // Dies in September 2027, so that year is a part year.
    const short = {
      ...plan,
      people: [{ birth: { year: 1950, month: 9 }, life_expectancy_age: 77 }],
    } as unknown as Plan;
    const [w] = readableWarnings(
      short,
      projection([
        {
          [kind]: { account: "acct-1", period: 1, requested: 900, allowed: 400 },
        } as unknown as Projection["warnings"][number],
      ]),
    );
    expect(w.title).toBe(`Alex 403(b): ${said}`);
  });

  it("does not put months on the last year's MAGI, which can hold a whole year's required distribution (#262)", () => {
    // Dies in September 2027, so that year's income stops after August.
    const short = {
      ...plan,
      assumptions: { drawdown: "Proportional" },
      people: [{ birth: { year: 1950, month: 9 }, life_expectancy_age: 77 }],
    } as unknown as Plan;
    const [w] = readableWarnings(
      short,
      projection([
        {
          MagiTargetExceeded: {
            phase: "phase-1",
            period: 1,
            target: 80_000,
            magi: 90_000,
            reason: "OtherIncome",
          },
        },
      ]),
    );
    expect(w.title).toMatch(/MAGI goes over the target in 2027$/);
  });
});
