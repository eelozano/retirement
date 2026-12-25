import { describe, expect, it } from "vitest";
import type { Projection } from "../types/generated/Projection";
import { exportBlock, NO_FIGURES, NOT_PROJECTED, RECALCULATING } from "./exportGuard";

const projection: Projection = { snapshots: [], warnings: [], streams: [], one_time: [] };

describe("exportBlock", () => {
  it("lets figures that are up to date be written", () => {
    expect(
      exportBlock({ projection, projecting: false, projectionError: null }),
    ).toBeNull();
  });

  it("blocks while a recalculation runs, even though old figures are still held", () => {
    expect(exportBlock({ projection, projecting: true, projectionError: null })).toBe(
      RECALCULATING,
    );
  });

  it("blocks a scenario that can't project, and says why first", () => {
    expect(
      exportBlock({ projection: null, projecting: false, projectionError: "x" }),
    ).toBe(NOT_PROJECTED);
    expect(exportBlock({ projection, projecting: true, projectionError: "x" })).toBe(
      NOT_PROJECTED,
    );
  });

  it("blocks when there are no figures at all", () => {
    expect(
      exportBlock({ projection: null, projecting: false, projectionError: null }),
    ).toBe(NO_FIGURES);
  });
});
