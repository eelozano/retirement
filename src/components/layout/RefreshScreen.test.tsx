import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadPlanNamed, type RefreshRequest } from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import { planSummary } from "../../test/fixtures";
import type { Household } from "../../types/generated/Household";
import type { Plan } from "../../types/generated/Plan";
import { RefreshScreen } from "./RefreshScreen";

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  loadPlanNamed: vi.fn(),
}));

// The screen's job is to send the right request: a dated set of readings, and
// only the rates the user actually answered. Everything about what those
// readings then *do* is pinned in Rust (src-tauri/src/refresh.rs) — here we
// only care that the sitting is described faithfully.

const plan = {
  id: "base-plan",
  name: "Base plan",
  people: [{ id: "alex", name: "Alex", birth: { year: 1983, month: 8 } }],
  accounts: [
    {
      id: "taxable-brokerage",
      name: "Taxable Brokerage",
      owner: "alex",
      balance: 150_000,
      cost_basis: 110_000,
      contributions: [],
      one_time_contributions: [],
    },
    {
      id: "alex-401k",
      name: "Alex 401(k)",
      owner: "alex",
      balance: 400_000,
      cost_basis: null,
      contributions: [],
      one_time_contributions: [],
    },
  ],
  streams: [
    {
      id: "alex-salary",
      name: "Alex salary",
      owner: "alex",
      direction: "Income",
      annual_amount: 140_000,
      growth: "Inflation",
    },
  ],
  social_security: [],
  assumptions: { inflation: 0.025 },
  sim_config: { start: { year: 2026, month: 1 }, display_real_dollars: false },
} as unknown as Plan;

const household = {
  id: "base-plan",
  name: "The Rivera household",
  as_of: { year: 2026, month: 1 },
  people: [{ id: "alex", name: "Alex", birth: { year: 1983, month: 8 } }],
  accounts: [
    {
      id: "taxable-brokerage",
      observations: [
        { as_of: { year: 2026, month: 1 }, balance: 150_000, cost_basis: 110_000 },
      ],
    },
    {
      id: "alex-401k",
      observations: [
        { as_of: { year: 2025, month: 4 }, balance: 400_000, cost_basis: null },
      ],
    },
  ],
  social_security: [],
} as unknown as Household;

const refreshHousehold =
  vi.fn<(request: Omit<RefreshRequest, "scenario_id">) => Promise<void>>();

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date("2026-12-04T12:00:00"));
  refreshHousehold.mockReset();
  vi.mocked(loadPlanNamed).mockReset();
  refreshHousehold.mockResolvedValue(undefined);
  usePlanStore.setState({
    plan: structuredClone(plan),
    household: structuredClone(household),
    scenarios: [planSummary("base-plan", "Base plan", { household_id: "base-plan" })],
    refreshHousehold,
  } as Partial<ReturnType<typeof usePlanStore.getState>> as never);
});

/** Gives the household these scenarios besides the open one, each a copy of
 * the open plan as `edit` leaves it. */
function branch(siblings: Record<string, (plan: Plan) => void>) {
  const plans = Object.fromEntries(
    Object.entries(siblings).map(([id, edit]) => {
      const sibling = structuredClone(usePlanStore.getState().plan as Plan);
      sibling.id = id;
      sibling.name = `Named ${id}`;
      edit(sibling);
      return [id, sibling];
    }),
  );
  vi.mocked(loadPlanNamed).mockImplementation(async (id) => plans[id]);
  usePlanStore.setState({
    scenarios: ["base-plan", ...Object.keys(siblings)].map((id) =>
      planSummary(id, id, { household_id: "base-plan" }),
    ),
  } as Partial<ReturnType<typeof usePlanStore.getState>> as never);
}

const unchanged = () => {};

function sent(): Omit<RefreshRequest, "scenario_id"> {
  expect(refreshHousehold).toHaveBeenCalledTimes(1);
  const [request] = refreshHousehold.mock.calls[0] ?? [];
  if (!request) throw new Error("the screen sent no request");
  return request;
}

async function record() {
  await userEvent.click(screen.getByRole("button", { name: /^Record balances as of/ }));
}

describe("RefreshScreen", () => {
  it("dates the sitting this month by default, and says so on the button", () => {
    render(<RefreshScreen />);
    expect(
      screen.getByRole("button", { name: "Record balances as of Dec 2026" }),
    ).toBeTruthy();
  });

  it("offers no month before the balances on file", async () => {
    render(<RefreshScreen />);
    const picker = screen.getByLabelText("Balances as of") as HTMLSelectElement;
    const offered = [...picker.options].map((o) => o.textContent);
    expect(offered[0]).toBe("Dec 2026");
    expect(offered[offered.length - 1]).toBe("Jan 2026");
    expect(offered).not.toContain("Dec 2025");
  });

  it("shows each account's last reading and the month it was read", () => {
    render(<RefreshScreen />);
    // A partially refreshed household has accounts at different ages, which
    // is exactly what the previous-figure column is for (#110).
    const rows = screen.getAllByRole("row");
    const cell = (name: string) =>
      rows.find((r) => r.textContent?.includes(name))?.textContent ?? "";
    expect(cell("Taxable Brokerage")).toContain("$150,000");
    expect(cell("Taxable Brokerage")).toContain("Jan 2026");
    expect(cell("Alex 401(k)")).toContain("Apr 2025");
  });

  it("sends every account, so the backend decides which ones actually changed", async () => {
    render(<RefreshScreen />);
    await userEvent.clear(screen.getByLabelText("Taxable Brokerage balance"));
    await userEvent.type(screen.getByLabelText("Taxable Brokerage balance"), "165000");
    await record();

    expect(sent().as_of).toEqual({ year: 2026, month: 12 });
    expect(sent().accounts).toEqual([
      { id: "taxable-brokerage", balance: 165_000, cost_basis: 110_000 },
      // Untouched, and still sent: "unchanged" is a comparison the ledger
      // makes, not a claim this screen gets to assert.
      { id: "alex-401k", balance: 400_000, cost_basis: null },
    ]);
  });

  it("sends no rate change for a figure left alone", async () => {
    render(<RefreshScreen />);
    await record();
    expect(sent().rates).toEqual([]);
  });

  it("offers the grown figure and sends it only when it is chosen", async () => {
    render(<RefreshScreen />);
    // Eleven months of 2.5% on $140,000.
    const grow = screen.getByRole("radio", { name: "Grow to $143,205" });
    await userEvent.click(grow);
    await record();

    expect(sent().rates).toEqual([
      {
        target: { Stream: { id: "alex-salary" } },
        amount: 143_205,
        sibling_ids: [],
      },
    ]);
  });

  it("sends a retyped figure as typed", async () => {
    render(<RefreshScreen />);
    const field = screen.getByLabelText("Alex salary new amount");
    await userEvent.clear(field);
    await userEvent.type(field, "152000");
    await record();
    expect(sent().rates[0].amount).toBe(152_000);
  });

  it("keeps a Grow answer when the box beside it is only passed through", async () => {
    render(<RefreshScreen />);
    const grow = screen.getByRole("radio", { name: "Grow to $143,205" });
    await userEvent.click(grow);
    await userEvent.click(screen.getByLabelText("Alex salary new amount"));
    await userEvent.tab();

    expect((grow as HTMLInputElement).checked).toBe(true);
    await record();
    expect(sent().rates[0]?.amount).toBe(143_205);
  });

  it("goes back to the answer it had when the new amount is left empty", async () => {
    render(<RefreshScreen />);
    const grow = screen.getByRole("radio", { name: "Grow to $143,205" });
    await userEvent.click(grow);
    const field = screen.getByLabelText("Alex salary new amount");
    await userEvent.click(field);
    await userEvent.keyboard("{End}{Backspace>6/}");
    await userEvent.tab();

    expect((grow as HTMLInputElement).checked).toBe(true);
    expect(field).toHaveValue(140_000);
  });

  it("keeps the sibling offer out of a household with one scenario", () => {
    render(<RefreshScreen />);
    expect(screen.queryByText(/Apply to the/)).toBeNull();
  });

  it("offers the sibling rule per rate once the household has branched", async () => {
    branch({ "retire-early": unchanged });
    render(<RefreshScreen />);

    // Only on a rate that is actually changing — there is nothing to copy
    // across from a figure being kept.
    expect(screen.queryByText(/Apply to the 1 other scenario/)).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: "Grow to $143,205" }));
    await userEvent.click(await screen.findByRole("checkbox"));
    await record();
    expect(sent().rates[0].sibling_ids).toEqual(["retire-early"]);
  });

  it("counts, and names, only the scenarios whose figure is the same", async () => {
    branch({
      "retire-early": unchanged,
      "lower-pay": (p) => {
        p.streams[0].annual_amount = 120_000;
      },
      "no-salary": (p) => {
        p.streams = [];
      },
      leaner: unchanged,
    });
    render(<RefreshScreen />);
    await userEvent.click(screen.getByRole("radio", { name: "Grow to $143,205" }));
    await userEvent.click(
      await screen.findByRole("checkbox", {
        name: "Apply to the 2 other scenarios whose figure is the same: “Named retire-early”, “Named leaner”",
      }),
    );
    await record();
    expect(sent().rates[0].sibling_ids).toEqual(["retire-early", "leaner"]);
  });

  it("makes no sibling offer when no other scenario has the same figure", async () => {
    branch({
      "lower-pay": (p) => {
        p.streams[0].annual_amount = 120_000;
      },
    });
    render(<RefreshScreen />);
    await userEvent.click(screen.getByRole("radio", { name: "Grow to $143,205" }));
    await waitFor(() => expect(loadPlanNamed).toHaveBeenCalledWith("lower-pay"));
    expect(screen.queryByRole("checkbox")).toBeNull();
    await record();
    expect(sent().rates[0].sibling_ids).toEqual([]);
  });

  it("does not grow a figure into a scenario that holds it flat", async () => {
    branch({
      "retire-early": unchanged,
      "no-raises": (p) => {
        p.streams[0].growth = "None";
      },
    });
    render(<RefreshScreen />);
    await userEvent.click(screen.getByRole("radio", { name: "Grow to $143,205" }));
    await userEvent.click(
      await screen.findByRole("checkbox", {
        name: "Apply to the 1 other scenario whose figure is the same: “Named retire-early”",
      }),
    );
    expect(
      screen.getByText(
        "1 other scenario holds this figure as fixed dollars, so growing it leaves that one alone: “Named no-raises”",
      ),
    ).toBeTruthy();
    await record();
    expect(sent().rates[0].sibling_ids).toEqual(["retire-early"]);
  });

  it("copies a retyped figure into a scenario that holds it flat too", async () => {
    branch({
      "no-raises": (p) => {
        p.streams[0].growth = "None";
      },
    });
    render(<RefreshScreen />);
    const field = screen.getByLabelText("Alex salary new amount");
    await userEvent.clear(field);
    await userEvent.type(field, "152000");
    await userEvent.click(await screen.findByRole("checkbox"));
    await record();
    expect(sent().rates[0].sibling_ids).toEqual(["no-raises"]);
  });

  it("keeps a refused refresh on this screen, with what was typed intact", async () => {
    refreshHousehold.mockRejectedValueOnce(
      new Error("June 2026 is before the balances on file"),
    );
    render(<RefreshScreen />);
    await userEvent.clear(screen.getByLabelText("Taxable Brokerage balance"));
    await userEvent.type(screen.getByLabelText("Taxable Brokerage balance"), "165000");
    await record();

    expect(screen.getByRole("alert").textContent).toContain(
      "before the balances on file",
    );
    expect(
      (screen.getByLabelText("Taxable Brokerage balance") as HTMLInputElement).value,
    ).toBe("165000");
  });

  it("shows birth months without offering to edit them", () => {
    render(<RefreshScreen />);
    expect(screen.getByText("born Aug 1983")).toBeTruthy();
    expect(
      screen.queryByLabelText(/birth/i, { selector: "input, select, textarea" }),
    ).toBeNull();
  });
});

describe("RefreshScreen and amounts that stay flat", () => {
  const show = (edit: (plan: Plan) => void) => {
    const edited = structuredClone(plan);
    edit(edited);
    usePlanStore.setState({ plan: edited });
    return render(<RefreshScreen />);
  };

  /** The one rate row, or the one named. */
  const row = (label = "Alex salary") =>
    within(screen.getByRole("group", { name: label }).closest("li") as HTMLElement);

  const flatSalary = (p: Plan) => {
    p.streams[0].growth = "None";
  };

  it("offers no growth on a flat stream, and still takes a new figure", async () => {
    show(flatSalary);
    expect(screen.queryByRole("radio", { name: /^Grow to/ })).toBeNull();
    expect(row().getByRole("radio", { name: "Keep $140,000" })).toBeTruthy();
    expect(row().getByText("Fixed dollars")).toBeTruthy();

    const field = screen.getByLabelText("Alex salary new amount");
    await userEvent.clear(field);
    await userEvent.type(field, "152000");
    await record();
    expect(sent().rates[0].amount).toBe(152_000);
  });

  it("offers no growth on a flat one-time amount", () => {
    show((p) => {
      p.accounts[0].one_time_contributions = [
        {
          id: "house-sale",
          name: "House sale",
          amount: 350_000,
          growth: "None",
          date: { Date: { year: 2035, month: 6 } },
        },
      ];
    });
    expect(row("House sale").queryByRole("radio", { name: /^Grow to/ })).toBeNull();
    expect(row("House sale").getByText("Fixed dollars")).toBeTruthy();
    // The inflation-growing salary beside it is offered growth as before.
    expect(row().getByRole("radio", { name: "Grow to $143,205" })).toBeTruthy();
  });

  it("offers no growth on a flat contribution", () => {
    show((p) => {
      p.accounts[0].contributions = [
        {
          id: "transfer",
          name: "Auto-invest",
          rule: { FlatAmount: { amount: 12_000, growth: "None" } },
          start: "PlanStart",
          end: "PlanEnd",
        },
      ];
    });
    expect(row("Auto-invest").queryByRole("radio", { name: /^Grow to/ })).toBeNull();
  });

  // A pension's amount is its first check, and its COLA counts from that
  // month rather than from the plan's start, until it is in payment.
  const pensionFrom = (month: number) => (p: Plan) => {
    Object.assign(p.streams[0], {
      kind: "Pension",
      growth: { Fixed: 0.02 },
      start: { Date: { year: 2026, month } },
    });
  };

  it("offers no growth on a pension that has not started paying", () => {
    show(pensionFrom(12));
    expect(screen.queryByRole("radio", { name: /^Grow to/ })).toBeNull();
    expect(row().getByText("Set at its first payment, Dec 2026")).toBeTruthy();
  });

  it("follows the month picked, and drops a growth answer it no longer offers", async () => {
    show(pensionFrom(6));
    // In payment by December, so re-stated like any stream.
    await userEvent.click(screen.getByRole("radio", { name: "Grow to $143,205" }));
    await userEvent.selectOptions(screen.getByLabelText("Balances as of"), "2026-3");
    expect(screen.queryByRole("radio", { name: /^Grow to/ })).toBeNull();
    expect(
      (row().getByRole("radio", { name: "Keep $140,000" }) as HTMLInputElement).checked,
    ).toBe(true);
    await record();
    expect(sent().rates).toEqual([]);
  });

  it("says nothing buys less when every figure is flat", () => {
    show(flatSalary);
    expect(screen.queryByText(/buy about/)).toBeNull();
    expect(
      screen.getByText(/pays the same dollars whenever the plan starts/),
    ).toBeTruthy();
  });

  it("leaves flat figures out of the buys-less wording when others grow", () => {
    show((p) => {
      p.streams.push({ ...p.streams[0], id: "rent", name: "Rent", growth: "None" });
    });
    expect(screen.getByText(/except those marked fixed dollars/)).toBeTruthy();
    expect(screen.getByText(/buy about/)).toBeTruthy();
  });

  it("keeps the wording as it was when nothing is flat", () => {
    show(unchanged);
    expect(screen.getByText(/re-states each of them/)).toBeTruthy();
    expect(screen.queryByText(/fixed dollars/i)).toBeNull();
  });
});
