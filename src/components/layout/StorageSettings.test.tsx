import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/api", () => ({
  getStorageInfo: vi.fn(),
  getTaxFigures: vi.fn(),
  saveTaxFigures: vi.fn(),
  listSnapshots: vi.fn(),
  chooseStorageDir: vi.fn(),
  setStorageDir: vi.fn(),
  revealStorageDir: vi.fn(),
  exportPlans: vi.fn(),
  restoreSnapshot: vi.fn(),
  setMonteCarloPaths: vi.fn(),
}));

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { basePlan, taxFigures } from "../../test/fixtures";
import { StorageSettings } from "./StorageSettings";

// The yearly tax figures live in a file the user edits by hand, so the
// settings window is where they learn which year is in force, where the
// file is, and — the part that matters most — that an edit could not be
// used and the built-in figures are standing in.

const FIGURES = taxFigures();
const PATH = "/Users/me/Documents/Retirement Planner/tax-figures.yaml";

beforeEach(() => {
  vi.mocked(api.getStorageInfo).mockResolvedValue({
    effective_dir: "/Users/me/Documents/Retirement Planner",
    missing: false,
    is_default: true,
    default_dir: "/Users/me/Documents/Retirement Planner",
  });
  usePlanStore.setState({ plan: null, monteCarloPaths: 5_000, monteCarloLimits: null });
});

describe("StorageSettings tax figures", () => {
  it("names the tax year in force and where the file is", async () => {
    vi.mocked(api.getTaxFigures).mockResolvedValue({
      path: PATH,
      figures: FIGURES,
      built_in: FIGURES,
      error: null,
    });
    render(
      <StorageSettings
        open
        onClose={() => {}}
        locationNotice={null}
        onLocationNotice={() => {}}
      />,
    );

    expect(await screen.findByText(PATH)).toBeInTheDocument();
    expect(
      screen.getByText(/Every plan uses the 2026 federal tax brackets/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says when the file could not be used", async () => {
    vi.mocked(api.getTaxFigures).mockResolvedValue({
      path: PATH,
      figures: FIGURES,
      built_in: FIGURES,
      error: "tax-figures.yaml: contribution_limits.ira must be zero or more, not -5",
    });
    render(
      <StorageSettings
        open
        onClose={() => {}}
        locationNotice={null}
        onLocationNotice={() => {}}
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("built-in 2026 figures are in force");
    expect(alert).toHaveTextContent("contribution_limits.ira");
  });

  it("opens the editor on the figures in the file", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getTaxFigures).mockResolvedValue({
      path: PATH,
      figures: FIGURES,
      built_in: FIGURES,
      error: null,
    });
    render(
      <StorageSettings
        open
        onClose={() => {}}
        locationNotice={null}
        onLocationNotice={() => {}}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Edit figures…" }));
    expect(await screen.findByLabelText("Tax year")).toHaveValue(2026);
  });
});

// The dialog is taller than the window, so a button's failure has to appear
// beside that button and be brought into view (#281).
describe("StorageSettings failures", () => {
  const PLAN = basePlan();
  const SNAPSHOTS = ["2026-09-01T10-00-00-000Z", "2026-08-01T10-00-00-000Z"];
  let scrolledTo: Element[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    scrolledTo = [];
    Element.prototype.scrollIntoView = function () {
      scrolledTo.push(this);
    };
    vi.mocked(api.getTaxFigures).mockResolvedValue({
      path: PATH,
      figures: FIGURES,
      built_in: FIGURES,
      error: null,
    });
    vi.mocked(api.listSnapshots).mockResolvedValue(SNAPSHOTS);
    usePlanStore.setState({ plan: PLAN, error: null, saveState: "saved" });
  });

  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });

  async function openSettings() {
    render(
      <StorageSettings
        open
        onClose={() => {}}
        locationNotice={null}
        onLocationNotice={() => {}}
      />,
    );
    await screen.findByText(PATH);
    await screen.findAllByRole("button", { name: "Restore" });
    return userEvent.setup();
  }

  const row = (index: number) => {
    const found = screen.getAllByRole("listitem")[index];
    if (!found) throw new Error(`no snapshot ${index}`);
    return found;
  };
  const restore = (index: number) =>
    within(row(index)).getByRole("button", { name: /Restor/ });
  const button = (name: string) => screen.getByRole("button", { name });

  it("shows a failed restore on its own row, and nowhere else", async () => {
    vi.mocked(api.restoreSnapshot).mockRejectedValue("the snapshot is damaged");
    const user = await openSettings();

    await user.click(restore(1));

    const alert = await within(row(1)).findByRole("alert");
    expect(alert).toHaveTextContent("the snapshot is damaged");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(scrolledTo).toContain(alert);
    // Nothing for the dashboard behind to show, now or after closing.
    expect(usePlanStore.getState().error).toBeNull();
    expect(usePlanStore.getState().plan).toBe(PLAN);
    expect(restore(1)).toBeEnabled();
  });

  it("clears a failed restore when one is tried again", async () => {
    let fail = () => {};
    vi.mocked(api.restoreSnapshot)
      .mockRejectedValueOnce("the snapshot is damaged")
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          fail = () => reject("still damaged");
        }),
      );
    const user = await openSettings();
    await user.click(restore(0));
    await screen.findByRole("alert");

    await user.click(restore(0));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // The store runs one such action at a time, so this one has to end.
    fail();
    expect(await screen.findByRole("alert")).toHaveTextContent("still damaged");
  });

  it("still says why when the list has moved on from that snapshot", async () => {
    let fail = () => {};
    vi.mocked(api.restoreSnapshot).mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = () => reject("the snapshot is damaged");
      }),
    );
    const user = await openSettings();
    await user.click(restore(0));
    vi.mocked(api.listSnapshots).mockResolvedValue([]);
    usePlanStore.setState({ plan: { ...PLAN, id: "another" } });
    await screen.findByText(/No snapshots of this household yet/);

    fail();

    expect(await screen.findByRole("alert")).toHaveTextContent("damaged");
  });

  it("shows a failed export under its button, until it is tried again", async () => {
    vi.mocked(api.exportPlans)
      .mockRejectedValueOnce("the disk is full")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("/backups/one")
      .mockRejectedValueOnce("the disk is full");
    const user = await openSettings();
    const exportAll = () => user.click(button("Export all plans…"));

    await exportAll();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("the disk is full");
    expect(button("Export all plans…").parentElement?.nextElementSibling).toBe(alert);
    expect(scrolledTo).toContain(alert);

    // A cancelled folder picker says nothing.
    await exportAll();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/Exported to/)).not.toBeInTheDocument();

    await exportAll();
    const note = await screen.findByText("Exported to /backups/one");
    expect(scrolledTo).toContain(note);

    await exportAll();
    await screen.findByRole("alert");
    expect(screen.queryByText(/Exported to/)).not.toBeInTheDocument();
  });

  it.each([
    {
      name: "Change location…",
      command: api.chooseStorageDir,
      click: "Change location…",
    },
    {
      name: "Reveal in Finder",
      command: api.revealStorageDir,
      click: "Reveal in Finder",
    },
    { name: "a path count", command: api.setMonteCarloPaths, click: "10,000" },
  ])("shows why $name failed beside its button", async ({ command, click }) => {
    vi.mocked(command as () => Promise<unknown>).mockRejectedValue("it can't");
    const user = await openSettings();

    await user.click(button(click));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("it can't");
    expect(button(click).parentElement?.nextElementSibling).toBe(alert);
    expect(scrolledTo).toContain(alert);
  });

  it("forgets a failure once the dialog is closed", async () => {
    vi.mocked(api.exportPlans).mockRejectedValue("the disk is full");
    const user = await openSettings();
    await user.click(button("Export all plans…"));
    await screen.findByRole("alert");

    await user.click(button("Close"));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
