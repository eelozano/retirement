import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { basePlan } from "../../test/fixtures";
import type { CashFlowStream } from "../../types/generated/CashFlowStream";
import type { Plan } from "../../types/generated/Plan";
import { StreamCard } from "./StreamCard";

// The survivor share is paid from its owner's death whatever the stream's end
// says (`sim/survivor.rs`), so a share that is set has to stay on screen under
// every end, where it can be read and removed (#252).

function couple(stream: Partial<CashFlowStream>, people = 2): Plan {
  const plan = basePlan();
  plan.people = [
    plan.people[0],
    {
      id: "jordan",
      name: "Jordan",
      birth: { year: 1978, month: 1 },
      retirement: { year: 2040, month: 1 },
      life_expectancy_age: 94,
    },
  ].slice(0, people);
  plan.streams = [
    {
      id: "consulting",
      name: "Consulting",
      owner: "alex",
      direction: "Income",
      annual_amount: 20_000,
      start: "PlanStart",
      end: "PlanEnd",
      growth: "None",
      survivor_percentage: null,
      kind: "General",
      ...stream,
    },
  ];
  return plan;
}

let saved: Plan;

function Card({ initial }: { initial: Plan }) {
  const [plan, setPlan] = useState(initial);
  saved = plan;
  return (
    <StreamCard
      plan={plan}
      streamIndex={0}
      removeLabel="Remove"
      updatePlan={(recipe) =>
        setPlan((current) => {
          const draft = structuredClone(current);
          recipe(draft);
          return draft;
        })
      }
    />
  );
}

const box = () =>
  screen.queryByRole<HTMLInputElement>("checkbox", { name: "Continues for a survivor" });
const share = () => screen.queryByLabelText<HTMLInputElement>("Survivor share (%)");
const ends = () => screen.getByLabelText("Ends");

/** Every kind of end the card offers a couple. */
const END_CHOICES = [
  "PlanEnd",
  "Date",
  "Retirement:alex",
  "Retirement:jordan",
  "Age:alex",
  "Age:jordan",
  "Death:alex",
  "Death:jordan",
];

describe("Continues for a survivor (#252)", () => {
  it.each(END_CHOICES)(
    "keeps a set share on screen, and removable, with the end at %s",
    async (choice) => {
      render(<Card initial={couple({ survivor_percentage: 0.4 })} />);

      await userEvent.selectOptions(ends(), choice);

      expect(box()?.checked).toBe(true);
      expect(share()?.value).toBe("40");
      // Changing the end never drops the share on its own.
      expect(saved.streams[0].survivor_percentage).toBe(0.4);

      await userEvent.click(box() as HTMLInputElement);
      expect(saved.streams[0].survivor_percentage).toBeNull();
    },
  );

  it("shows a share a plan was saved with in a household of one", () => {
    render(<Card initial={couple({ survivor_percentage: 0.5 }, 1)} />);
    expect(box()?.checked).toBe(true);
  });

  it("shows a share on a stream nobody owns, which the plan can't run with", () => {
    render(<Card initial={couple({ owner: null, survivor_percentage: 0.5 })} />);
    expect(box()?.checked).toBe(true);
  });

  it("does not offer a new share on a stream that ends at retirement", () => {
    render(<Card initial={couple({ end: { AtRetirement: "alex" } })} />);
    expect(box()).toBeNull();
  });
});
