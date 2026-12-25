import { useEffect, useId, useRef, useState } from "react";
import { percentToRate, perMonth, rateToPercent } from "../../lib/format";
import type { YearMonth } from "../../types/generated/YearMonth";

// Small controlled field primitives shared by the input forms.
//
// Numeric inputs here are *buffered*: while the field has focus the user's
// literal keystrokes are held in local state and only committed upstream once
// they parse to an in-range value. A naively controlled numeric input fights
// the typist — clearing it snaps the old value back (the empty string parses
// to NaN, so nothing commits and React restores the DOM), and clamping a
// half-typed number rewrites the box mid-keystroke, so typing "95" into a
// min=50 field lands as "9595". Buffering also keeps a partial value like
// "2." intact long enough to finish typing "2.5".
//
// Two rules keep the stored figure what somebody meant by it. Only typing
// changes it: the box shows less than is stored (two decimals of a percent, a
// month of a year to the cent), so writing it back on leaving moved numbers
// nobody touched (#253). And while the box holds nothing that can be taken —
// empty, half a year, a decimal of an age — the figure from before the edit is
// back upstream at once, so quitting or switching from there keeps it (#254).

/**
 * Local edit buffer for a text-backed control.
 *
 * Renders `canonical` when idle; while focused it renders exactly what was
 * typed. Re-syncs from `canonical` whenever the upstream value changes and
 * the field is not being edited (e.g. loading a different plan).
 */
function useEditBuffer(canonical: string) {
  const [text, setText] = useState(canonical);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!editing) setText(canonical);
  }, [canonical, editing]);

  return { text, setText, editing, setEditing };
}

/** A figure typed in another unit than it is stored in. */
interface Unit {
  /** The figure as the box shows it, or `NaN` when there is none. */
  show: (stored: number) => number;
  read: (typed: number) => number;
}

const AS_STORED: Unit = { show: (n) => n, read: (n) => n };
/** Stored as a rate, typed as a percent. */
const PERCENT: Unit = {
  show: (rate) => Number.parseFloat(rateToPercent(rate)),
  read: percentToRate,
};
/** Stored per year, typed per month. */
const MONTHLY: Unit = { show: perMonth, read: (month) => month * 12 };

/** Called as an edit begins, for a field whose `onChange` cannot undo itself:
 * returns what does. */
type Remember = () => () => void;

/** Whole numbers only; a year is also refused, not limited, outside its range,
 * since "204" is not 1900. */
type Accepts = "whole" | "year";

/** Shared numeric input body: commit when valid, clamp once on blur. */
function BufferedNumberInput(props: {
  /** Ties the wrapping <label> to this input via htmlFor. */
  id?: string;
  ariaLabel: string;
  /** The stored figure, which is what an abandoned edit goes back to. */
  value: number;
  unit?: Unit;
  /** In the unit typed. */
  min: number;
  max?: number;
  step: number;
  accepts?: Accepts;
  /** Store a figure. Called only for something typed. */
  onChange: (value: number) => void;
  remember?: Remember;
}) {
  const { min, max, accepts, unit = AS_STORED } = props;
  const shown = unit.show(props.value);
  const buffer = useEditBuffer(Number.isFinite(shown) ? String(shown) : "");
  // From the first keystroke until the field is left.
  const edit = useRef<{ before: number; undo?: () => void; wrote: boolean } | null>(null);

  /** The number typed, or null when the text is not one this field takes. */
  const parse = (text: string) => {
    const n = text.trim() === "" ? Number.NaN : Number(text);
    if (!Number.isFinite(n)) return null;
    return accepts && !Number.isInteger(n) ? null : n;
  };
  const inRange = (n: number) => n >= min && (max === undefined || n <= max);

  const write = (typed: number) => {
    if (!edit.current) return;
    const { before } = edit.current;
    // The figure that was shown, typed again, is the one stored and not its
    // rounding.
    props.onChange(typed === unit.show(before) ? before : unit.read(typed));
    edit.current.wrote = true;
  };

  const putBack = () => {
    if (!edit.current?.wrote) return;
    if (edit.current.undo) edit.current.undo();
    else props.onChange(edit.current.before);
    edit.current.wrote = false;
  };

  return (
    <input
      id={props.id}
      type="number"
      inputMode={accepts ? "numeric" : "decimal"}
      aria-label={props.ariaLabel}
      value={buffer.text}
      step={props.step}
      min={min}
      max={max}
      onFocus={() => buffer.setEditing(true)}
      onChange={(e) => {
        const next = e.currentTarget.value;
        buffer.setEditing(true);
        buffer.setText(next);
        edit.current ??= {
          before: props.value,
          undo: props.remember?.(),
          wrote: false,
        };
        const typed = parse(next);
        if (typed !== null && inRange(typed)) write(typed);
        else putBack();
      }}
      onBlur={() => {
        buffer.setEditing(false);
        // A number out of range is limited now rather than mid-keystroke.
        // Everything else was settled as it was typed.
        const typed = parse(buffer.text);
        if (typed !== null && !inRange(typed) && accepts !== "year") {
          write(Math.min(max ?? Infinity, Math.max(min, typed)));
        }
        edit.current = null;
      }}
    />
  );
}

/**
 * A bare buffered dollar input, for a table cell whose column header is
 * already the label and where a wrapping `<label>` would only repeat it.
 * Same buffering as every other numeric field here — see the module note.
 */
export function AmountInput(props: {
  ariaLabel: string;
  value: number;
  onChange: (value: number) => void;
  step?: number;
  remember?: Remember;
}) {
  return (
    <BufferedNumberInput
      ariaLabel={props.ariaLabel}
      value={props.value}
      min={0}
      step={props.step ?? 1000}
      onChange={props.onChange}
      remember={props.remember}
    />
  );
}

export function TextField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Shown while the field is empty: an example of what goes there, never a
   * value the plan holds. */
  placeholder?: string;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
}) {
  return (
    <label className={props.hint ? "field field-with-hint" : "field"}>
      <span>
        {props.label}
        {props.tooltip && <InfoTooltip text={props.tooltip} />}
      </span>
      <input
        type="text"
        // Named explicitly rather than relying on the wrapping label: a
        // tooltip lives inside the label too, and would otherwise become
        // part of the control's accessible name — see SelectField.
        aria-label={props.label}
        value={props.value}
        placeholder={props.placeholder}
        onChange={(e) => props.onChange(e.currentTarget.value)}
      />
      {props.hint && <small className="field-hint">{props.hint}</small>}
    </label>
  );
}

export function NumberField(props: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  step?: number;
  min?: number;
  max?: number;
  accepts?: Accepts;
  /** `value` is a yearly figure, typed here per month. */
  monthly?: boolean;
  remember?: Remember;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
}) {
  const id = useId();
  return (
    <label className={props.hint ? "field field-with-hint" : "field"} htmlFor={id}>
      <span>
        {props.label}
        {props.tooltip && <InfoTooltip text={props.tooltip} />}
      </span>
      <BufferedNumberInput
        id={id}
        ariaLabel={props.label}
        value={props.value}
        unit={props.monthly ? MONTHLY : AS_STORED}
        min={props.min ?? 0}
        max={props.max}
        accepts={props.accepts}
        step={props.step ?? 1000}
        onChange={props.onChange}
        remember={props.remember}
      />
      {props.hint && <small className="field-hint">{props.hint}</small>}
    </label>
  );
}

/**
 * A dollar amount entered per month or per year, at the user's choice.
 *
 * `value`/`onChange` are always the **annual** figure — storage never
 * changes shape. The unit toggle is local component state: switching it
 * only changes how the same annual figure is displayed (month = annual/12,
 * rounded to the cent), never what is stored, so it resets to "year" on
 * remount and is never round-tripped through the plan.
 */
export function AmountField(props: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
}) {
  const id = useId();
  const [unit, setUnit] = useState<"year" | "month">("year");
  const min = props.min ?? 0;
  const step = props.step ?? 1000;
  const monthly = unit === "month";

  return (
    <label
      className={props.hint ? "field field-amount field-with-hint" : "field field-amount"}
      htmlFor={id}
    >
      <span>
        {props.label}
        {props.tooltip && <InfoTooltip text={props.tooltip} />}
      </span>
      <span className="field-group">
        <BufferedNumberInput
          id={id}
          ariaLabel={props.label}
          value={props.value}
          unit={monthly ? MONTHLY : AS_STORED}
          min={monthly ? min / 12 : min}
          max={props.max === undefined ? undefined : monthly ? props.max / 12 : props.max}
          step={monthly ? step / 12 : step}
          onChange={props.onChange}
        />
        <select
          aria-label={`${props.label} unit`}
          value={unit}
          onChange={(e) => setUnit(e.currentTarget.value as "year" | "month")}
        >
          <option value="year">/ yr</option>
          <option value="month">/ mo</option>
        </select>
      </span>
      {props.hint && <small className="field-hint">{props.hint}</small>}
    </label>
  );
}

export function PercentField(props: {
  label: string;
  /** Stored as a decimal rate (0.025 = 2.5%). */
  rate: number;
  onChange: (rate: number) => void;
  /** Display-percent bounds; default allows mild deflation, no upper cap. */
  minPercent?: number;
  maxPercent?: number;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
  remember?: Remember;
}) {
  const label = `${props.label} (%)`;
  const id = useId();
  return (
    <label className={props.hint ? "field field-with-hint" : "field"} htmlFor={id}>
      <span>
        {label}
        {props.tooltip && <InfoTooltip text={props.tooltip} />}
      </span>
      <BufferedNumberInput
        id={id}
        ariaLabel={label}
        value={props.rate}
        unit={PERCENT}
        min={props.minPercent ?? -25}
        max={props.maxPercent}
        step={0.1}
        onChange={props.onChange}
        remember={props.remember}
      />
      {props.hint && <small className="field-hint">{props.hint}</small>}
    </label>
  );
}

export function CheckboxField(props: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
}) {
  return (
    <label className="field field-checkbox">
      <input
        type="checkbox"
        // Named explicitly rather than relying on the wrapping label: a
        // tooltip lives inside the label too, and would otherwise become
        // part of the control's accessible name — see SelectField.
        aria-label={props.label}
        checked={props.checked}
        onChange={(e) => props.onChange(e.currentTarget.checked)}
      />
      <span>
        {props.label}
        {props.tooltip && <InfoTooltip text={props.tooltip} />}
      </span>
      {props.hint && <small className="field-hint">{props.hint}</small>}
    </label>
  );
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * Month + year entry as two explicit controls.
 *
 * Deliberately not `<input type="month">`: WebKit (and so the macOS and Linux
 * webviews Tauri runs in) has no native month picker and silently degrades it
 * to a text box holding "1983-08", where every keystroke is re-parsed and
 * re-padded — typing a digit produced "1983-085", which came back as month 85.
 * A select plus a number input has no unsupported-type fallback and no
 * half-typed string to misparse, so an out-of-range month is unrepresentable.
 *
 * A `<fieldset>` rather than a `<label>` because it wraps two controls; the
 * `<legend>` names the pair and each control keeps its own aria-label.
 */
export function YearMonthField(props: {
  label: string;
  value: YearMonth;
  onChange: (value: YearMonth) => void;
  minYear?: number;
  maxYear?: number;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
}) {
  const { year, month } = props.value;
  return (
    <fieldset
      className={
        props.hint ? "field field-yearmonth field-with-hint" : "field field-yearmonth"
      }
    >
      <legend>
        {props.label}
        {props.tooltip && <InfoTooltip text={props.tooltip} />}
      </legend>
      <span className="field-group">
        <select
          aria-label={`${props.label} month`}
          value={month}
          onChange={(e) => props.onChange({ year, month: Number(e.currentTarget.value) })}
        >
          {MONTH_NAMES.map((name, i) => (
            <option key={name} value={i + 1}>
              {name}
            </option>
          ))}
        </select>
        <BufferedNumberInput
          ariaLabel={`${props.label} year`}
          value={year}
          min={props.minYear ?? 1900}
          max={props.maxYear ?? 2200}
          step={1}
          accepts="year"
          onChange={(nextYear) => props.onChange({ year: nextYear, month })}
        />
      </span>
      {props.hint && <small className="field-hint">{props.hint}</small>}
    </fieldset>
  );
}

/**
 * A small "i" badge that reveals `text` on hover or keyboard focus, for a
 * fact worth surfacing right where a choice is made without spending a
 * permanent line of vertical space on it (unlike `field-hint`, which is
 * always visible and meant for longer, always-relevant explanation).
 *
 * A `<button>` so it is independently focusable and clickable without
 * activating the `<label>` it typically sits inside; the click itself does
 * nothing (`preventDefault`) — the tooltip is hover/focus-only — but
 * `preventDefault` is also what stops the label's own default action
 * (opening the control it labels) from firing as a side effect.
 */
export function InfoTooltip(props: { text: string }) {
  return (
    <span className="info-tooltip">
      <button
        type="button"
        className="info-tooltip-trigger"
        aria-label={`More info: ${props.text}`}
        onClick={(e) => e.preventDefault()}
      >
        i
      </button>
      <span className="info-tooltip-bubble" role="tooltip">
        {props.text}
      </span>
    </span>
  );
}

export function SelectField<T extends string>(props: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  /** What to call a stored value that is none of `options`. A `<select>`
   * would show its first option for one, and picking the option already shown
   * does nothing (#227). */
  otherLabel?: string;
  onChange: (value: T) => void;
  hint?: string;
  /** A fact shown on hover/focus of an "i" badge next to the label, rather
   * than as a permanent line under the control — see `InfoTooltip`. */
  tooltip?: string;
}) {
  const offered = props.options.some((o) => o.value === props.value);
  return (
    <label className={props.hint ? "field field-with-hint" : "field"}>
      <span>
        {props.label}
        {props.tooltip && <InfoTooltip text={props.tooltip} />}
      </span>
      <select
        // Named explicitly rather than relying on the wrapping label: a
        // hint lives inside the label too, and would otherwise become part
        // of the control's accessible name.
        aria-label={props.label}
        value={props.value}
        onChange={(e) => props.onChange(e.currentTarget.value as T)}
      >
        {!offered && (
          <option value={props.value}>{props.otherLabel ?? "No longer valid"}</option>
        )}
        {props.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {props.hint && <small className="field-hint">{props.hint}</small>}
    </label>
  );
}
