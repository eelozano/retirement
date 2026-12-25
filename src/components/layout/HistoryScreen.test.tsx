import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { currencyCompact, successPercent } from "../../lib/format";
import type { BacktestResult } from "../../types/generated/BacktestResult";
import type { CohortDetail } from "../../types/generated/CohortDetail";
import type { CohortSummary } from "../../types/generated/CohortSummary";
import type { Plan } from "../../types/generated/Plan";
import type { Projection } from "../../types/generated/Projection";
import { successMargin } from "../charts/planData";

vi.mock("../../lib/api", () => ({
  runBacktest: vi.fn(),
  runBacktestCohort: vi.fn(),
  exportTextFile: vi.fn(),
  cancelMonteCarlo: vi.fn().mockResolvedValue(undefined),
}));

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { HistoryScreen } from "./HistoryScreen";

const rates = (r: number) => ({
  very_aggressive: r,
  aggressive: r,
  moderate: r,
  conservative: r,
  very_conservative: r,
});

const plan = {
  id: "base-plan",
  name: "Base plan",
  people: [
    {
      id: "p1",
      name: "Alex",
      birth: { year: 1966, month: 1 },
      retirement: { year: 2026, month: 1 },
      life_expectancy_age: 90,
    },
  ],
  accounts: [
    {
      id: "a",
      owner: "p1",
      kind: "Roth",
      name: "Roth",
      balance: 1_000_000,
      allocation: "Aggressive",
    },
  ],
  streams: [],
  social_security: [],
  assumptions: {
    inflation: 0.03,
    strategy_returns: rates(0.0635),
    strategy_volatility: rates(0.11),
  },
  sim_config: { start: { year: 2026, month: 1 }, display_real_dollars: true },
} as unknown as Plan;

const projection: Projection = { snapshots: [], warnings: [], streams: [], one_time: [] };

function cohort(
  start_year: number,
  overrides: Partial<CohortSummary> = {},
): CohortSummary {
  return {
    start_year,
    status: "Succeeded",
    periods_covered: 2,
    depleted_period: null,
    net_worth_real: [1, 1],
    end_net_worth_real: 1_500_000,
    min_net_worth_real: 1,
    ...overrides,
  };
}

const result: BacktestResult = {
  data_first_year: 1965,
  data_last_year: 1968,
  n_periods: 2,
  cohorts: [
    cohort(1965),
    cohort(1966, { status: "Depleted", depleted_period: 1, end_net_worth_real: 0 }),
    cohort(1967, { end_net_worth_real: 2_000_000 }),
    cohort(1968, { status: "InProgress", periods_covered: 1 }),
  ],
  succeeded: 2,
  depleted: 1,
  in_progress: 1,
  success_rate: 2 / 3,
  historical_real_return: rates(0.064),
};

function detail(start_year: number): CohortDetail {
  return {
    start_year,
    status: start_year === 1966 ? "Depleted" : "Succeeded",
    periods_covered: 1,
    depleted_period: null,
    projection: {
      snapshots: [
        {
          period: 0,
          period_start: { year: 2026, month: 1 },
          balances: { a: 900_000 },
          income: 0,
          expenses: 50_000,
          taxes: 0,
          contributions: 0,
          employer_match: 0,
          one_time_contributions: 0,
          required_distributions: 0,
          surplus: 0,
          withdrawals: { a: 50_000 },
          growth: -50_000,
          magi: 0,
          net_worth: 900_000,
          income_by_stream: {},
          expenses_by_stream: {},
          withdrawal_taxes: 0,
          early_withdrawal_penalty: 0,
          drawdown_phase: null,
          contributions_by_account: {},
          deflator: 1,
          deflator_end: 1.03,
        },
      ],
      warnings: [],
      streams: [],
      one_time: [],
    },
    market: [
      {
        historical_year: start_year,
        stocks: -0.1,
        bonds: 0.02,
        inflation: 0.034,
        strategy_returns: rates(-0.076),
      },
    ],
  };
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.runBacktest).mockResolvedValue(result);
  vi.mocked(api.runBacktestCohort).mockImplementation(async (_plan, year) =>
    detail(year),
  );
  usePlanStore.setState({
    plan,
    projection,
    presets: { strategy_stock_share: { ...rates(0.6), aggressive: 0.8 } } as never,
    monteCarlo: { success_rate: 0.41, n_paths: 5000 } as never,
    monteCarloStale: false,
    realDollars: true,
  });
});

describe("the History screen", () => {
  it("never shows another scenario's replay while its own runs (#246)", async () => {
    render(<HistoryScreen />);
    await settle();
    expect(screen.getByText("66.7%")).toBeTruthy();

    vi.mocked(api.runBacktest).mockReturnValue(new Promise(() => {}));
    act(() =>
      usePlanStore.setState({
        plan: { ...plan, id: "other-plan" },
        projection: { ...projection },
      }),
    );
    expect(screen.queryByText("66.7%")).toBeNull();
    expect(screen.getByText(/Replaying your plan/)).toBeTruthy();
  });

  it("keeps its own replay up while an edit is replayed", async () => {
    render(<HistoryScreen />);
    await settle();
    vi.mocked(api.runBacktest).mockReturnValue(new Promise(() => {}));
    act(() => usePlanStore.setState({ projection: { ...projection } }));
    expect(screen.getByText("66.7%")).toBeTruthy();
  });

  it("leads with the decided rate and says what it leaves out", async () => {
    render(<HistoryScreen />);
    await settle();
    expect(screen.getByText("66.7%")).toBeTruthy();
    expect(screen.getByText("1 of 3 start years ran out")).toBeTruthy();
    expect(screen.getByText(/1 recent ones are still going/)).toBeTruthy();
  });

  it("shows Monte Carlo the way the Plan screen does, so 99.6% never reads as 100% (#276)", async () => {
    usePlanStore.setState({
      monteCarlo: { success_rate: 0.996, n_paths: 5000 } as never,
    });
    render(<HistoryScreen />);
    await settle();
    const planText = successPercent(0.996, successMargin(0.996, 5000));
    expect(planText).toBe("99.6%");
    expect(screen.getByText(`Monte Carlo: ${planText}`)).toBeTruthy();
    expect(screen.queryByText(/Monte Carlo: 100%/)).toBeNull();
  });

  it("does not round the historical rate up to 100% either (#276)", async () => {
    vi.mocked(api.runBacktest).mockResolvedValue({ ...result, success_rate: 0.996 });
    render(<HistoryScreen />);
    await settle();
    expect(screen.getByText("99.6%")).toBeTruthy();
    expect(screen.queryByText("100%")).toBeNull();
  });

  it("sets the two rates side by side, with what history paid against the plan", async () => {
    render(<HistoryScreen />);
    await settle();
    expect(screen.getByText("History: 66.7%")).toBeTruthy();
    expect(screen.getByText("Monte Carlo: 41%")).toBeTruthy();
    expect(screen.getByText(/the Aggressive mix \(80\/20\)/)).toBeTruthy();
    expect(screen.getByText("6.4%")).toBeTruthy();
  });

  it("opens the worst start year first, and another on request", async () => {
    render(<HistoryScreen />);
    await settle();
    expect(api.runBacktestCohort).toHaveBeenLastCalledWith(plan, 1966);
    expect(screen.getByRole("region", { name: "Starting in 1966" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next start year" }));
    await settle();
    expect(api.runBacktestCohort).toHaveBeenLastCalledWith(plan, 1967);
    expect(screen.getByRole("region", { name: "Starting in 1967" })).toBeTruthy();
  });

  it("says the headline tiles are in today's dollars with Nominal selected", async () => {
    usePlanStore.setState({ realDollars: false });
    render(<HistoryScreen />);
    await settle();
    const tiles = document.querySelectorAll(".tile-button-tile");
    expect(tiles).toHaveLength(3);
    // The worst start year here ran out, so its tile shows no dollar figure;
    // the other two end with one, and each must say which dollars.
    const withFigure = Array.from(tiles).filter((tile) =>
      tile.textContent?.includes("$"),
    );
    expect(withFigure).toHaveLength(2);
    for (const tile of withFigure) {
      expect(tile.textContent).toContain("today's dollars");
    }
  });

  it("shows the tile figures the same in both settings", async () => {
    const tileTexts = async (realDollars: boolean) => {
      usePlanStore.setState({ realDollars });
      const { unmount } = render(<HistoryScreen />);
      await settle();
      const texts = Array.from(document.querySelectorAll(".tile-button-tile")).map(
        (tile) => tile.textContent,
      );
      unmount();
      return texts;
    };
    const real = await tileTexts(true);
    const nominal = await tileTexts(false);
    expect(real).toHaveLength(3);
    expect(nominal).toEqual(real);
    expect(nominal[1]).toContain(currencyCompact(1_500_000));
  });

  it("shows each year's market figures in the ledger", async () => {
    render(<HistoryScreen />);
    await settle();
    const ledger = screen.getByRole("region", { name: "Starting in 1966" });
    expect(ledger.textContent).toContain("3.4%");
    expect(ledger.textContent).toContain("−10.0%");
  });
});

/** Holds each start year's replay until the test answers it, so answers can
 * land in any order. Call `replays` gives the requests in the order made. */
function deferReplays() {
  const replays: { year: number; answer: () => void; fail: (why: string) => void }[] = [];
  vi.mocked(api.runBacktestCohort).mockImplementation(
    (_plan, year) =>
      new Promise((resolve, reject) => {
        replays.push({
          year,
          answer: () => resolve(detail(year)),
          fail: (why) => reject(why),
        });
      }),
  );
  return replays;
}

const ledger = (year: number) =>
  screen.queryByRole("region", { name: `Starting in ${year}` });
const next = () => screen.getByRole("button", { name: "Next start year" });
const exportButton = () => screen.getByRole("button", { name: "Export CSV" });

/** History open on 1966, its ledger in. */
async function open1966() {
  const replays = deferReplays();
  render(<HistoryScreen />);
  await settle();
  replays[0]?.answer();
  await settle();
  return replays;
}

describe("changing the start year (#273)", () => {
  it("keeps the old ledger, dimmed and under its own year, until the new one arrives", async () => {
    const replays = await open1966();
    const card = ledger(1966);
    fireEvent.click(next());
    await settle();

    expect(ledger(1966)).toBe(card);
    expect(card).toHaveClass("refreshing");
    expect(card).toHaveTextContent("Still showing 1966 while 1967 is replayed");
    expect(ledger(1967)).toBeNull();
    expect(screen.queryByText(/Loading/)).toBeNull();
    expect(exportButton()).toBeDisabled();
    // The arrows step from the year picked, not the one still on screen.
    expect(next()).toHaveTextContent("1968 →");

    await act(async () => replays[1]?.answer());
    // The same element, so nothing was swapped out and the scroll stays put.
    expect(ledger(1967)).toBe(card);
    expect(card).not.toHaveClass("refreshing");
    expect(exportButton()).toBeEnabled();
    await act(async () => fireEvent.click(exportButton()));
    expect(vi.mocked(api.exportTextFile).mock.calls[0]?.[0]).toContain("-history-1967-");
  });

  it("shows the year picked last when answers arrive out of order", async () => {
    const replays = await open1966();
    fireEvent.click(next());
    await settle();
    fireEvent.click(next());
    await settle();

    await act(async () => replays[2]?.answer());
    expect(ledger(1968)).not.toBeNull();
    await act(async () => replays[1]?.answer());
    expect(ledger(1968)).not.toBeNull();
    expect(ledger(1967)).toBeNull();
    expect(exportButton()).toBeEnabled();
  });

  it("keeps the old ledger, says why and blocks the CSV when the new year fails", async () => {
    const replays = await open1966();
    fireEvent.click(next());
    await settle();
    await act(async () => replays[1]?.fail("The data ran out."));

    expect(ledger(1966)).toHaveClass("refreshing");
    expect(ledger(1966)).toHaveTextContent("1967 couldn't be replayed");
    expect(screen.getByRole("alert")).toHaveTextContent("The data ran out.");
    expect(exportButton()).toBeDisabled();

    fireEvent.click(next());
    await settle();
    await act(async () => replays[2]?.answer());
    expect(ledger(1968)).not.toHaveClass("refreshing");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops an answer for the plan as it was before an edit", async () => {
    const replays = await open1966();
    fireEvent.click(next());
    await settle();
    act(() => usePlanStore.setState({ projection: { ...projection } }));
    await settle();

    await act(async () => replays[1]?.answer());
    expect(ledger(1967)).toBeNull();
    expect(exportButton()).toBeDisabled();
    await act(async () => replays[2]?.answer());
    expect(ledger(1967)).not.toBeNull();
    expect(exportButton()).toBeEnabled();
  });

  it("never leaves another scenario's ledger on screen", async () => {
    const replays = await open1966();
    act(() =>
      usePlanStore.setState({
        plan: { ...plan, id: "other-plan" },
        projection: { ...projection },
      }),
    );
    await settle();
    expect(ledger(1966)).toBeNull();
    expect(screen.getByText("Loading 1966…")).toBeTruthy();
    await act(async () => replays[1]?.answer());
    expect(ledger(1966)).not.toBeNull();
  });
});

describe("a failed History export (#301)", () => {
  async function exportOnce() {
    await act(async () => fireEvent.click(exportButton()));
  }

  it("shows the reason and drops the earlier saved note", async () => {
    await open1966();
    vi.mocked(api.exportTextFile).mockResolvedValueOnce("/exports/a.csv");
    await exportOnce();
    expect(screen.getByText("Saved to /exports/a.csv")).toBeTruthy();

    vi.mocked(api.exportTextFile).mockRejectedValueOnce("Permission denied");
    await exportOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("Permission denied");
    expect(screen.queryByText(/Saved to/)).toBeNull();
  });

  it("says nothing when the dialog is cancelled, after an error too", async () => {
    await open1966();
    vi.mocked(api.exportTextFile).mockRejectedValueOnce("Disk full");
    await exportOnce();
    vi.mocked(api.exportTextFile).mockResolvedValueOnce(null);
    await exportOnce();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Saved to/)).toBeNull();
  });
});

describe("History's Monte Carlo figure while a rerun is in flight", () => {
  it("is marked as from before the latest change until the run lands", async () => {
    render(<HistoryScreen />);
    await settle();
    act(() =>
      usePlanStore.setState({ monteCarloRun: { runId: 1, completed: 1, total: 2 } }),
    );
    expect(
      screen.getByText("Monte Carlo: 41% (from before the latest change)"),
    ).toBeTruthy();
    act(() => usePlanStore.setState({ monteCarloRun: null }));
    expect(screen.getByText("Monte Carlo: 41%")).toBeTruthy();
  });
});
