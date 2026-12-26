import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../../fixtures/demo/screens/demo-base.json";
import { NO_EFFECTS, planSummary, taxFigures } from "../../test/fixtures";
import type { BacktestResult } from "../../types/generated/BacktestResult";
import type { CohortDetail } from "../../types/generated/CohortDetail";
import type { MonteCarloResult } from "../../types/generated/MonteCarloResult";
import type { Plan } from "../../types/generated/Plan";
import type { Presets } from "../../types/generated/Presets";
import type { Projection } from "../../types/generated/Projection";

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { Dashboard } from "./Dashboard";

// A scenario that loads but can't project (#246), from the user's side: the
// whole shell, with only the backend stood in for. "Base plan" projects;
// "Broken" is refused until its inflation is put right, which is what the
// backend does with a plan that fails `validate`, for a save as well.

const demo = demoBaseJson as unknown as {
  plan: Plan;
  projection: Projection;
  monte_carlo: MonteCarloResult;
  backtest: BacktestResult;
  cohort: CohortDetail;
  presets: Presets;
};
const REASON = "Inflation has to be under 100%.";
const BAD_INFLATION = 5;

let disk: Map<string, Plan>;
/** The scenario the next launch opens. */
let recorded: string;

const refused = (plan: Plan) => plan.assumptions.inflation >= 1;

beforeEach(() => {
  vi.resetAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  disk = new Map([
    ["base", { ...demo.plan, id: "base", name: "Base plan" }],
    [
      "broken",
      {
        ...demo.plan,
        id: "broken",
        name: "Broken",
        assumptions: { ...demo.plan.assumptions, inflation: BAD_INFLATION },
      },
    ],
  ]);
  recorded = "base";

  vi.mocked(api.listPlans).mockImplementation(async () =>
    [...disk.values()].map((p) => planSummary(p.id, p.name)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => disk.get(recorded) ?? null);
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => disk.get(id) as Plan);
  vi.mocked(api.setActivePlan).mockImplementation(async (id) => {
    recorded = id;
  });
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    if (refused(plan)) throw REASON;
    disk.set(plan.id, plan);
    return NO_EFFECTS;
  });
  vi.mocked(api.runProjection).mockImplementation(async (plan) => {
    if (refused(plan)) throw REASON;
    return demo.projection;
  });
  vi.mocked(api.runProjections).mockImplementation(async (plans) =>
    plans.map((p) => (refused(p) ? { Err: REASON } : { Ok: demo.projection })),
  );
  vi.mocked(api.runMonteCarlos).mockImplementation(async (plans) =>
    plans.map((p) => (refused(p) ? { Err: REASON } : { Ok: demo.monte_carlo })),
  );
  // Called only if a run is still going when it is stopped, so only on a
  // slow machine.
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.runBacktest).mockResolvedValue(demo.backtest);
  vi.mocked(api.runBacktestCohort).mockResolvedValue(demo.cohort);
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.listIgnoredFiles).mockResolvedValue([]);
  vi.mocked(api.listSnapshots).mockResolvedValue([]);
  vi.mocked(api.getPresets).mockResolvedValue(demo.presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });
  vi.mocked(api.getStorageInfo).mockResolvedValue({
    missing: false,
    effective_dir: "/plans",
    default_dir: "/plans",
    is_default: true,
  });
  vi.mocked(api.getTaxFigures).mockResolvedValue({
    path: "/plans/tax-figures.yaml",
    figures: taxFigures(),
    built_in: taxFigures(),
    error: null,
  });
});

async function launch() {
  render(<Dashboard />);
  await act(() => usePlanStore.getState().init());
}

const user = userEvent.setup();
// Looked for in the rail alone. Searching a whole screen for a button by name
// computes every button's name and visibility, which over Inputs took longer
// than everything else in the slowest test here.
const goTo = (name: string) =>
  user.click(
    within(screen.getByRole("navigation", { name: "Screens" })).getByRole("button", {
      name,
    }),
  );
const switcher = () => screen.getByRole("combobox", { name: "Switch scenario" });
const content = () => document.querySelector(".content") as HTMLElement;
/** Any dollar figure, or the Monte Carlo rate's margin. */
const FIGURE = /\$\d|±/;

describe("switching to a scenario that can't project", () => {
  it.each(["Plan", "Cash flow", "Growth", "History", "What-if"])(
    "shows no figures of the one before on %s, while it waits or after",
    async (destination) => {
      await launch();
      await goTo(destination);
      await waitFor(() => expect(content()).toHaveTextContent(FIGURE));

      // What-if asks for a projection of its own, hence more than one.
      const waiting: (() => void)[] = [];
      vi.mocked(api.runProjection).mockImplementation(
        () => new Promise((_, reject) => waiting.push(() => reject(REASON))),
      );
      await user.selectOptions(switcher(), "broken");
      expect(screen.getByRole("textbox", { name: "Scenario name" })).toHaveValue(
        "Broken",
      );
      expect(content()).not.toHaveTextContent(FIGURE);

      await act(async () => {
        for (const refuse of waiting) refuse();
      });
      expect(content()).not.toHaveTextContent(FIGURE);
      expect(content()).toHaveTextContent("No figures to show for “Broken”");
      expect(screen.getByRole("alert")).toHaveTextContent(REASON);
    },
  );

  it("offers no report and no CSV", async () => {
    await launch();
    await user.selectOptions(switcher(), "broken");
    await goTo("Report");

    const menu = screen.getByRole("dialog", { name: "Report & export" });
    expect(within(menu).getByRole("button", { name: "Export CSV…" })).toBeDisabled();
    expect(
      within(menu).getByRole("button", { name: "Open printable report" }),
    ).toBeDisabled();
    expect(menu).toHaveTextContent("can't be projected, so there is nothing to export");
  });

  it("compares the others, without measuring them against it", async () => {
    await launch();
    await user.selectOptions(switcher(), "broken");
    await goTo("Scenarios");

    const row = (await screen.findByRole("cell", { name: "Base plan" })).closest("tr");
    const cells = within(row as HTMLElement).getAllByRole("cell");
    expect(cells[1]).toHaveTextContent(FIGURE);
    expect(cells[2]).toHaveTextContent(/^—$/);
    // The reason is on screen once, in the shell's banner.
    expect(content()).toHaveTextContent("Broken is the base, but it can't be projected");
    expect(screen.getAllByText(new RegExp(REASON))).toHaveLength(1);
  });

  it("shows the next scenario's figures after leaving it", async () => {
    await launch();
    await user.selectOptions(switcher(), "broken");
    await user.selectOptions(switcher(), "base");

    expect(await screen.findByRole("region", { name: "Projection" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("launching into a scenario that can't project", () => {
  beforeEach(async () => {
    recorded = "broken";
    await launch();
  });

  it("says why, and lets the user switch", async () => {
    expect(screen.getByRole("alert")).toHaveTextContent(REASON);

    await user.selectOptions(switcher(), "base");
    expect(await screen.findByRole("region", { name: "Projection" })).toBeInTheDocument();
  });

  // Three whole screens rendered and a save waited for: about a second alone,
  // and several times that on a machine busy with other work.
  it("lets the user fix it under Inputs, and then shows its figures", {
    timeout: 15_000,
  }, async () => {
    await user.click(screen.getByRole("button", { name: "Open Inputs" }));
    expect(screen.getByRole("tablist", { name: "Inputs sections" })).toBeInTheDocument();
    // Still in sight of whoever is fixing it.
    expect(screen.getByRole("alert")).toHaveTextContent(REASON);

    await user.click(screen.getByRole("tab", { name: /Assumptions/ }));
    const inflation = screen.getByRole("spinbutton", { name: /^Inflation/ });
    await user.clear(inflation);
    await user.type(inflation, "3");
    await user.tab();

    await waitFor(() => expect(disk.get("broken")?.assumptions.inflation).toBe(0.03));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    await goTo("Plan");
    // The projection itself: Inputs shows dollar figures of its own.
    expect(
      within(content()).getByRole("region", { name: "Projection" }),
    ).toHaveTextContent(FIGURE);
  });

  it("opens Settings", async () => {
    await goTo("Settings");
    const settings = screen.getByRole("dialog", { name: "Settings" });
    expect(
      await within(settings).findByRole("button", { name: "Change location…" }),
    ).toBeEnabled();
  });

  it("opens Scenarios and Update balances", async () => {
    await goTo("Scenarios");
    expect(screen.getByRole("region", { name: "Scenarios" })).toBeInTheDocument();
    await goTo("Update balances");
    expect(content()).toHaveTextContent("Reading the household…");
  });
});

describe("editing the open scenario", () => {
  const setInflation = (rate: number) =>
    act(() =>
      usePlanStore.getState().updatePlan((draft) => {
        draft.assumptions.inflation = rate;
      }),
    );

  it("keeps its figures up until the next ones arrive", async () => {
    await launch();
    setInflation(0.04);
    expect(usePlanStore.getState().projecting).toBe(true);
    expect(content()).toHaveTextContent(FIGURE);
  });

  it("takes them down once the edit turns out not to project", async () => {
    await launch();
    setInflation(BAD_INFLATION);
    expect(content()).toHaveTextContent(FIGURE);

    await waitFor(() => expect(content()).not.toHaveTextContent(FIGURE));
    // One message, though the save was refused for the same reason.
    expect(screen.getByRole("alert")).toHaveTextContent("can't be projected or saved");
    expect(screen.getByRole("alert")).toHaveTextContent(REASON);
  });

  it("keeps saying why while the next edit is tried", async () => {
    recorded = "broken";
    await launch();
    setInflation(6);
    expect(usePlanStore.getState().projecting).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent(REASON);
  });
});

describe("what the app opens to with no plan", () => {
  const failLoading = () => {
    vi.mocked(api.listPlans).mockRejectedValue("The plans folder can't be read.");
  };

  it("is the welcome screen on a first launch", async () => {
    disk.clear();
    await launch();
    expect(screen.getByRole("heading", { name: "Start your plan" })).toBeInTheDocument();
  });

  it("is a screen of its own when loading failed, and it can try again", async () => {
    failLoading();
    await launch();
    expect(
      screen.getByRole("heading", { name: "Your plans couldn't be opened" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The plans folder can't be read");
    expect(screen.queryByText("Start your plan")).not.toBeInTheDocument();

    vi.mocked(api.listPlans).mockResolvedValue([planSummary("base", "Base plan")]);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "Projection" })).toBeInTheDocument();
  });

  it("reaches another folder through Settings when loading failed", async () => {
    failLoading();
    await launch();
    vi.mocked(api.chooseStorageDir).mockResolvedValue("/other");
    vi.mocked(api.setStorageDir).mockImplementation(async () => {
      vi.mocked(api.listPlans).mockResolvedValue([planSummary("base", "Base plan")]);
      return "opened_existing";
    });

    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    await user.click(await screen.findByRole("button", { name: "Change location…" }));

    expect(await screen.findByRole("region", { name: "Projection" })).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Your plans couldn't be opened" }),
    ).not.toBeInTheDocument();
  });
});
