import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../../fixtures/demo/screens/demo-base.json";
import { planSummary } from "../../test/fixtures";
import type { Plan } from "../../types/generated/Plan";
import type { Presets } from "../../types/generated/Presets";
import type { Projection } from "../../types/generated/Projection";

vi.mock("../../lib/api");

import App from "../../App";
import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";

// The question from the user's side (#245): an edit the backend refuses, then
// the scenario switcher in the header.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const REASON = "“401(k)” contributions can't continue after Alex retires.";

beforeEach(() => {
  vi.clearAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  const base = { ...demo.plan, id: "base", name: "Base plan" };
  vi.mocked(api.listPlans).mockResolvedValue([
    planSummary("base", "Base plan"),
    planSummary("other", "Sell the home"),
  ]);
  vi.mocked(api.loadPlan).mockResolvedValue(base);
  vi.mocked(api.loadPlanNamed).mockResolvedValue({
    ...base,
    id: "other",
    name: "Sell the home",
  });
  vi.mocked(api.savePlan).mockRejectedValue(REASON);
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.getPresets).mockResolvedValue({} as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });
});

const planName = () => screen.getByRole("textbox", { name: "Scenario name" });

/** Launches, makes an edit that can't be saved, and picks another scenario. */
async function editThenSwitch() {
  const user = userEvent.setup();
  render(<App />);
  await user.type(await screen.findByRole("textbox", { name: "Scenario name" }), "!");
  const switcher = screen.getByRole("combobox", { name: "Switch scenario" });
  await waitFor(() => expect(switcher).toBeEnabled());
  await user.selectOptions(switcher, "other");
  const dialog = await screen.findByRole("dialog", {
    name: "Changes to “Base plan!” can't be saved",
  });
  return { user, dialog };
}

describe("UnsavedEditsDialog", () => {
  it("says what would be lost and why, with the safe answer first", async () => {
    const { dialog } = await editThenSwitch();

    expect(dialog).toHaveTextContent(REASON);
    expect(dialog).toHaveTextContent("To switch scenario");
    expect(dialog).toHaveTextContent(
      "everything you changed in “Base plan!” since it was last saved",
    );
    expect(
      [...dialog.querySelectorAll("button")].map((button) => button.textContent),
    ).toEqual(["Stay and fix it", "Discard changes"]);
  });

  it("stays, with the edit still there", async () => {
    const { user, dialog } = await editThenSwitch();
    await user.click(screen.getByRole("button", { name: "Stay and fix it" }));

    await waitFor(() => expect(dialog).not.toHaveAttribute("open"));
    expect(planName()).toHaveValue("Base plan!");
    expect(api.loadPlanNamed).not.toHaveBeenCalledWith("other");
  });

  it("takes Escape to mean stay", async () => {
    const { dialog } = await editThenSwitch();
    // What the platform sends when Escape closes a dialog.
    fireEvent(dialog, new Event("close"));

    await waitFor(() => expect(usePlanStore.getState().unsavedPrompt).toBeNull());
    expect(planName()).toHaveValue("Base plan!");
  });

  it("switches once the changes are discarded", async () => {
    const { user } = await editThenSwitch();
    await user.click(screen.getByRole("button", { name: "Discard changes" }));

    await waitFor(() => expect(planName()).toHaveValue("Sell the home"));
  });

  it("asks when the app is told to quit, and quits once discarded", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.type(await screen.findByRole("textbox", { name: "Scenario name" }), "!");
    const [askToQuit] = vi.mocked(api.watchQuit).mock.lastCall ?? [];
    act(() => askToQuit?.());

    const dialog = await screen.findByRole("dialog", {
      name: "Changes to “Base plan!” can't be saved",
    });
    expect(dialog).toHaveTextContent("To quit, either stay and fix this first");
    expect(api.answerQuit).toHaveBeenLastCalledWith(false);
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(api.answerQuit).toHaveBeenLastCalledWith(true));
  });
});
