import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { Dashboard } from "./Dashboard";

// With settings.json and its backup both unreadable (#243), every command that
// needs the plans folder fails, so the app opens on the failed-load screen
// (#246) and says why. The welcome screen would look like a new install that
// lost the user's plans.

describe("settings that can't be read", () => {
  it("says so on the screen the app opens to", async () => {
    const message = "The settings file can't be read, and there is no backup that can.";
    vi.mocked(api.listPlans).mockRejectedValue(message);
    vi.mocked(api.loadPlan).mockRejectedValue(message);
    vi.mocked(api.getPresets).mockRejectedValue(message);
    vi.mocked(api.getMonteCarloPaths).mockResolvedValue(5000);
    vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
      min_paths: 100,
      max_paths: 100000,
      auto_run_max_paths: 10_000,
    });

    render(<Dashboard />);
    await usePlanStore.getState().init();

    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(
      screen.getByRole("heading", { name: "Your plans couldn't be opened" }),
    ).toBeInTheDocument();

    // Settings needs the same folder, so it opens and says the same, rather
    // than waiting for something that won't come.
    vi.mocked(api.getStorageInfo).mockRejectedValue(message);
    vi.mocked(api.getTaxFigures).mockRejectedValue(message);
    await userEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    const settings = screen.getByRole("dialog", { name: "Settings" });
    expect(await within(settings).findByRole("alert")).toHaveTextContent(message);
    expect(settings).not.toHaveTextContent("Loading…");
  });
});
