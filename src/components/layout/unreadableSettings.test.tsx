import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/api");

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { Dashboard } from "./Dashboard";

// With settings.json and its backup both unreadable (#243), every command that
// needs the plans folder fails, so the app opens on the welcome screen. It has
// to say why, or it looks like a new install that lost the user's plans.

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
      auto_run_max_paths: 5000,
    });

    render(<Dashboard />);
    await usePlanStore.getState().init();

    expect((await screen.findByRole("alert")).textContent).toBe(message);
  });
});
