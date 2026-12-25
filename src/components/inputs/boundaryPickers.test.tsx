import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import demoJson from "../../../fixtures/demo/screens/demo-base.json";
import { yearMonth } from "../../lib/format";
import { usePlanStore } from "../../store/planStore";
import type { Plan } from "../../types/generated/Plan";
import type { StreamBoundary } from "../../types/generated/StreamBoundary";
import { AccountsSection } from "./AccountsSection";
import { PeopleSection } from "./PeopleSection";
import { SpendingSection } from "./SpendingSection";

// The "Starts / Ends / Lands" pickers on each card that has one, and what each
// "Add" button puts in the plan (#257).

function testPlan(): Plan {
  const plan = structuredClone(demoJson.plan) as unknown as Plan;
  plan.streams = [
    {
      id: "side",
      name: "Side work",
      owner: "alex",
      direction: "Income",
      annual_amount: 1_000,
      start: "PlanStart",
      end: "PlanEnd",
      growth: "Inflation",
      survivor_percentage: null,
      kind: "General",
    },
    {
      id: "pension",
      name: "State pension",
      owner: "alex",
      direction: "Income",
      annual_amount: 12_000,
      start: "PlanStart",
      end: "PlanEnd",
      growth: "None",
      survivor_percentage: null,
      kind: "Pension",
    },
  ];
  const account = plan.accounts.find((a) => a.id === "alex-401k");
  if (!account) throw new Error("no alex-401k");
  account.contributions = [
    {
      id: "c1",
      name: "Deferral",
      rule: { FlatAmount: { amount: 100, growth: "None" } },
      start: "PlanStart",
      end: "PlanEnd",
    },
  ];
  account.one_time_contributions = [
    {
      id: "o1",
      name: "Rollover",
      amount: 500,
      growth: "None",
      date: { Date: { year: 2033, month: 5 } },
    },
  ];
  plan.accounts = [account];
  return plan;
}

const plan = testPlan();
const [alex, jordan] = plan.people;
let lastEdit: (draft: Plan) => void;

beforeEach(() => {
  usePlanStore.setState({
    plan: structuredClone(plan),
    presets: null,
    projection: null,
    household: null,
    updatePlan: (recipe) => {
      lastEdit = recipe;
      usePlanStore.setState((s) => {
        const draft = structuredClone(s.plan) as Plan;
        recipe(draft);
        return { plan: draft };
      });
    },
  } as Partial<ReturnType<typeof usePlanStore.getState>> as never);
});

const current = () => usePlanStore.getState().plan as Plan;

const retirements = [
  [`Retirement:${alex.id}`, `${alex.name} retires`],
  [`Retirement:${jordan.id}`, `${jordan.name} retires`],
  [`Age:${alex.id}`, `${alex.name} turns…`],
  [`Age:${jordan.id}`, `${jordan.name} turns…`],
];
const deaths = [
  [`Death:${alex.id}`, `${alex.name} dies`],
  [`Death:${jordan.id}`, `${jordan.name} dies`],
];
const OPTIONS = {
  start: [["PlanStart", "Plan start"], ["Date", "Specific month"], ...retirements],
  end: [["PlanEnd", "Plan end"], ["Date", "Specific month"], ...retirements, ...deaths],
  landing: [["Date", "Specific month"], ...retirements],
};

/** What each choice puts in the plan, when nothing was typed before it. */
function chosen(value: string): StreamBoundary {
  if (value === "PlanStart" || value === "PlanEnd") return value;
  if (value === "Date") return { Date: { year: 2030, month: 1 } };
  const [kind, id] = value.split(":");
  if (kind === "Retirement") return { AtRetirement: id };
  if (kind === "Death") return { AtDeath: id };
  return { AtAge: [id, 65] };
}

/** The line a card shows about the month a choice comes to, if any. */
function resolved(value: string): string | null {
  const [kind, id] = value.split(":");
  const person = plan.people.find((p) => p.id === id);
  if (!person) return null;
  const month = {
    Retirement: person.retirement,
    Age: { year: person.birth.year + 65, month: person.birth.month },
    Death: {
      year: person.birth.year + person.life_expectancy_age,
      month: person.birth.month,
    },
  }[kind as "Retirement" | "Age" | "Death"];
  return `That's currently ${yearMonth(month)}.`;
}

const contributions = () => current().accounts[0].contributions[0];

const pickers = [
  {
    of: "a stream's start",
    screenUnderTest: () => <PeopleSection />,
    card: "Side work",
    label: "Starts",
    detail: "Start",
    options: OPTIONS.start,
    stored: () => current().streams[0].start,
    set: (d: Plan, b: StreamBoundary) => {
      d.streams[0].start = b;
    },
    read: (d: Plan) => d.streams[0].start,
    hint: null,
  },
  {
    of: "a stream's end",
    screenUnderTest: () => <PeopleSection />,
    card: "Side work",
    label: "Ends",
    detail: "End",
    options: OPTIONS.end,
    stored: () => current().streams[0].end,
    set: (d: Plan, b: StreamBoundary) => {
      d.streams[0].end = b;
    },
    read: (d: Plan) => d.streams[0].end,
    hint: null,
  },
  {
    of: "a pension's start",
    screenUnderTest: () => <PeopleSection />,
    card: "State pension",
    label: "Starts",
    detail: "Start",
    options: OPTIONS.start,
    stored: () => current().streams[1].start,
    set: (d: Plan, b: StreamBoundary) => {
      d.streams[1].start = b;
    },
    read: (d: Plan) => d.streams[1].start,
    hint: null,
  },
  {
    of: "a contribution's start",
    screenUnderTest: () => <AccountsSection />,
    card: /^Deferral/,
    label: "Starts",
    detail: "Start",
    options: OPTIONS.start,
    stored: () => contributions().start,
    set: (d: Plan, b: StreamBoundary) => {
      d.accounts[0].contributions[0].start = b;
    },
    read: (d: Plan) => d.accounts[0].contributions[0].start,
    hint: null,
  },
  {
    of: "a contribution's end",
    screenUnderTest: () => <AccountsSection />,
    card: /^Deferral/,
    label: "Ends",
    detail: "End",
    options: OPTIONS.end,
    stored: () => contributions().end,
    set: (d: Plan, b: StreamBoundary) => {
      d.accounts[0].contributions[0].end = b;
    },
    read: (d: Plan) => d.accounts[0].contributions[0].end,
    hint: /can't run past the owner's retirement/,
  },
  {
    of: "a one-time contribution's month",
    screenUnderTest: () => <AccountsSection />,
    card: /Rollover/,
    label: "Lands",
    detail: "Landing",
    options: OPTIONS.landing,
    stored: () => current().accounts[0].one_time_contributions[0].date,
    set: (d: Plan, b: StreamBoundary) => {
      d.accounts[0].one_time_contributions[0].date = b;
    },
    read: (d: Plan) => d.accounts[0].one_time_contributions[0].date,
    hint: null,
  },
];

describe.each(pickers)("the picker for $of", (picker) => {
  function open() {
    render(picker.screenUnderTest());
    const card = screen.getByText(picker.card, { selector: "legend" }).parentElement;
    const fields = within(card as HTMLElement);
    const select = () =>
      fields.getByRole<HTMLSelectElement>("combobox", { name: picker.label });
    return {
      fields,
      select,
      pick: (value: string) => userEvent.selectOptions(select(), value),
      // The month field is headed "Start month" and its two boxes say which.
      month: () =>
        fields.queryByRole("combobox", { name: `${picker.detail} month month` }),
      year: () =>
        fields.queryByRole("spinbutton", { name: `${picker.detail} month year` }),
      age: () => fields.queryByRole("spinbutton", { name: `${picker.detail} age` }),
    };
  }

  it("offers these choices, and stores and shows each one", async () => {
    const { select, pick, month, year, age } = open();
    expect([...select().options].map((o) => [o.value, o.text])).toEqual(picker.options);

    for (const [value] of picker.options) {
      // From the same place each time, so that nothing typed carries over.
      await pick(`Retirement:${alex.id}`);
      await pick(value);

      expect(picker.stored()).toEqual(chosen(value));
      expect(select().value).toBe(value);
      expect(Boolean(month())).toBe(value === "Date");
      expect(Boolean(year())).toBe(value === "Date");
      expect(Boolean(age())).toBe(value.startsWith("Age:"));

      const label = within(select().closest("label") as HTMLElement);
      expect(label.queryByRole("tooltip")?.textContent ?? null).toBe(resolved(value));
      const hint = label.queryByText((_, el) => el?.tagName === "SMALL");
      if (picker.hint) expect(hint?.textContent).toMatch(picker.hint);
      else expect(hint).toBeNull();
    }
  });

  it("takes a month typed under it", async () => {
    const { pick, month, year } = open();
    await pick("Date");

    await userEvent.selectOptions(month() as HTMLElement, "3");
    await userEvent.clear(year() as HTMLElement);
    await userEvent.type(year() as HTMLElement, "2041");

    expect(picker.stored()).toEqual({ Date: { year: 2041, month: 3 } });
  });

  it("takes an age typed under it, and keeps it for the other person", async () => {
    const { pick, age } = open();
    await pick(`Age:${alex.id}`);
    await userEvent.clear(age() as HTMLElement);
    await userEvent.type(age() as HTMLElement, "70");
    expect(picker.stored()).toEqual({ AtAge: [alex.id, 70] });

    await pick(`Age:${jordan.id}`);

    expect(picker.stored()).toEqual({ AtAge: [jordan.id, 70] });
  });

  // An edit made while the plan is being replaced is made again on the new
  // one, and has to go by what that one holds.
  it("works a choice out from the plan the edit is made on", async () => {
    const { pick } = open();
    await pick(`Retirement:${alex.id}`);
    await pick("Date");
    const newer = structuredClone(plan);
    picker.set(newer, { Date: { year: 2044, month: 7 } });

    lastEdit(newer);

    expect(picker.read(newer)).toEqual({ Date: { year: 2044, month: 7 } });
  });
});

describe("a new stream", () => {
  const added = () => current().streams.slice(plan.streams.length);
  const add = (button: string) =>
    userEvent.click(screen.getAllByRole("button", { name: button })[0]);

  it("is income for its person, until they retire", async () => {
    render(<PeopleSection />);
    await add("Add stream");

    expect(added()).toStrictEqual([
      {
        id: expect.stringMatching(/^stream-\d+$/),
        name: "New stream",
        owner: alex.id,
        direction: "Income",
        annual_amount: 0,
        start: "PlanStart",
        end: { AtRetirement: alex.id },
        growth: "Inflation",
        survivor_percentage: null,
        kind: "General",
      },
    ]);
  });

  it("is a single-life pension from retirement, with no COLA", async () => {
    render(<PeopleSection />);
    await add("Add pension");

    expect(added()).toStrictEqual([
      {
        id: expect.stringMatching(/^pension-\d+$/),
        name: "Pension",
        owner: alex.id,
        direction: "Income",
        annual_amount: 0,
        start: { AtRetirement: alex.id },
        end: { AtDeath: alex.id },
        growth: "None",
        survivor_percentage: null,
        kind: "Pension",
      },
    ]);
  });

  it("is a household expense for the whole plan", async () => {
    render(<SpendingSection />);
    await add("Add expense");

    expect(added()).toStrictEqual([
      {
        id: expect.stringMatching(/^stream-\d+$/),
        name: "New expense",
        owner: null,
        direction: "Expense",
        annual_amount: 0,
        start: "PlanStart",
        end: "PlanEnd",
        growth: "Inflation",
        survivor_percentage: null,
        kind: "General",
      },
    ]);
  });

  // Retirement spending, the fourth, is pinned in SpendingSection.test.tsx.
});
