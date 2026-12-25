import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../../fixtures/demo/screens/demo-base.json";
import { NO_EFFECTS, planSummary, taxFigures } from "../../test/fixtures";
import type { Plan } from "../../types/generated/Plan";
import type { Presets } from "../../types/generated/Presets";
import type { Projection } from "../../types/generated/Projection";

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { Dashboard } from "./Dashboard";

// "Change location…" from the user's side (#239): through the settings window,
// in the shell that reloads around it. The two folders hold a plan with the
// same id, which is what a moved or copied folder looks like.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const OLD = "/Users/me/Documents/Retirement Planner";
const NEW = "/Volumes/Backup/Plans";

let inUse: string;
let folders: Record<string, Plan>;
let wrote: string[];

const open = () => folders[inUse] as Plan;

beforeEach(() => {
  vi.clearAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  inUse = OLD;
  folders = {
    [OLD]: { ...demo.plan, name: "Plan in the old folder" },
    [NEW]: { ...demo.plan, name: "Plan in the new folder" },
  };
  wrote = [];

  vi.mocked(api.listPlans).mockImplementation(async () => [
    planSummary(open().id, open().name),
  ]);
  vi.mocked(api.loadPlan).mockImplementation(async () => open());
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    wrote.push(inUse);
    folders[inUse] = plan;
    return NO_EFFECTS;
  });
  vi.mocked(api.getStorageInfo).mockImplementation(async () => ({
    effective_dir: inUse,
    missing: false,
    is_default: inUse === OLD,
    default_dir: OLD,
  }));
  vi.mocked(api.getTaxFigures).mockImplementation(async () => ({
    path: `${inUse}/tax-figures.yaml`,
    figures: taxFigures(),
    built_in: taxFigures(),
    error: null,
  }));
  vi.mocked(api.listSnapshots).mockResolvedValue([]);
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.getPresets).mockResolvedValue({} as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100000,
    auto_run_max_paths: 10_000,
  });
  vi.mocked(api.chooseStorageDir).mockResolvedValue(NEW);
  vi.mocked(api.setStorageDir).mockImplementation(async (path) => {
    if (path === inUse) return "unchanged";
    inUse = path;
    return "opened_existing";
  });
});

/** Launches the app and picks a folder in Settings. */
async function changeLocation() {
  const user = userEvent.setup();
  await usePlanStore.getState().init();
  render(<Dashboard />);
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: "Change location…" }));
  return user;
}

const planName = () => screen.getByRole("textbox", { name: "Scenario name" });

describe("Change location…", () => {
  it("shows the new folder's plan and saves an edit only there", async () => {
    const user = await changeLocation();

    const notice = await screen.findByText(/This folder already had plans/);
    expect(notice).toHaveTextContent(`The plans you were using are still in ${OLD}.`);
    // It may be a backup just opened, which edits now change (#300).
    expect(notice).toHaveTextContent("Edits are now saved here");
    expect(await screen.findByText(NEW)).toBeInTheDocument();
    expect(await screen.findByText(`${NEW}/tax-figures.yaml`)).toBeInTheDocument();
    expect(planName()).toHaveValue("Plan in the new folder");

    await user.type(planName(), "!");
    await waitFor(() => expect(wrote).toEqual([NEW]));
    expect(folders[NEW]?.name).toBe("Plan in the new folder!");
    expect(folders[OLD]?.name).toBe("Plan in the old folder");
  });

  it("says so when the folder is the one in use, and reloads nothing", async () => {
    vi.mocked(api.chooseStorageDir).mockResolvedValue(OLD);
    await changeLocation();

    expect(await screen.findByText(/already in use/)).toBeInTheDocument();
    expect(api.loadPlan).toHaveBeenCalledTimes(1);
  });

  it("shows why a folder was refused, and stays with the old one", async () => {
    vi.mocked(api.setStorageDir).mockRejectedValue(`The plans in ${NEW} can't be read`);
    await changeLocation();

    expect(await screen.findByRole("alert")).toHaveTextContent("can't be read");
    expect(planName()).toHaveValue("Plan in the old folder");
    expect(screen.getByText(OLD)).toBeInTheDocument();
  });

  it("does nothing when the picker is cancelled", async () => {
    vi.mocked(api.chooseStorageDir).mockResolvedValue(null);
    await changeLocation();

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Change location…" })).toBeEnabled(),
    );
    expect(api.setStorageDir).not.toHaveBeenCalled();
  });
});
