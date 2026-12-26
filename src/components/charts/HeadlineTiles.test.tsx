import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { HeadlineTiles } from "./HeadlineTiles";
import type { HeadlineMetrics } from "./planData";

function metrics(overrides: Partial<HeadlineMetrics> = {}): HeadlineMetrics {
  return {
    successRate: null,
    nPaths: null,
    failedPaths: null,
    successMargin: null,
    successStale: false,
    p10AtEnd: null,
    medianFailureYear: null,
    depletionYear: null,
    coverYears: 16.1,
    coverYear: 2039,
    coverBasis: null,
    alreadyRetired: null,
    planEndYear: 2070,
    planEndAge: 90,
    ...overrides,
  };
}

function tilesText(m: HeadlineMetrics): string {
  const { container } = render(<HeadlineTiles metrics={m} realDollars={false} />);
  return container.textContent ?? "";
}

describe("HeadlineTiles: expenses covered (#261)", () => {
  it("names the first full year of a mid-year retirement, as before", () => {
    const text = tilesText(metrics());
    expect(text).toContain("Expenses covered at retirement");
    expect(text).toContain(
      "Net worth divided by expenses in 2039, the first full year of retirement.",
    );
  });

  it("says when the balance was read for a January retirement", () => {
    expect(tilesText(metrics({ coverBasis: "at the end of 2038" }))).toContain(
      "Net worth at the end of 2038 divided by expenses in 2039, the first full year of retirement.",
    );
  });

  it("names no retirement year for someone already retired", () => {
    const text = tilesText(
      metrics({
        coverYear: 2026,
        alreadyRetired: "Already retired when the plan starts.",
      }),
    );
    expect(text).toContain(
      "Already retired when the plan starts. Net worth at the end of 2026 divided by that year's expenses.",
    );
    expect(text).not.toContain("first full year of retirement");
    expect(text).not.toContain("at retirement");
  });
});
