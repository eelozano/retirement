import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../../fixtures/demo/screens/demo-base.json";
import type { UnreadableFile } from "../../lib/api";
import { formatSnapshotTimestamp } from "../../lib/snapshotTime";
import { planSummary, taxFigures } from "../../test/fixtures";
import type { Plan } from "../../types/generated/Plan";
import type { Presets } from "../../types/generated/Presets";
import type { Projection } from "../../types/generated/Projection";

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { Dashboard } from "./Dashboard";

// Plan files that can't be read, and a plans folder that isn't there (#242).
// Neither may look like a new install, and a new install still has to.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const HOME = "/Users/me/Documents/Retirement Planner";
const DRIVE = "/Volumes/Backup/Plans";
const MISSING = `The folder your plans are kept in is missing: ${HOME}.`;
const STAMP = "2026-09-01T14-23-45-123Z";

/** A plans folder: what opens, and what doesn't. */
interface Folder {
  plans: Plan[];
  unreadable: UnreadableFile[];
  taxFigures?: boolean;
}

let inUse: string;
/** One that isn't here is missing. */
let folders: Record<string, Folder>;
/** Whether the app has had plans before; see `settings::used_before`. */
let usedBefore: boolean;

const plan = (id: string): Plan => ({ ...structuredClone(demo.plan), id, name: id });
const damaged = (id: string, over: Partial<UnreadableFile> = {}): UnreadableFile => ({
  file: `${id}.yaml`,
  reason: "the file is empty",
  used: null,
  snapshot: STAMP,
  ...over,
});

const folder = (): Folder => {
  const found = folders[inUse];
  if (found) return found;
  if (usedBefore) throw MISSING;
  return { plans: [], unreadable: [] };
};

beforeEach(() => {
  vi.resetAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  inUse = HOME;
  folders = {};
  usedBefore = true;

  vi.mocked(api.listPlans).mockImplementation(async () =>
    folder().plans.map((p) => planSummary(p.id, p.name)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => folder().plans[0] ?? null);
  vi.mocked(api.listUnreadableFiles).mockImplementation(async () => folder().unreadable);
  vi.mocked(api.listIgnoredFiles).mockResolvedValue([]);
  vi.mocked(api.restoreUnreadableFile).mockImplementation(async (file) => {
    folder().unreadable = folder().unreadable.filter((f) => f.file !== file);
    folder().plans.push(plan(file.replace(".yaml", "")));
  });
  vi.mocked(api.deletePlan).mockImplementation(async (id) => {
    folder().plans = folder().plans.filter((p) => p.id !== id);
  });
  vi.mocked(api.getPresets).mockImplementation(async () => {
    folder();
    return {} as Presets;
  });
  vi.mocked(api.getStorageInfo).mockImplementation(async () => ({
    effective_dir: inUse,
    missing: usedBefore && !folders[inUse],
    is_default: inUse === HOME,
    default_dir: HOME,
  }));
  vi.mocked(api.getTaxFigures).mockImplementation(async () => {
    folder();
    return {
      path: `${inUse}/tax-figures.yaml`,
      figures: taxFigures(),
      built_in: taxFigures(),
      error: null,
    };
  });
  vi.mocked(api.chooseStorageDir).mockResolvedValue(DRIVE);
  vi.mocked(api.setStorageDir).mockImplementation(async (path) => {
    if (path === inUse) return "unchanged";
    const left = folders[inUse];
    inUse = path;
    usedBefore = true;
    const chosen = folders[path];
    if (chosen && chosen.plans.length + chosen.unreadable.length > 0) {
      return chosen.taxFigures ? "opened_existing" : "opened_without_tax_figures";
    }
    folders[path] = left ?? { plans: [], unreadable: [] };
    return left?.plans.length ? "copied" : "nothing_to_copy";
  });
  vi.mocked(api.listSnapshots).mockResolvedValue([]);
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 5000,
  });
});

const user = userEvent.setup();

async function launch() {
  await usePlanStore.getState().init();
  render(<Dashboard />);
}

const welcome = () => screen.queryByRole("heading", { name: "Start your plan" });
const failed = () =>
  screen.queryByRole("heading", { name: "Your plans couldn't be opened" });
const missing = () =>
  screen.queryByRole("heading", { name: "Your plans folder is missing" });
const planName = () => screen.findByRole("textbox", { name: "Scenario name" });
const restoreButton = () =>
  screen.getByRole("button", {
    name: `Restore the snapshot from ${formatSnapshotTimestamp(STAMP)}`,
  });

/** Opens Settings with `button`, changes the folder, and returns what the
 * settings window then says about it. */
async function changeFolder(button: string) {
  await user.click(screen.getByRole("button", { name: button }));
  await user.click(await screen.findByRole("button", { name: "Change location…" }));
  await screen.findByText(DRIVE);
  return within(screen.getByRole("dialog", { name: "Settings" })).findByRole("status");
}

describe("one damaged file among several", () => {
  beforeEach(() => {
    folders[HOME] = { plans: [plan("ours")], unreadable: [damaged("parents")] };
  });

  it("opens the others and names it", async () => {
    await launch();

    expect(await planName()).toHaveValue("ours");
    expect(await screen.findByText(/“parents.yaml” can't be read/)).toHaveTextContent(
      "the file is empty",
    );
    expect(welcome()).toBeNull();
    expect(failed()).toBeNull();
  });

  it("restores it from there, and leaves the open plan alone", async () => {
    await launch();
    await screen.findByText(/“parents.yaml” can't be read/);
    await user.click(restoreButton());

    expect(api.restoreUnreadableFile).toHaveBeenCalledWith("parents.yaml", STAMP);
    await waitFor(() =>
      expect(screen.queryByText(/“parents.yaml” can't be read/)).toBeNull(),
    );
    expect(await planName()).toHaveValue("ours");
    expect(api.loadPlan).toHaveBeenCalledTimes(1);
    const switcher = screen.getByRole("combobox", { name: "Switch scenario" });
    expect(within(switcher).getAllByRole("option")).toHaveLength(2);
  });

  it("is still named once the only plan that opened is deleted", async () => {
    await launch();
    await usePlanStore.getState().deleteScenario("ours");

    expect(await screen.findByText(/“parents.yaml” can't be read/)).toBeInTheDocument();
    expect(failed()).toBeInTheDocument();
    expect(welcome()).toBeNull();
  });

  it("says where edits go when a copy opened in its place", async () => {
    folders[HOME] = {
      plans: [plan("ours")],
      unreadable: [damaged("ours", { used: "ours copy.yaml", snapshot: null })],
    };
    await launch();

    const said = await screen.findByText(/opened “ours copy.yaml” instead/);
    expect(said).toHaveTextContent("may be older");
    expect(said).toHaveTextContent(
      "saved in “ours copy.yaml”, and stay there once “ours.yaml” can be read again",
    );
    expect(screen.queryByRole("button", { name: /Restore the snapshot/ })).toBeNull();
  });
});

describe("nothing but damaged files", () => {
  it("are listed on a screen of their own and can be restored", async () => {
    folders[HOME] = { plans: [], unreadable: [damaged("ours"), damaged("parents")] };
    await launch();

    expect(failed()).toBeInTheDocument();
    expect(welcome()).toBeNull();
    expect(screen.getByText(/“ours.yaml” can't be read/)).toBeInTheDocument();
    expect(screen.getByText(/“parents.yaml” can't be read/)).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /Restore the snapshot/ })[0]);

    expect(await planName()).toHaveValue("ours");
    expect(await screen.findByText(/“parents.yaml” can't be read/)).toBeInTheDocument();
  });

  it("says how a renamed file's snapshots are found", async () => {
    folders[HOME] = { plans: [], unreadable: [damaged("Our plan", { snapshot: null })] };
    await launch();
    expect(screen.getByText(/No snapshot was found/)).toHaveTextContent(
      "if it was renamed, give it its old name back",
    );
  });

  it("says why a restore was refused", async () => {
    folders[HOME] = { plans: [], unreadable: [damaged("ours")] };
    vi.mocked(api.restoreUnreadableFile).mockRejectedValue("The snapshot can't be read");
    await launch();
    await user.click(restoreButton());

    expect(await screen.findByText("The snapshot can't be read")).toBeInTheDocument();
    expect(restoreButton()).toBeEnabled();
  });
});

describe("a chosen folder that is missing", () => {
  it("says so, and opens the one chosen instead", async () => {
    folders[DRIVE] = { plans: [plan("ours")], unreadable: [], taxFigures: true };
    await launch();
    expect(missing()).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(HOME);
    expect(welcome()).toBeNull();

    const notice = await changeFolder("Choose a folder in Settings");

    expect(notice).toHaveTextContent("tax figures now come from this folder too");
    expect(notice).not.toHaveTextContent("The plans you were using are still in");
    expect(await planName()).toHaveValue("ours");
  });

  it("opens when it is back", async () => {
    await launch();
    expect(missing()).toBeInTheDocument();

    folders[HOME] = { plans: [plan("ours")], unreadable: [] };
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await planName()).toHaveValue("ours");
  });

  it("opens when it is back and is picked again", async () => {
    await launch();
    folders[HOME] = { plans: [plan("ours")], unreadable: [] };
    vi.mocked(api.chooseStorageDir).mockResolvedValue(HOME);
    await user.click(screen.getByRole("button", { name: "Choose a folder in Settings" }));
    await user.click(await screen.findByRole("button", { name: "Change location…" }));
    expect(await planName()).toHaveValue("ours");
  });

  it("can be left for an empty one, which names it for later", async () => {
    await launch();
    const notice = await changeFolder("Choose a folder in Settings");

    expect(notice).toHaveTextContent(`none could be copied, because ${HOME} is missing`);
    expect(welcome()).toBeInTheDocument();
  });

  it("does not say plans opened when they couldn't be", async () => {
    folders[DRIVE] = { plans: [], unreadable: [damaged("ours")] };
    await launch();
    const notice = await changeFolder("Choose a folder in Settings");

    expect(notice).toHaveTextContent("they couldn't be opened");
    expect(notice).not.toHaveTextContent("opened those");
    expect(failed()).toBeInTheDocument();
  });
});

describe("a first launch", () => {
  beforeEach(() => {
    usedBefore = false;
  });

  it("is the welcome screen", async () => {
    await launch();
    expect(welcome()).toBeInTheDocument();
    expect(failed()).toBeNull();
    expect(missing()).toBeNull();
  });

  it("can open plans that are in another folder, through Settings", async () => {
    folders[DRIVE] = { plans: [plan("ours")], unreadable: [] };
    await launch();
    const notice = await changeFolder("Open Settings");

    expect(notice).toHaveTextContent("the built-in ones now apply");
    expect(await planName()).toHaveValue("ours");
  });
});
