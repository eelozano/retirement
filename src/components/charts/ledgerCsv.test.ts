import { describe, expect, it } from "vitest";
import { CSV_BOM } from "../../lib/csv";
import type { CohortDetail } from "../../types/generated/CohortDetail";
import type { Plan } from "../../types/generated/Plan";
import { ledgerCsv } from "./backtestData";

describe("the History ledger's file (#277, #278)", () => {
  // Names with a comma, a quote and a line break, and two people, so the ages
  // column joins with "·" as it does on screen.
  const names = 'Alex "Ace", 403(b)\nRoth line two';

  const plan = {
    name: 'Plan, "quoted"\nname',
    sim_config: { start: { year: 2026, month: 1 } },
    accounts: [
      { id: "acct-1", name: names },
      { id: "acct-2", name: "Taxable, Alex" },
    ],
    people: [
      { name: 'Alex, "Jr"\nX', birth: { year: 1960, month: 1 } },
      { name: "Sam", birth: { year: 1962, month: 6 } },
    ],
  } as unknown as Plan;

  const snap = (period: number, year: number, deflator: number, deflatorEnd: number) => ({
    period,
    period_start: { year, month: 1 },
    balances: {},
    withdrawals: { "acct-1": 1000.005 },
    income: 50_000,
    income_by_stream: {},
    expenses: 40_000,
    expenses_by_stream: {},
    taxes: 5_000,
    withdrawal_taxes: 0,
    early_withdrawal_penalty: 0,
    drawdown_phase: null,
    contributions: 0,
    contributions_by_account: {},
    employer_match: 0,
    one_time_contributions: 0,
    required_distributions: 0,
    surplus: 0,
    growth: 3_000,
    magi: 45_000,
    net_worth: 200_000 + period,
    deflator,
    deflator_end: deflatorEnd,
  });

  const detail = {
    start_year: 1973,
    status: "Succeeded",
    periods_covered: 2,
    depleted_period: null,
    projection: {
      snapshots: [snap(0, 2026, 1.0, 1.1), snap(1, 2027, 1.1, 1.21)],
      warnings: [],
      streams: [],
      one_time: [],
    },
    market: [
      { historical_year: 1973, inflation: 0.061, stocks: 0.1, bonds: 0.02 },
      { historical_year: 1974, inflation: 0.034, stocks: -0.05, bonds: 0.03 },
    ],
  } as unknown as CohortDetail;

  it("starts with the UTF-8 byte-order mark, so Excel shows the · between ages", () => {
    const csv = ledgerCsv(plan, detail, true);
    expect(csv.startsWith(CSV_BOM)).toBe(true);
    expect(csv).toContain("· Sam 64");
  });

  // Expected text is what the ledger wrote before it went through the shared
  // writer, captured from that version on this same fixture. Only the marker is new.
  it("writes the same bytes as before apart from the marker, real dollars", () => {
    const expected = [
      '# Retirement Planner historical backtest\n# Plan: Plan, "quoted"\nname\n# Start year: 1973 (Lasted)\n# Basis: Today\'s dollars (deflated by this start year\'s own CPI)\nHistorical year,Plan year,Ages,Inflation,Stocks,Bonds,Portfolio return,Portfolio real return,Income,Spending,Taxes,Withdrawals,Net worth,Shortfall\n1973,2026,"Alex, ""Jr""\nX 66 · Sam 64",0.061,0.1,0.02,0.015228,-0.077065,50000,40000,5000,1000.01,181818.18,\n1974,2027,"Alex, ""Jr""\nX 67 · Sam 65",0.034,-0.05,0.03,0.015228,-0.077065,45454.55,36363.64,4545.45,909.1,165290.08,\n',
    ].join("\r\n");
    expect(ledgerCsv(plan, detail, true)).toBe(CSV_BOM + expected);
  });

  it("writes the same bytes as before apart from the marker, nominal dollars", () => {
    const expected = [
      '# Retirement Planner historical backtest\n# Plan: Plan, "quoted"\nname\n# Start year: 1973 (Lasted)\n# Basis: Nominal dollars\nHistorical year,Plan year,Ages,Inflation,Stocks,Bonds,Portfolio return,Portfolio real return,Income,Spending,Taxes,Withdrawals,Net worth,Shortfall\n1973,2026,"Alex, ""Jr""\nX 66 · Sam 64",0.061,0.1,0.02,0.015228,-0.077065,50000,40000,5000,1000.01,200000,\n1974,2027,"Alex, ""Jr""\nX 67 · Sam 65",0.034,-0.05,0.03,0.015228,-0.077065,50000,40000,5000,1000.01,200001,\n',
    ].join("\r\n");
    expect(ledgerCsv(plan, detail, false)).toBe(CSV_BOM + expected);
  });

  it("says the household is invented, above the header row, for an example household", () => {
    const sample = { ...plan, sample: true } as unknown as Plan;
    const lines = ledgerCsv(sample, detail, true).split("\n");
    const label = lines.indexOf("# Example household: invented data — not your finances");
    expect(label).toBeGreaterThan(-1);
    const header = lines.findIndex((l) => l.startsWith("Historical year,"));
    expect(label).toBeLessThan(header);
    expect(lines[header]).toBe(
      ledgerCsv(plan, detail, true)
        .split("\n")
        .find((l) => l.startsWith("Historical year,")),
    );
  });

  it("adds nothing to a real plan's ledger", () => {
    expect(ledgerCsv(plan, detail, true)).not.toContain("Example household");
  });
});
