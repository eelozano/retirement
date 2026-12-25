import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { YearMonth } from "../../types/generated/YearMonth";
import {
  AmountField,
  AmountInput,
  NumberField,
  PercentField,
  YearMonthField,
} from "./fields";

// These cover the "input fights the user while typing" class of bug: the
// fields are controlled and re-derived from the store on every keystroke, so
// a half-typed value must never be parsed, clamped, or reformatted back into
// the DOM mid-edit. Each test drives real keyboard input rather than firing a
// synthetic change event, because the bugs only appear across keystrokes.

/** Wrapper that owns state the way the real input sections do. */
function NumberHarness(props: { initial: number; min?: number }) {
  const [value, setValue] = useState(props.initial);
  return (
    <NumberField
      label="Amount"
      value={value}
      min={props.min}
      step={1}
      onChange={setValue}
    />
  );
}

function PercentHarness(props: { initial: number }) {
  const [rate, setRate] = useState(props.initial);
  return <PercentField label="Inflation" rate={rate} onChange={setRate} />;
}

function YearMonthHarness(props: { initial: YearMonth }) {
  const [value, setValue] = useState(props.initial);
  return <YearMonthField label="Born" value={value} onChange={setValue} />;
}

function AmountHarness(props: { initial: number }) {
  const [value, setValue] = useState(props.initial);
  return <AmountField label="Amount" value={value} onChange={setValue} />;
}

describe("NumberField", () => {
  it("can be cleared and retyped", async () => {
    const user = userEvent.setup();
    render(<NumberHarness initial={150000} />);
    const input = screen.getByLabelText("Amount");

    await user.clear(input);
    // The field must actually empty out — previously React restored the old
    // value the instant the box went blank, making it impossible to retype.
    expect(input).toHaveValue(null);

    await user.type(input, "1200");
    expect(input).toHaveValue(1200);
  });

  it("does not clamp while the user is still typing toward a valid value", async () => {
    const user = userEvent.setup();
    render(<NumberHarness initial={95} min={50} />);
    const input = screen.getByLabelText("Amount");

    await user.clear(input);
    // Typing "95" passes through "9", which is below min. Clamping that first
    // keystroke to 50 would rewrite the DOM and swallow the "5".
    await user.type(input, "95");
    expect(input).toHaveValue(95);
  });

  it("clamps to min on blur, not mid-keystroke", async () => {
    const user = userEvent.setup();
    render(<NumberHarness initial={95} min={50} />);
    const input = screen.getByLabelText("Amount");

    await user.clear(input);
    await user.type(input, "9");
    await user.tab();
    expect(input).toHaveValue(50);
  });
});

describe("PercentField", () => {
  it("allows typing a decimal value", async () => {
    const user = userEvent.setup();
    render(<PercentHarness initial={0.025} />);
    const input = screen.getByLabelText("Inflation (%)");

    await user.clear(input);
    // Reformatting on every keystroke used to erase the trailing "." the
    // moment it was typed, so a decimal could never be entered.
    await user.type(input, "2.5");
    expect(input).toHaveValue(2.5);
  });
});

describe("YearMonthField", () => {
  it("lets the year be retyped digit by digit without losing characters", async () => {
    const user = userEvent.setup();
    render(<YearMonthHarness initial={{ year: 1983, month: 8 }} />);
    const year = screen.getByLabelText("Born year");

    await user.clear(year);
    await user.type(year, "1990");
    expect(year).toHaveValue(1990);
  });

  it("edits the month independently of the year", async () => {
    const user = userEvent.setup();
    render(<YearMonthHarness initial={{ year: 1983, month: 8 }} />);
    const month = screen.getByLabelText("Born month");
    const year = screen.getByLabelText("Born year");

    await user.selectOptions(month, "6");
    expect(month).toHaveValue("6");
    expect(year).toHaveValue(1983);
  });

  it("never emits an out-of-range month", async () => {
    const seen: YearMonth[] = [];
    function Recording() {
      const [value, setValue] = useState<YearMonth>({ year: 1983, month: 8 });
      return (
        <YearMonthField
          label="Born"
          value={value}
          onChange={(next) => {
            seen.push(next);
            setValue(next);
          }}
        />
      );
    }
    const user = userEvent.setup();
    render(<Recording />);

    await user.clear(screen.getByLabelText("Born year"));
    await user.type(screen.getByLabelText("Born year"), "1990");
    await user.selectOptions(screen.getByLabelText("Born month"), "12");

    expect(seen.length).toBeGreaterThan(0);
    for (const value of seen) {
      expect(value.month).toBeGreaterThanOrEqual(1);
      expect(value.month).toBeLessThanOrEqual(12);
    }
  });
});

describe("AmountField", () => {
  it("in per-year mode (the default), typing is a plain pass-through", async () => {
    const user = userEvent.setup();
    render(<AmountHarness initial={1000} />);
    const input = screen.getByLabelText("Amount");

    await user.clear(input);
    await user.type(input, "5000");
    expect(input).toHaveValue(5000);
  });

  it("in per-month mode, typing 200 commits an annual figure of 2400", async () => {
    const seen: number[] = [];
    function Recording() {
      const [value, setValue] = useState(0);
      return (
        <AmountField
          label="Amount"
          value={value}
          onChange={(next) => {
            seen.push(next);
            setValue(next);
          }}
        />
      );
    }
    const user = userEvent.setup();
    render(<Recording />);

    await user.selectOptions(screen.getByLabelText("Amount unit"), "month");
    const input = screen.getByLabelText("Amount");
    await user.clear(input);
    await user.type(input, "200");

    expect(seen[seen.length - 1]).toBe(2400);
  });

  it("re-displays the same annual figure when switching units", async () => {
    const user = userEvent.setup();
    render(<AmountHarness initial={2400} />);
    const input = screen.getByLabelText("Amount");
    const unit = screen.getByLabelText("Amount unit");
    expect(input).toHaveValue(2400);

    await user.selectOptions(unit, "month");
    expect(input).toHaveValue(200);

    await user.selectOptions(unit, "year");
    expect(input).toHaveValue(2400);
  });
});

// A `.nan` or an empty value in a plan file arrives as `null` (#228). It has
// to stay blank: read as 0, leaving the field would store a figure nobody
// typed and clear the message saying it needs one.
describe("a figure that is blank", () => {
  const blank = null as unknown as number;

  async function clickInAndTabOut(label: string) {
    const user = userEvent.setup();
    await user.click(screen.getByLabelText(label));
    await user.tab();
  }

  it("shows an empty percentage and stores nothing", async () => {
    const onChange = vi.fn();
    render(<PercentField label="Inflation" rate={blank} onChange={onChange} />);
    expect(screen.getByLabelText("Inflation (%)")).toHaveValue(null);
    await clickInAndTabOut("Inflation (%)");
    expect(screen.getByLabelText("Inflation (%)")).toHaveValue(null);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows an empty amount per month and stores nothing", async () => {
    const onChange = vi.fn();
    render(<AmountField label="Amount" value={blank} onChange={onChange} />);
    await userEvent.selectOptions(screen.getByLabelText("Amount unit"), "month");
    expect(screen.getByLabelText("Amount")).toHaveValue(null);
    await clickInAndTabOut("Amount");
    expect(onChange).not.toHaveBeenCalled();
  });
});

// Leaving a field used to write what it showed back (#253), and it shows less
// than it holds: two decimals of a percent, a month of a year to the cent.
describe("leaving a field nothing was typed into", () => {
  const onChange = vi.fn();
  beforeEach(() => onChange.mockReset());

  async function clickInAndTabOut(label: string) {
    const user = userEvent.setup();
    await user.click(screen.getByLabelText(label));
    await user.tab();
  }

  const fields: [string, string, () => ReactElement][] = [
    ["a number", "F", () => <NumberField label="F" value={1234.5} onChange={onChange} />],
    [
      "a figure under its minimum",
      "F",
      () => <NumberField label="F" value={10} min={50} onChange={onChange} />,
    ],
    [
      "a percentage",
      "F (%)",
      () => <PercentField label="F" rate={0.03125} onChange={onChange} />,
    ],
    ["an amount", "F", () => <AmountField label="F" value={1} onChange={onChange} />],
    [
      "a bare amount",
      "F",
      () => <AmountInput ariaLabel="F" value={5} onChange={onChange} />,
    ],
    [
      "a year",
      "F year",
      () => (
        <YearMonthField label="F" value={{ year: 1983, month: 8 }} onChange={onChange} />
      ),
    ],
  ];

  it.each(fields)("stores nothing for %s", async (_, label, field) => {
    render(field());
    await clickInAndTabOut(label);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows a yearly figure as its month, to the cent", () => {
    render(<NumberField label="F" value={17_500} monthly onChange={onChange} />);
    expect(screen.getByLabelText("F")).toHaveValue(1458.33);
  });

  it("stores nothing for an amount per month", async () => {
    render(<AmountField label="F" value={10_000} onChange={onChange} />);
    await userEvent.selectOptions(screen.getByLabelText("F unit"), "month");
    expect(screen.getByLabelText("F")).toHaveValue(833.33);
    await clickInAndTabOut("F");
    expect(onChange).not.toHaveBeenCalled();
  });
});

/** What a field holds after each change, starting from `initial`. */
function holding(
  initial: number,
  field: (value: number, set: (n: number) => void) => ReactElement,
) {
  const held = { value: initial };
  function Harness() {
    const [value, setValue] = useState(initial);
    held.value = value;
    return field(value, setValue);
  }
  render(<Harness />);
  return held;
}

describe("a field left empty, half typed or refused", () => {
  it("holds the figure it had while the box is empty, and shows it on leaving", async () => {
    const user = userEvent.setup();
    const held = holding(150_000, (value, set) => (
      <NumberField label="F" value={value} onChange={set} />
    ));
    const box = screen.getByLabelText("F");
    await user.click(box);
    await user.keyboard("{End}{Backspace>6/}");
    expect(box).toHaveValue(null);
    expect(held.value).toBe(150_000);

    await user.tab();
    expect(box).toHaveValue(150_000);
    expect(held.value).toBe(150_000);
  });

  it("takes a figure typed after the box was emptied", async () => {
    const user = userEvent.setup();
    const held = holding(150_000, (value, set) => (
      <NumberField label="F" value={value} onChange={set} />
    ));
    const box = screen.getByLabelText("F");
    await user.clear(box);
    await user.type(box, "0");
    await user.tab();
    expect(held.value).toBe(0);
  });

  it.each(["204", "2500", "1", "1990.5", ""])(
    "keeps the year that was there when '%s' is left in the box",
    async (typed) => {
      const user = userEvent.setup();
      const held = holding(1983, (year, set) => (
        <YearMonthField
          label="F"
          value={{ year, month: 8 }}
          onChange={(next) => set(next.year)}
        />
      ));
      const box = screen.getByLabelText("F year");
      await user.clear(box);
      if (typed !== "") await user.type(box, typed);
      expect(held.value).toBe(1983);
      await user.tab();
      expect(box).toHaveValue(1983);
      expect(held.value).toBe(1983);
    },
  );

  it("goes back to the year before the edit when a typed one is cut short", async () => {
    const user = userEvent.setup();
    const held = holding(2040, (year, set) => (
      <YearMonthField
        label="F"
        value={{ year, month: 1 }}
        onChange={(next) => set(next.year)}
      />
    ));
    const box = screen.getByLabelText("F year");
    await user.clear(box);
    await user.type(box, "2045");
    expect(held.value).toBe(2045);

    await user.keyboard("{Backspace}");
    expect(held.value).toBe(2040);
    await user.tab();
    expect(box).toHaveValue(2040);
  });

  it("limits a figure that is not a year, as before", async () => {
    const user = userEvent.setup();
    const held = holding(10, (value, set) => (
      <NumberField label="F" value={value} min={0} max={100} onChange={set} />
    ));
    const box = screen.getByLabelText("F");
    await user.clear(box);
    await user.type(box, "500");
    await user.tab();
    expect(held.value).toBe(100);

    await user.clear(box);
    await user.type(box, "-5");
    await user.tab();
    expect(held.value).toBe(0);
  });

  // A half-typed or pasted "$1,000" is not a number to the box, which gives
  // the field an empty string for it.
  it("keeps the figure when something that is not a number is pasted", async () => {
    const user = userEvent.setup();
    const held = holding(150_000, (value, set) => (
      <NumberField label="F" value={value} onChange={set} />
    ));
    await user.clear(screen.getByLabelText("F"));
    await user.paste("$1,000");
    await user.tab();
    expect(held.value).toBe(150_000);
    expect(screen.getByLabelText("F")).toHaveValue(150_000);
  });

  it("puts back a percentage as it was stored, not as it was shown", async () => {
    const user = userEvent.setup();
    const held = holding(0.03125, (rate, set) => (
      <PercentField label="F" rate={rate} onChange={set} />
    ));
    const box = screen.getByLabelText("F (%)");
    await user.clear(box);
    await user.tab();
    expect(held.value).toBe(0.03125);
  });

  it("puts back the stored figure when the one shown is typed again", async () => {
    const user = userEvent.setup();
    const held = holding(10_000, (value, set) => (
      <AmountField label="F" value={value} onChange={set} />
    ));
    await user.selectOptions(screen.getByLabelText("F unit"), "month");
    const box = screen.getByLabelText("F");
    await user.clear(box);
    await user.type(box, "900");
    expect(held.value).toBe(10_800);

    await user.clear(box);
    await user.type(box, "833.33");
    await user.tab();
    expect(held.value).toBe(10_000);
  });

  it("leaves a blank figure blank when it is typed into and emptied", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <PercentField label="F" rate={null as unknown as number} onChange={onChange} />,
    );
    const box = screen.getByLabelText("F (%)");
    await user.type(box, "0");
    expect(onChange).toHaveBeenLastCalledWith(0);
    await user.clear(box);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
});
