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

// Each test mounts the whole shell, which is slow when the machine is busy
// with other work (a full parallel run); five seconds is too tight for it.
vi.setConfig({ testTimeout: 30_000 });

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { Dashboard } from "./Dashboard";

// Every way a projection can leave the figures on screen out of step with the
// plan the user sees: a recalculation in flight, one that failed, one that
// failed to save. The CSV, the printable report and the History CSV are each
// written from the projection, so each has to refuse while it is out of step
// (#275). The backend is the only thing stood in for.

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
const CANNOT_PROJECT = "can't be projected, so there is nothing to export";
const RECALCULATING = "being recalculated";
const REPLAY_REASON = "The replay failed.";
const REPLAYING = "This start year is being recalculated.";
const STALE_RATE = "from before the latest change";

/** Set by a test to make the next projections wait, so it can look at the
 * screen mid-recalculation. Cleared by `holdFigures`'s release. */
let hold: Promise<void> | null = null;
/** Set by a test to make saves fail while the figures are right. */
let diskFull = false;
/** Set by a test to make Monte Carlo runs wait, and to make them fail. */
let mcHold: Promise<void> | null = null;
let mcFails = false;
/** Set by a test to make a History replay wait, and to make it fail. */
let replayHold: Promise<void> | null = null;
let replayFails = false;

const refused = (plan: Plan) => plan.assumptions.inflation >= 1;

let onDisk: Plan;

beforeEach(() => {
  vi.resetAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  hold = null;
  diskFull = false;
  mcHold = null;
  mcFails = false;
  replayHold = null;
  replayFails = false;
  onDisk = { ...demo.plan, id: "base", name: "Base plan" };

  vi.mocked(api.listPlans).mockImplementation(async () => [
    planSummary(onDisk.id, onDisk.name),
  ]);
  vi.mocked(api.loadPlan).mockImplementation(async () => onDisk);
  vi.mocked(api.loadPlanNamed).mockImplementation(async () => onDisk);
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    if (refused(plan)) throw REASON;
    if (diskFull) throw "The disk is full.";
    onDisk = plan;
    return NO_EFFECTS;
  });
  vi.mocked(api.runProjection).mockImplementation(async (plan) => {
    await hold;
    if (refused(plan)) throw REASON;
    // A new object each time, as the engine returns: History keys its replay
    // on the projection's identity.
    return { ...demo.projection };
  });
  vi.mocked(api.runProjections).mockImplementation(async (plans) =>
    plans.map((p) => (refused(p) ? { Err: REASON } : { Ok: demo.projection })),
  );
  vi.mocked(api.runMonteCarlos).mockImplementation(async (plans) => {
    await mcHold;
    return plans.map((p) =>
      refused(p) || mcFails ? { Err: REASON } : { Ok: demo.monte_carlo },
    );
  });
  // Called only if a run is still going when it is stopped, so only on a
  // slow machine.
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.runBacktest).mockResolvedValue(demo.backtest);
  vi.mocked(api.runBacktestCohort).mockImplementation(async () => {
    await replayHold;
    if (replayFails) throw REPLAY_REASON;
    return demo.cohort;
  });
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.listIgnoredFiles).mockResolvedValue([]);
  vi.mocked(api.listUnreadableFiles).mockResolvedValue([]);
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
  vi.mocked(api.exportTextFile).mockResolvedValue("/exports/base-plan.csv");
  vi.mocked(api.exportReportPdf).mockResolvedValue("/exports/base-plan.pdf");
});

/** Makes every projection from now on wait. The returned function lets them
 * through. */
function holdFigures(): () => void {
  let release = () => {};
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    hold = null;
    release();
  };
}

/** Makes every Monte Carlo run from now on wait, as `holdFigures` does for
 * projections. */
function holdMonteCarlo(): () => void {
  let release = () => {};
  mcHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    mcHold = null;
    release();
  };
}

/** Makes every History replay from now on wait. */
function holdReplay(): () => void {
  let release = () => {};
  replayHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    replayHold = null;
    release();
  };
}

async function launch() {
  render(<Dashboard />);
  await act(() => usePlanStore.getState().init());
  await waitFor(() => expect(usePlanStore.getState().projection).not.toBeNull());
  await waitFor(() => expect(usePlanStore.getState().monteCarlo).not.toBeNull());
}

const user = userEvent.setup();
const goTo = (name: string) => user.click(screen.getByRole("button", { name }));
const menu = () => screen.getByRole("dialog", { name: "Report & export" });
const csvButton = () => within(menu()).getByRole("button", { name: "Export CSV…" });
const reportButton = () =>
  within(menu()).getByRole("button", { name: "Open printable report" });
const printable = () => screen.getByRole("dialog", { name: "Printable report" });
const savePdf = () => screen.queryByRole("button", { name: "Save as PDF…" });

/** An edit that moves a number, as the Inputs screen makes it. */
const setInflation = (value: number) =>
  act(() =>
    usePlanStore.getState().updatePlan((d) => {
      d.assumptions.inflation = value;
    }),
  );

const projecting = () => usePlanStore.getState().projecting;

describe("exports while the figures are being recalculated", () => {
  it("blocks the CSV and the report while a recalculation runs, and frees them when it succeeds", async () => {
    await launch();
    const release = holdFigures();
    setInflation(0.04);
    await waitFor(() => expect(projecting()).toBe(true));

    await goTo("Report");
    expect(csvButton()).toBeDisabled();
    expect(reportButton()).toBeDisabled();
    expect(menu()).toHaveTextContent(RECALCULATING);

    await act(async () => release());
    await waitFor(() => expect(csvButton()).toBeEnabled());
    expect(reportButton()).toBeEnabled();
  });

  it("blocks the CSV and the report after a failed recalculation, and says why", async () => {
    await launch();
    setInflation(BAD_INFLATION);
    await waitFor(() => expect(usePlanStore.getState().projectionError).not.toBeNull());

    await goTo("Report");
    expect(csvButton()).toBeDisabled();
    expect(reportButton()).toBeDisabled();
    expect(menu()).toHaveTextContent(CANNOT_PROJECT);
  });

  it("stops a report that is already open from saving old figures while an edit runs", async () => {
    await launch();
    await goTo("Report");
    await user.click(reportButton());
    expect(savePdf()).toBeEnabled();

    const release = holdFigures();
    setInflation(0.04);
    await waitFor(() => expect(projecting()).toBe(true));

    expect(savePdf()).toBeNull();
    expect(printable()).toHaveTextContent(RECALCULATING);
    expect(printable()).not.toHaveTextContent("Headline");

    await act(async () => release());
    await waitFor(() => expect(savePdf()).toBeEnabled());
    expect(api.exportReportPdf).not.toHaveBeenCalled();
  });

  it("leaves an open report with no figures and no save when an edit fails", async () => {
    await launch();
    await goTo("Report");
    await user.click(reportButton());

    setInflation(BAD_INFLATION);
    await waitFor(() => expect(usePlanStore.getState().projectionError).not.toBeNull());

    expect(savePdf()).toBeNull();
    expect(printable()).toHaveTextContent(CANNOT_PROJECT);
    expect(printable()).not.toHaveTextContent("Headline");
    expect(api.exportReportPdf).not.toHaveBeenCalled();
  });

  it("blocks the History ledger CSV while a recalculation runs", async () => {
    await launch();
    await goTo("History");
    const ledgerCsv = () => screen.getByRole("button", { name: "Export CSV" });
    await waitFor(() => expect(ledgerCsv()).toBeEnabled());

    const release = holdFigures();
    setInflation(0.04);
    await waitFor(() => expect(projecting()).toBe(true));
    expect(ledgerCsv()).toBeDisabled();

    await act(async () => release());
    await waitFor(() => expect(ledgerCsv()).toBeEnabled());
    expect(api.exportTextFile).not.toHaveBeenCalled();
  });
});

describe("exports that a failed save or a change of name or basis must not block", () => {
  it("still exports when the figures are right but the save failed", async () => {
    await launch();
    diskFull = true;
    setInflation(0.04);
    await waitFor(() => expect(usePlanStore.getState().saveState).toBe("failed"));

    await goTo("Report");
    expect(csvButton()).toBeEnabled();
    await user.click(csvButton());
    await waitFor(() => expect(api.exportTextFile).toHaveBeenCalledTimes(1));
  });

  it.each([
    [
      "a rename",
      () =>
        act(() =>
          usePlanStore.getState().updatePlan((d) => {
            d.name = "Renamed plan";
          }),
        ),
    ],
    [
      "a switch to today's dollars",
      () => act(() => usePlanStore.getState().setRealDollars(true)),
    ],
  ])("does not block the CSV after %s", async (_, change) => {
    await launch();
    change();
    expect(projecting()).toBe(false);

    await goTo("Report");
    expect(csvButton()).toBeEnabled();
    expect(reportButton()).toBeEnabled();
    await waitFor(() => expect(usePlanStore.getState().saveState).toBe("saved"));
    expect(csvButton()).toBeEnabled();
    expect(menu()).not.toHaveTextContent(CANNOT_PROJECT);
  });
});

describe("the report's success rate while Monte Carlo reruns", () => {
  it("marks the rate stale while a rerun is in flight, in the header the PDF prints, and clears it when the run lands", async () => {
    await launch();
    await goTo("Report");
    await user.click(reportButton());
    expect(printable()).not.toHaveTextContent(STALE_RATE);

    const release = holdMonteCarlo();
    setInflation(0.04);
    await waitFor(() => expect(usePlanStore.getState().monteCarloRun).not.toBeNull());
    expect(document.querySelector(".report-header")).toHaveTextContent(STALE_RATE);

    await act(async () => release());
    await waitFor(() => expect(usePlanStore.getState().monteCarloRun).toBeNull());
    expect(printable()).not.toHaveTextContent(STALE_RATE);
  });

  it("drops the mark when the rerun fails, as there is no rate left to claim", async () => {
    await launch();
    await goTo("Report");
    await user.click(reportButton());

    mcFails = true;
    setInflation(0.04);
    await waitFor(() => expect(usePlanStore.getState().monteCarlo).toBeNull());
    expect(printable()).not.toHaveTextContent(STALE_RATE);
  });

  it("keeps the mark on an edit above the auto-run limit, where nothing reruns", async () => {
    await launch();
    usePlanStore.setState({ monteCarloPaths: 20_000 });
    await goTo("Report");
    await user.click(reportButton());

    setInflation(0.04);
    await waitFor(() => expect(projecting()).toBe(false));
    expect(usePlanStore.getState().monteCarloStale).toBe(true);
    expect(usePlanStore.getState().monteCarloRun).toBeNull();
    expect(printable()).toHaveTextContent(STALE_RATE);
  });
});

describe("History's CSV while its start year is replayed again", () => {
  const ledgerCsv = () => screen.getByRole("button", { name: "Export CSV" });
  const ledger = () => document.querySelector(".cohort-ledger") as HTMLElement;

  it("blocks the CSV while the start year is replayed again", async () => {
    await launch();
    await goTo("History");
    await waitFor(() => expect(ledgerCsv()).toBeEnabled());

    const release = holdReplay();
    setInflation(0.04);
    // The projection lands first, then its start year is replayed again. The
    // CSV must stay blocked for that replay, with its own reason.
    await waitFor(() => expect(projecting()).toBe(false));
    await waitFor(() => expect(ledgerCsv()).toBeDisabled());
    expect(ledger()).toHaveTextContent(REPLAYING);

    await act(async () => release());
    await waitFor(() => expect(ledgerCsv()).toBeEnabled());
  });

  it("blocks the CSV once the replay fails, and after a rename too", async () => {
    await launch();
    await goTo("History");
    await waitFor(() => expect(ledgerCsv()).toBeEnabled());

    replayFails = true;
    setInflation(0.04);
    // Wait for the replay's failure itself: until it lands, the store's
    // recalculation reason is what blocks the CSV.
    await waitFor(() => expect(projecting()).toBe(false));
    await waitFor(() => expect(ledger()).toHaveTextContent("couldn't be replayed"));
    expect(ledgerCsv()).toBeDisabled();

    act(() =>
      usePlanStore.getState().updatePlan((d) => {
        d.name = "Renamed plan";
      }),
    );
    expect(ledgerCsv()).toBeDisabled();
    expect(api.exportTextFile).not.toHaveBeenCalled();
  });
});
