import { describe, expect, it } from "vitest";
import type { Plan } from "../types/generated/Plan";
import {
  partialNote,
  partialShort,
  partialYear,
  partialYears,
  yearLabel,
} from "./partialYear";

/** A plan from `start` whose one person dies in `deathMonth` of 2070. */
function plan(startMonth: number, deathMonth = 1, startYear = 2026): Plan {
  return {
    sim_config: { start: { year: startYear, month: startMonth } },
    people: [
      {
        id: "p1",
        birth: { year: 1980, month: deathMonth },
        retirement: { year: 2045, month: 1 },
        life_expectancy_age: 90,
      },
    ],
    streams: [],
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

// The engine stops a stream at its own end, not at the last death, so one
// with a later end still pays through December of the plan's last year.
describe("a stream that pays on past the last death (#262)", () => {
  // The last death is September 2070: income that ends with the plan stops
  // after August.
  const withStream = (stream: object) =>
    ({
      ...plan(1, 9),
      streams: [
        {
          owner: null,
          direction: "Expense",
          start: "PlanStart",
          end: "PlanEnd",
          survivor_percentage: null,
          ...stream,
        },
      ],
    }) as unknown as Plan;
  const NARROW =
    "Income and spending that end with the plan cover 8 months (Jan–Aug) of 2070. Growth and required withdrawals run to December.";
  const WHOLE =
    "Income and spending in 2070 cover 8 months (Jan–Aug). Growth and required withdrawals run to December.";
  const lastNote = (p: Plan) => partialNote(partialYears(p)[0]);

  it.each([
    ["a typed date", { end: { Date: { year: 2075, month: 1 } } }],
    ["a date later that year", { end: { Date: { year: 2070, month: 11 } } }],
    ["an age nobody has reached by then", { end: { AtAge: ["p1", 95] } }],
  ])("narrows the sentence and drops the short label for %s", (_name, stream) => {
    const p = withStream(stream);
    expect(lastNote(p)).toBe(NARROW);
    expect(yearLabel(p, 2070)).toBe("2070");
  });

  it.each([
    ["ends with the plan", {}],
    ["ends at the death", { end: { AtDeath: "p1" } }],
    ["ends at an age before it", { end: { AtAge: ["p1", 85] } }],
    ["ends on a date before it", { end: { Date: { year: 2070, month: 9 } } }],
    [
      "starts after that year",
      {
        start: { Date: { year: 2071, month: 1 } },
        end: { Date: { year: 2075, month: 1 } },
      },
    ],
    [
      "is cut at its owner's death by a survivor share",
      { owner: "p1", survivor_percentage: 0.5, end: { Date: { year: 2075, month: 1 } } },
    ],
  ])("says nothing of it for a stream that %s", (_name, stream) => {
    const p = withStream(stream);
    expect(lastNote(p)).toBe(WHOLE);
    expect(yearLabel(p, 2070)).toBe("2070 · Jan–Aug");
  });

  it("stops the owner's own pay at their death, whenever they meant to retire", () => {
    const base = withStream({
      owner: "p1",
      direction: "Income",
      end: { AtRetirement: "p1" },
    });
    const p = {
      ...base,
      people: [{ ...base.people[0], retirement: { year: 2080, month: 1 } }],
    };
    expect(lastNote(p)).toBe(WHOLE);
    // The same date on the household's spending does run on.
    const spending = {
      ...p,
      streams: [{ ...p.streams[0], owner: null, direction: "Expense" }],
    } as Plan;
    expect(lastNote(spending)).toBe(NARROW);
  });
});
