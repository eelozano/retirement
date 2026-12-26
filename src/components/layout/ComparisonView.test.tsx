import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { planSummary } from "../../test/fixtures";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";

// api.ts is the seam between this screen and Tauri IPC, so these tests cover
// the screen's own ordering against the backend's single run slot.
vi.mock("../../lib/api", () => ({
  loadPlanNamed: vi.fn(),
  runProjections: vi.fn(),
  runMonteCarlos: vi.fn(),
  cancelMonteCarlo: vi.fn(),
}));

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { ComparisonView } from "./ComparisonView";

const base = {
  id: "base-plan",
  name: "Base plan",
  people: [],
  sim_config: { start: { year: 2026, month: 1 } },
} as unknown as Plan;
const other = { ...base, id: "other-plan", name: "Other plan" } as Plan;

const projection: Projection = { snapshots: [], warnings: [], streams: [], one_time: [] };
const limits = { min_paths: 100, max_paths: 100_000, auto_run_max_paths: 10_000 };
const planRun = { runId: 1, completed: 0, total: 1000 };

/** Lets the screen's projection effect and whatever follows it resolve. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.mocked(api.loadPlanNamed).mockResolvedValue(other);
  vi.mocked(api.runProjections).mockResolvedValue([
    { Ok: projection },
    { Ok: projection },
  ]);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  usePlanStore.setState({
    plan: base,
    projection,
    monteCarlo: null,
    monteCarloStale: false,
    monteCarloRun: null,
    monteCarloPaths: 1000,
    monteCarloLimits: limits,
    monteCarloSeed: 1,
    scenarios: [
      planSummary("base-plan", "Base plan"),
      planSummary("other-plan", "Other plan"),
    ],
    realDollars: false,
    error: null,
  });
});

describe("the Monte Carlo batch", () => {
  it("starts on its own when the batch is small", async () => {
    render(<ComparisonView />);
    await settle();

    expect(api.runMonteCarlos).toHaveBeenCalledTimes(1);
    const [plans, config] = vi.mocked(api.runMonteCarlos).mock.lastCall ?? [];
    expect(plans?.map((p) => p.id)).toEqual(["base-plan", "other-plan"]);
    expect(config).toEqual({ n_paths: 1000, seed: 1 });
  });

  it("waits for Run when paths times scenarios is over the threshold", async () => {
    usePlanStore.setState({ monteCarloPaths: 6000 });
    render(<ComparisonView />);
    await settle();

    expect(api.runMonteCarlos).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await settle();

    expect(api.runMonteCarlos).toHaveBeenCalledTimes(1);
  });

  it("turns Run into Cancel on the same button, which keeps the keyboard", async () => {
    vi.mocked(api.runMonteCarlos).mockReturnValue(new Promise(() => {}));
    usePlanStore.setState({ monteCarloPaths: 6000 });
    render(<ComparisonView />);
    await settle();
    expect(screen.getByText("12,000 paths across 2 scenarios.")).toBeInTheDocument();

    const run = screen.getByRole("button", { name: "Run" });
    run.focus();
    fireEvent.click(run);
    await settle();

    expect(screen.getByRole("progressbar")).toHaveTextContent("0 of 12,000 paths");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toBe(run);
    expect(cancel).toHaveFocus();

    fireEvent.click(cancel);
    expect(api.cancelMonteCarlo).toHaveBeenCalledTimes(1);
  });

  it("leaves the Plan screen's run alone, and starts once its slot frees", async () => {
    usePlanStore.setState({ monteCarloRun: planRun });
    render(<ComparisonView />);
    await settle();

    expect(api.runMonteCarlos).not.toHaveBeenCalled();

    await act(async () => {
      usePlanStore.setState({ monteCarloRun: null });
    });
    await settle();

    expect(api.runMonteCarlos).toHaveBeenCalledTimes(1);
  });

  it("disables Run while the Plan screen's run holds the slot", async () => {
    usePlanStore.setState({ monteCarloPaths: 6000, monteCarloRun: null });
    render(<ComparisonView />);
    await settle();
    expect(screen.getByRole("button", { name: "Run" })).toBeEnabled();

    await act(async () => {
      usePlanStore.setState({ monteCarloRun: planRun });
    });

    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
  });

  it("clears its progress when a Plan run takes over mid-batch", async () => {
    vi.mocked(api.runMonteCarlos).mockReturnValue(new Promise(() => {}));
    render(<ComparisonView />);
    await settle();
    expect(screen.getByRole("progressbar")).toBeTruthy();

    await act(async () => {
      usePlanStore.setState({ monteCarloRun: planRun });
    });

    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("cancels the batch on leaving the screen", async () => {
    vi.mocked(api.runMonteCarlos).mockReturnValue(new Promise(() => {}));
    const { unmount } = render(<ComparisonView />);
    await settle();
    const runId = vi.mocked(api.runMonteCarlos).mock.lastCall?.[2];

    unmount();

    expect(api.cancelMonteCarlo).toHaveBeenCalledWith(runId);
  });
});

/** The names offered in the picker, in order. */
function offered(): string[] {
  return screen
    .queryAllByRole("checkbox")
    .map((box) => box.closest("label")?.textContent ?? "")
    .filter((label) => !label.includes("percentile"));
}

/** The checkbox of one scenario in the picker. */
const tick = (name: string) => screen.getByRole("checkbox", { name });

describe("scenarios of one household (#266)", () => {
  const mine = [
    planSummary("base-plan", "Base plan"),
    planSummary("other-plan", "Other plan"),
    planSummary("third-plan", "Third plan"),
  ];
  const theirs = [
    planSummary("their-base", "Their base", { household_id: "theirs" }),
    planSummary("their-other", "Their other", { household_id: "theirs" }),
  ];
  const named = (id: string) => ({
    ...base,
    id,
    name: [...mine, ...theirs].find((s) => s.id === id)?.name ?? id,
  });

  beforeEach(() => {
    vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => named(id));
    vi.mocked(api.runProjections).mockImplementation(async (plans) =>
      plans.map(() => ({ Ok: projection })),
    );
    usePlanStore.setState({ scenarios: [...mine, ...theirs] });
  });

  const lastProjected = () =>
    vi.mocked(api.runProjections).mock.lastCall?.[0].map((p) => p.id);

  it("lists and selects only the open scenario's household", async () => {
    render(<ComparisonView />);
    await settle();

    expect(offered()).toEqual(["Base plan", "Other plan", "Third plan"]);
    expect(lastProjected()).toEqual(["base-plan", "other-plan", "third-plan"]);
    expect(screen.queryByText("Their base")).toBeNull();
  });

  it("starts again from the household switched to", async () => {
    render(<ComparisonView />);
    await settle();
    fireEvent.click(tick("Third plan"));
    await settle();

    await act(async () => {
      usePlanStore.setState({ plan: named("their-base") });
    });
    await settle();

    expect(offered()).toEqual(["Their base", "Their other"]);
    expect(tick("Their other")).toBeChecked();
    expect(lastProjected()).toEqual(["their-base", "their-other"]);
    expect(screen.queryByRole("cell", { name: /Other plan/ })).toBeNull();
  });

  it("never shows another household's rows while the new ones load", async () => {
    render(<ComparisonView />);
    await settle();
    expect(screen.getByRole("cell", { name: /Other plan/ })).toBeTruthy();

    vi.mocked(api.runProjections).mockReturnValue(new Promise(() => {}));
    await act(async () => {
      usePlanStore.setState({ plan: named("their-base") });
    });

    expect(screen.queryByRole("cell", { name: /Other plan/ })).toBeNull();
    expect(screen.queryByRole("cell", { name: /Third plan/ })).toBeNull();
  });

  it("keeps the rest of the selection when a selected scenario is deleted", async () => {
    render(<ComparisonView />);
    await settle();
    fireEvent.click(tick("Third plan"));
    await settle();

    await act(async () => {
      usePlanStore.setState({ scenarios: [mine[0], mine[2], ...theirs] });
    });
    await settle();

    expect(offered()).toEqual(["Base plan", "Third plan"]);
    expect(tick("Third plan")).not.toBeChecked();
  });

  it("keeps the selection while the open scenario is being deleted", async () => {
    render(<ComparisonView />);
    await settle();
    fireEvent.click(tick("Other plan"));
    await settle();

    // The store lists what is left first, and opens the next one after.
    await act(async () => {
      usePlanStore.setState({ scenarios: [mine[1], mine[2], ...theirs] });
    });
    await settle();
    await act(async () => {
      usePlanStore.setState({ plan: named("other-plan") });
    });
    await settle();

    expect(tick("Third plan")).toBeChecked();
    expect(offered()).toEqual(["Other plan", "Third plan"]);
  });

  it("isn't there while the only scenario of a household is deleted", async () => {
    usePlanStore.setState({ scenarios: [...mine, theirs[0]] });
    const { container } = render(<ComparisonView />);
    await settle();
    await act(async () => {
      usePlanStore.setState({ plan: named("their-base") });
    });
    await settle();
    expect(container).toBeEmptyDOMElement();
    vi.mocked(api.runProjections).mockClear();

    // The store lists what is left first, and opens the next one after.
    await act(async () => {
      usePlanStore.setState({ scenarios: mine });
    });
    await settle();

    expect(container).toBeEmptyDOMElement();
    expect(api.runProjections).not.toHaveBeenCalled();
  });

  it("isn't there for a household with one scenario", async () => {
    usePlanStore.setState({ scenarios: [mine[0], ...theirs] });
    const { container } = render(<ComparisonView />);
    await settle();

    expect(container).toBeEmptyDOMElement();
    expect(api.runProjections).not.toHaveBeenCalled();
    expect(api.runMonteCarlos).not.toHaveBeenCalled();
  });
});

describe("the dollar basis (#309)", () => {
  const besideTitle = () =>
    screen.getByRole("heading", { name: "Compare scenarios" }).parentElement;

  it("is named beside the title, and follows the switch", async () => {
    render(<ComparisonView />);
    await settle();
    expect(besideTitle()).toHaveTextContent("nominal dollars");

    await act(async () => {
      usePlanStore.setState({ realDollars: true });
    });
    expect(besideTitle()).toHaveTextContent("today's dollars · deflated");
    expect(besideTitle()).not.toHaveTextContent("nominal");
  });
});
