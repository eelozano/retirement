import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { basePlan, planSummary } from "../../test/fixtures";

vi.mock("../../lib/api");
vi.mock("./ComparisonView", () => ({ ComparisonView: () => null }));

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { ScenariosScreen } from "./ScenariosScreen";

const deleteScenario = vi.fn(async () => {});

function open(scenarios = [planSummary("base-plan", "Base plan")]) {
  usePlanStore.setState({ plan: basePlan(), scenarios, deleteScenario });
  render(<ScenariosScreen />);
}

/** The Delete button on the row of the scenario called `name`. */
function deleteButton(name: string) {
  const row = screen.getByText(name, { selector: ".scenario-name" }).closest("li");
  return within(row as HTMLElement).getByRole("button", { name: "Delete" });
}

describe("deleting a scenario", () => {
  const two = [
    planSummary("base-plan", "Base plan"),
    planSummary("early", "Retire early"),
  ];

  beforeEach(() => {
    usePlanStore.setState(usePlanStore.getInitialState(), true);
    deleteScenario.mockClear();
    vi.mocked(api.loadPlanNamed).mockResolvedValue(basePlan());
  });

  it("asks first, naming the scenario", async () => {
    open(two);

    await userEvent.click(deleteButton("Retire early"));

    const dialog = screen.getByRole("dialog", { name: "Delete “Retire early”?" });
    expect(dialog).toHaveTextContent("A snapshot is taken first");
    expect(deleteScenario).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(deleteScenario).toHaveBeenCalledExactlyOnceWith("early");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("leaves the scenario alone on Cancel, which comes before Delete", async () => {
    open(two);

    await userEvent.click(deleteButton("Retire early"));
    const dialog = screen.getByRole("dialog");
    const buttons = within(dialog).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Cancel", "Delete"]);

    await userEvent.click(buttons[0]);

    expect(deleteScenario).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says a stray copy will be opened after the only scenario goes", async () => {
    vi.mocked(api.listIgnoredFiles).mockResolvedValue([
      {
        file: "my-household copy.yaml",
        used: "my-household.yaml",
        household_id: "my-household",
        newer: false,
      },
    ]);
    open();

    await userEvent.click(deleteButton("Base plan"));

    expect(screen.getByRole("dialog")).toHaveTextContent(
      "also holds “my-household copy.yaml”, with the same household in it, so the app will open that file next",
    );
  });

  it("says the household goes with its only scenario", async () => {
    open();

    await userEvent.click(deleteButton("Base plan"));

    const dialog = screen.getByRole("dialog", { name: "Delete “Base plan”?" });
    expect(dialog).toHaveTextContent("the only scenario of My household");
    expect(dialog).toHaveTextContent("The app can't bring it back");
  });
});
