import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../../fixtures/demo/screens/demo-base.json";
import type { UnreadableFile } from "../../lib/api";
import { formatSnapshotTimestamp } from "../../lib/snapshotTime";
import { NO_EFFECTS, planSummary, taxFigures } from "../../test/fixtures";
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
  problem: "damaged",
  reason: "the file is empty",
  used: null,
  old_name: null,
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
  // Called only if a run is still going when it is stopped, so only on a
  // slow machine.
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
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
    expect(await screen.findByText(/“parents.yaml” is damaged/)).toHaveTextContent(
      "the file is empty",
    );
    expect(welcome()).toBeNull();
    expect(failed()).toBeNull();
  });

  it("restores it from there, and leaves the open plan alone", async () => {
    vi.mocked(api.getHousehold).mockResolvedValue({ id: "ours" } as Awaited<
      ReturnType<typeof api.getHousehold>
    >);
    await launch();
    await screen.findByText(/“parents.yaml” is damaged/);
    await user.click(restoreButton());

    expect(api.restoreUnreadableFile).toHaveBeenCalledWith("parents.yaml", STAMP);
    await waitFor(() =>
      expect(screen.queryByText(/“parents.yaml” is damaged/)).toBeNull(),
    );
    expect(await planName()).toHaveValue("ours");
    expect(api.loadPlan).toHaveBeenCalledTimes(1);
    const switcher = screen.getByRole("combobox", { name: "Switch scenario" });
    expect(within(switcher).getAllByRole("option")).toHaveLength(2);
  });

  it("is still named once the only plan that opened is deleted", async () => {
    await launch();
    await usePlanStore.getState().deleteScenario("ours");

    expect(await screen.findByText(/“parents.yaml” is damaged/)).toBeInTheDocument();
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
      "saved in “ours copy.yaml”, and stay there once “ours.yaml” can be opened again",
    );
    expect(screen.queryByRole("button", { name: /Restore the snapshot/ })).toBeNull();
  });
});

describe("a damaged copy beside its original", () => {
  it("is not said to need its old name back", async () => {
    const copy = damaged("ours copy", { used: "ours.yaml", snapshot: null });
    folders[HOME] = { plans: [plan("ours")], unreadable: [copy] };
    await launch();
    expect(await screen.findByText(/opened “ours.yaml” instead/)).toBeInTheDocument();
    expect(screen.queryByText(/old name/)).toBeNull();
  });
});

describe("a file with nothing wrong in it", () => {
  const cases = [
    {
      what: "saved by a newer version",
      problem: "newer_version" as const,
      reason: "it was saved by a newer version of the app",
      says: /“ours.yaml” was saved by a newer version/,
      advice: "update the app",
    },
    {
      what: "that couldn't be read",
      problem: "no_access" as const,
      reason: "Permission denied (os error 13)",
      says: /“ours.yaml” couldn't be read/,
      advice: "Try again in a moment",
    },
  ];

  for (const { what, problem, reason, says, advice } of cases) {
    it.each([
      { others: [] as Plan[], where: "on the failed-load screen" },
      { others: [plan("parents")], where: "in the notice" },
    ])(`${what} says what to do, and offers no restore, $where`, async ({ others }) => {
      const ours = damaged("ours", { problem, reason, snapshot: null });
      folders[HOME] = { plans: others, unreadable: [ours] };
      await launch();

      expect(await screen.findByText(says)).toHaveTextContent(advice);
      expect(screen.queryByRole("button", { name: /Restore/ })).toBeNull();
      expect(screen.queryByText(/No snapshot was found/)).toBeNull();
      expect(screen.queryByText(/” is damaged|The damaged file/)).toBeNull();
    });
  }
});

describe("the open plan's own file, damaged since it was opened", () => {
  const BEFORE = 0.02;
  const store = () => usePlanStore.getState();
  const withInflation = (id: string, inflation: number): Plan => {
    const p = plan(id);
    p.assumptions.inflation = inflation;
    return p;
  };
  const edit = () =>
    store().updatePlan((draft) => {
      draft.name = "edited";
    });

  beforeEach(async () => {
    folders[HOME] = { plans: [plan("ours")], unreadable: [] };
    vi.mocked(api.getHousehold).mockImplementation(
      async (id) => ({ id }) as Awaited<ReturnType<typeof api.getHousehold>>,
    );
    vi.mocked(api.savePlan).mockImplementation(async (saved) => {
      const { plans } = folder();
      const at = plans.findIndex((p) => p.id === saved.id);
      if (at < 0) throw "no scenario in any household";
      plans[at] = saved;
      return NO_EFFECTS;
    });
    vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => {
      const found = folder().plans.find((p) => p.id === id);
      if (!found) throw "no such scenario";
      return found;
    });
    vi.mocked(api.restoreUnreadableFile).mockImplementation(async () => {
      folders[HOME] = { plans: [withInflation("ours", BEFORE)], unreadable: [] };
    });
    await launch();
    await waitFor(() => expect(store().household?.id).toBe("ours"));
    folders[HOME] = { plans: [], unreadable: [damaged("ours")] };
    window.dispatchEvent(new Event("focus"));
    await screen.findByText(/“ours.yaml” is damaged/);
  });

  const inflation = () => store().plan?.assumptions.inflation;

  it("is read again after a restore, so the next edit is made to that", async () => {
    await user.click(restoreButton());
    await waitFor(() => expect(inflation()).toBe(BEFORE));

    edit();
    await waitFor(() => expect(store().saveState).toBe("saved"));
    expect(folder().plans[0]).toMatchObject({
      name: "edited",
      assumptions: { inflation: BEFORE },
    });
  });

  it("asks before an edit that couldn't be saved is dropped", async () => {
    edit();
    await waitFor(() => expect(store().saveState).toBe("failed"));

    await user.click(restoreButton());
    await waitFor(() => expect(store().unsavedPrompt).not.toBeNull());
    expect(api.restoreUnreadableFile).not.toHaveBeenCalled();
    store().unsavedPrompt?.answer("stay");
    await waitFor(() => expect(restoreButton()).toBeEnabled());
    expect(api.restoreUnreadableFile).not.toHaveBeenCalled();
    expect(store().plan?.name).toBe("edited");

    await user.click(restoreButton());
    await waitFor(() => expect(store().unsavedPrompt).not.toBeNull());
    store().unsavedPrompt?.answer("discard");
    await waitFor(() => expect(inflation()).toBe(BEFORE));
    expect(store().plan?.name).toBe("ours");
  });

  it("is read again even when its household isn't known", async () => {
    usePlanStore.setState({ household: null });
    await user.click(restoreButton());
    await waitFor(() => expect(inflation()).toBe(BEFORE));
  });

  it("opens another of its scenarios when this one wasn't there yet", async () => {
    vi.mocked(api.restoreUnreadableFile).mockImplementation(async () => {
      folders[HOME] = { plans: [plan("other"), plan("first")], unreadable: [] };
    });
    vi.mocked(api.listPlans).mockImplementation(async () =>
      folder().plans.map((p) => ({
        ...planSummary(p.id, p.name),
        household_id: p.id === "first" ? "ours" : "someone-else",
      })),
    );
    await user.click(restoreButton());
    await waitFor(() => expect(store().plan?.id).toBe("first"));
  });

  it("never stays on screen when the restored one doesn't open", async () => {
    vi.mocked(api.loadPlanNamed).mockRejectedValue("no policy for an account");
    vi.mocked(api.loadPlan).mockResolvedValue(withInflation("sibling", BEFORE));
    await user.click(restoreButton());
    await waitFor(() => expect(store().plan?.id).toBe("sibling"));
  });
});

describe("nothing but damaged files", () => {
  it("are listed on a screen of their own and can be restored", async () => {
    folders[HOME] = { plans: [], unreadable: [damaged("ours"), damaged("parents")] };
    await launch();

    expect(failed()).toBeInTheDocument();
    expect(welcome()).toBeNull();
    expect(screen.getByText(/“ours.yaml” is damaged/)).toBeInTheDocument();
    expect(screen.getByText(/“parents.yaml” is damaged/)).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /Restore the snapshot/ })[0]);

    expect(await planName()).toHaveValue("ours");
    expect(await screen.findByText(/“parents.yaml” is damaged/)).toBeInTheDocument();
  });

  it("says how a renamed file's snapshots are found", async () => {
    folders[HOME] = { plans: [], unreadable: [damaged("Our plan", { snapshot: null })] };
    await launch();
    expect(screen.getByText(/No snapshot was found/)).toHaveTextContent(
      "if you renamed it, give it its old name back, unless another file has that name now",
    );
  });

  it("gives the name a renamed file had, when the file says so", async () => {
    const renamed = damaged("Ours", { snapshot: null, old_name: "our-plan.yaml" });
    folders[HOME] = { plans: [], unreadable: [renamed] };
    await launch();
    expect(screen.getByText(/It was called “our-plan.yaml”/)).toBeInTheDocument();
  });

  it("says what a restore keeps, and that it may be newer", async () => {
    folders[HOME] = { plans: [], unreadable: [damaged("ours")] };
    await launch();
    const said = screen.getByText(/The damaged file is kept in the .trash folder/);
    expect(said).toHaveTextContent("So is its .bak");
    expect(said).toHaveTextContent("may be newer than the snapshot");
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
