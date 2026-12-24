import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import { usePlanStore } from "../../store/planStore";
import { AccountEffectsNotice } from "./AccountEffectsNotice";

beforeEach(() => {
  usePlanStore.setState(usePlanStore.getInitialState(), true);
});

it("says nothing until an edit to an account changed something else", () => {
  render(<AccountEffectsNotice />);
  expect(screen.queryByRole("status")).toBeNull();
});

it("names the scenarios that changed and those left to the user, until dismissed", async () => {
  usePlanStore.setState({
    accountEffects: {
      changed: [
        {
          what: '"Alex 401(k)" no longer has employer contributions',
          scenarios: ["Base plan", "Retire at 55, MAGI under $80k"],
        },
      ],
      left: [
        {
          what: '"House sale" can\'t go into "Joint brokerage" any more',
          scenarios: ["Sell the house at retirement"],
        },
      ],
    },
  });
  render(<AccountEffectsNotice />);
  const items = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(items).toEqual([
    '"Alex 401(k)" no longer has employer contributions. In: “Base plan”, “Retire at 55, MAGI under $80k”.',
    '"House sale" can\'t go into "Joint brokerage" any more. In: “Sell the house at retirement”.',
  ]);

  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("status")).toBeNull();
});
