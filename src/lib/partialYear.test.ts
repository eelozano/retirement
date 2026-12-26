import { describe, expect, it } from "vitest";
import type { Plan } from "../types/generated/Plan";
import { partialNote, partialShort, partialYear, partialYears } from "./partialYear";

/** A plan from `start` whose one person dies in `deathMonth` of 2070. */
function plan(startMonth: number, deathMonth = 1, startYear = 2026): Plan {
  return {
    sim_config: { start: { year: startYear, month: startMonth } },
    people: [{ birth: { year: 1980, month: deathMonth }, life_expectancy_age: 90 }],
  } as unknown as Plan;
}

describe("partialYears (#262)", () => {
  it("is empty for a plan of whole years", () => {
    expect(partialYears(plan(1, 1))).toEqual([]);
  });

  it("names the one month of a December start", () => {
    const [first] = partialYears(plan(12));
    expect(first.year).toBe(2026);
    expect(partialShort(first)).toBe("Dec only");
    expect(partialNote(first)).toBe("2026 covers 1 month (Dec).");
  });

  it("names the months of a mid-year start", () => {
    const [first] = partialYears(plan(9));
    expect(partialShort(first)).toBe("Sep–Dec");
    expect(partialNote(first)).toBe("2026 covers 4 months (Sep–Dec).");
  });

  it("says only income and spending stop short in the last year", () => {
    // Born in September, so the last survivor dies in September 2070 and
    // income and spending stop after August.
    const [last] = partialYears(plan(1, 9));
    expect(last.year).toBe(2070);
    expect(partialShort(last)).toBe("Jan–Aug");
    expect(partialNote(last)).toBe(
      "Income and spending in 2070 cover 8 months (Jan–Aug). Growth and required withdrawals run to December.",
    );
  });

  it("has both ends, and neither for a year between them", () => {
    const p = plan(12, 2);
    expect(partialYears(p).map((y) => y.year)).toEqual([2026, 2070]);
    expect(partialShort(partialYears(p)[1])).toBe("Jan only");
    expect(partialYear(p, 2027)).toBeNull();
  });
});
