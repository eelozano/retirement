import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { basePlan, planSummary } from "../../test/fixtures";

vi.mock("../../lib/api");
vi.mock("./ComparisonView", () => ({ ComparisonView: () => null }));

import * as api from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { ScenariosScreen } from "./ScenariosScreen";

// Through the Scenarios screen, where the loss was found. WebKit takes focus
// from a button the moment it is turned off and jsdom doesn't, so each test
// takes it by hand.

let finish: () => void;
const waiting = () =>
  new Promise<void>((resolve) => {
    finish = resolve;
  });

beforeEach(() => {
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  vi.mocked(api.loadPlanNamed).mockResolvedValue(basePlan());
  usePlanStore.setState({
    plan: { ...basePlan(), id: "base-plan" },
    scenarios: [
      planSummary("base-plan", "Base plan"),
      planSummary("early", "Retire early"),
    ],
    switchScenario: waiting,
    duplicateActive: waiting,
    deleteScenario: waiting,
  });
  render(<ScenariosScreen />);
});

/** By way of the name field: jsdom ignores a blur on a button that is off. */
const loseFocus = () => {
  const name = screen.getByRole("textbox", { name: "New scenario name" });
  act(() => name.focus());
  act(() => name.blur());
  expect(document.body).toHaveFocus();
};
const end = () => act(async () => finish());

describe("focus once an action is over", () => {
  it.each(["Switch", "Duplicate current as new scenario"])(
    "goes back to “%s”",
    async (name) => {
      const button = screen.getByRole("button", { name });
      await userEvent.click(button);
      expect(button).toBeDisabled();
      loseFocus();
      await end();

      expect(button).toHaveFocus();
    },
  );

  it("goes back to the row's Delete, not the one in the question", async () => {
    const [, button] = screen.getAllByRole("button", { name: "Delete" });
    await userEvent.click(button);
    const dialog = screen.getByRole("dialog");
    await userEvent.click(
      [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Delete") ??
        dialog,
    );
    loseFocus();
    await end();

    expect(button).toHaveFocus();
  });

  it("goes back when it is still on the question that has just closed", async () => {
    const button = screen.getByRole("button", { name: "Switch" });
    await userEvent.click(button);
    const question = document.body.appendChild(document.createElement("dialog"));
    const stay = question.appendChild(document.createElement("button"));
    question.setAttribute("open", "");
    act(() => stay.focus());
    question.removeAttribute("open");
    await end();
    question.remove();

    expect(button).toHaveFocus();
  });

  it("stays where the user has put it meanwhile", async () => {
    await userEvent.click(screen.getByRole("button", { name: "Switch" }));
    const name = screen.getByRole("textbox", { name: "New scenario name" });
    await userEvent.click(name);
    await end();

    expect(name).toHaveFocus();
  });
});
