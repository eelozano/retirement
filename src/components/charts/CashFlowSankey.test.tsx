import { fireEvent, render } from "@testing-library/react";
import { cloneElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { CashFlowSankey } from "./CashFlowSankey";
import type { Composition } from "./cashFlowSankeyData";
import { truncateLabel } from "./cashFlowSankeyData";

// Recharts measures its container, which is zero wide in jsdom, and draws
// nothing. Give the chart a size so the real Sankey and its real tooltip run.
vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: (props: { children: ReactElement; height: number }) => (
      <div>
        {cloneElement(props.children as ReactElement<{ width: number; height: number }>, {
          width: 900,
          height: props.height,
        })}
      </div>
    ),
  };
});

// A composition in the shape the data layer builds: salary in, the household
// in the middle, spending out. The first name is longer than a node label
// can hold, so the tooltip has a shortened name to show in full (#307).
const LONG = "Alex salary after payroll withholding, 2030";
const composition: Composition = {
  year: 2030,
  nodes: [
    {
      key: "salary",
      label: truncateLabel(LONG),
      fullLabel: LONG,
      color: "var(--series-1)",
      side: "in",
      value: 100_000,
    },
    {
      key: "household",
      label: "Household",
      fullLabel: "Household",
      color: "var(--series-2)",
      side: "hub",
      value: 100_000,
    },
    {
      key: "spending",
      label: "Spending",
      fullLabel: "Spending",
      color: "var(--series-3)",
      side: "out",
      value: 60_000,
    },
  ],
  links: [
    { source: 0, target: 1, value: 100_000 },
    { source: 1, target: 2, value: 60_000 },
  ],
  totalIn: 100_000,
  employerMatch: 0,
  oneTimeIn: 0,
} as unknown as Composition;

function tooltipText(container: HTMLElement): string {
  return container.querySelector(".chart-tooltip")?.textContent ?? "";
}

describe("CashFlowSankey tooltip (#307)", () => {
  it("names a box in full when hovered", () => {
    const { container } = render(<CashFlowSankey composition={composition} />);
    const box = container.querySelectorAll(".recharts-sankey-nodes > .recharts-layer")[0];
    expect(box).toBeTruthy();
    fireEvent.mouseEnter(box);

    const text = tooltipText(container);
    expect(text).toContain(LONG);
    expect(text).toContain("$100,000");
  });

  it("names a band as from → to when hovered", () => {
    const { container } = render(<CashFlowSankey composition={composition} />);
    const band = container.querySelectorAll(
      ".recharts-sankey-links > .recharts-layer",
    )[0];
    expect(band).toBeTruthy();
    fireEvent.mouseEnter(band);

    expect(tooltipText(container)).toContain(`${LONG} → Household`);
  });

  it("names the second band from the household to spending", () => {
    const { container } = render(<CashFlowSankey composition={composition} />);
    const band = container.querySelectorAll(
      ".recharts-sankey-links > .recharts-layer",
    )[1];
    fireEvent.mouseEnter(band);

    expect(tooltipText(container)).toContain("Household → Spending");
  });
});
