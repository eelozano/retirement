import type { Account } from "../types/generated/Account";
import type { Plan } from "../types/generated/Plan";
import type { StreamBoundary } from "../types/generated/StreamBoundary";
import type { YearMonth } from "../types/generated/YearMonth";
import { yearMonth } from "./format";
import { SS_TRUST_FUND_DEPLETION_YEAR } from "./socialSecurity";

// The knobs behind the What-if sandbox, and the pure function that turns the
// saved plan into the hypothetical one.
//
// Deliberately a plain function over a `Plan`, with no store, no IPC and no
// persistence: the sandbox's one invariant is that a hypothetical never
// reaches disk, and the cheapest way to keep it is for the code that builds
// one to have no way of writing anything. The overrides are held in memory
// (`store/whatIfStore.ts`) and `WhatIfScreen` feeds the draft to
// `runProjection`; the only path from here to a file is `promoteToScenario`,
// which the user asks for by name.

/** How far each knob can travel. Ranges, not validity: the retirement and
 * longevity knobs are clamped further per plan (see the bounds functions
 * below), since what is reachable there depends on the dates in the plan. */
export const MAX_RETIREMENT_SHIFT_YEARS = 10;
export const MAX_LIFE_SHIFT_YEARS = 15;
export const MIN_SPENDING_MULTIPLIER = 0.5;
export const MAX_SPENDING_MULTIPLIER = 1.5;
export const MAX_RETURN_SHIFT_BP = 300;
export const MIN_VOLATILITY_MULTIPLIER = 0.5;
export const MAX_VOLATILITY_MULTIPLIER = 2;
export const MAX_INFLATION_SHIFT_BP = 300;
export const MIN_SS_PAYABLE = 0.5;

/** Basis points to a decimal rate: 100 bp = 0.01. */
const BP = 10_000;

export interface WhatIfOverrides {
  /** Whole-year shift of a person's retirement date, keyed by person id. A
   * missing id means no shift. Whole years because V1 iterates annual
   * periods — a six-month shift would move the date without moving a period
   * boundary, which reads as a knob that does nothing. */
  retirementShiftYears: Record<string, number>;
  /** Scales every *expense* stream's `annual_amount`. Income is left alone:
   * this knob answers "what if we spent less", not "what if we earned less". */
  spendingMultiplier: number;
  /** Added to every strategy's expected return, in basis points. Moves the
   * deterministic projection and the center of the Monte Carlo fan together. */
  returnShiftBp: number;
  /** Scales every strategy's volatility. Monte Carlo only — the
   * deterministic projection reads `strategy_returns` and never
   * `strategy_volatility` (see `engine::run_deterministic`). */
  volatilityMultiplier: number;
  /** Added to the inflation assumption, in basis points, and to Social
   * Security's cost-of-living rates with it. */
  inflationShiftBp: number;
  /** Shifts every person's `life_expectancy_age` by the same whole number of
   * years — "what if we live to 100", the stress test that also moves the
   * survivor transition and the plan horizon with it. */
  lifeExpectancyShiftYears: number;
  /** Share of scheduled Social Security still paid once a cut starts, or
   * `null` to leave the plan's own assumption alone. Absolute rather than a
   * shift, unlike the knobs above, because "Social Security pays 77%" is the
   * sentence people actually say. The cut starts where the plan's own does,
   * or at the Trustees' depletion year when the plan assumes none. */
  ssPayableFraction: number | null;
}

/** Every knob at rest: the saved plan, unchanged. */
export const BASELINE: WhatIfOverrides = {
  retirementShiftYears: {},
  spendingMultiplier: 1,
  returnShiftBp: 0,
  volatilityMultiplier: 1,
  inflationShiftBp: 0,
  lifeExpectancyShiftYears: 0,
  ssPayableFraction: null,
};

/** True when the draft would be the saved plan. The sandbox reads the
 * store's own Monte Carlo result rather than re-running an identical one. */
export function isBaseline(o: WhatIfOverrides): boolean {
  return (
    o.spendingMultiplier === 1 &&
    o.returnShiftBp === 0 &&
    o.volatilityMultiplier === 1 &&
    o.inflationShiftBp === 0 &&
    o.lifeExpectancyShiftYears === 0 &&
    o.ssPayableFraction === null &&
    Object.values(o.retirementShiftYears).every((years) => years === 0)
  );
}

function monthIndex(date: YearMonth): number {
  return date.year * 12 + (date.month - 1);
}

function addYears(date: YearMonth, years: number): YearMonth {
  return { year: date.year + years, month: date.month };
}

type Rates = Plan["assumptions"]["strategy_returns"];

/** Every strategy's rate through `f`. Total, unlike the per-asset-class map
 * this replaced: all three strategies are always priced. */
function mapRates(rates: Rates, f: (rate: number) => number): Rates {
  return {
    very_aggressive: f(rates.very_aggressive),
    aggressive: f(rates.aggressive),
    moderate: f(rates.moderate),
    conservative: f(rates.conservative),
    very_conservative: f(rates.very_conservative),
  };
}

/** Applies the overrides to a plan already owned by the caller. The in-place
 * form exists for `promoteToScenario`, whose recipe mutates a draft the store
 * cloned for it. */
export function applyOverridesTo(draft: Plan, o: WhatIfOverrides): void {
  for (const person of draft.people) {
    const shift = o.retirementShiftYears[person.id] ?? 0;
    if (shift !== 0) person.retirement = addYears(person.retirement, shift);
    // `life_expectancy_age` is a `u8`: a negative age cannot be serialized at
    // all. The floor is a guard, not a policy — `lifeExpectancyShiftBounds`
    // is what keeps the knob inside a sensible range.
    person.life_expectancy_age = Math.max(
      1,
      person.life_expectancy_age + o.lifeExpectancyShiftYears,
    );
  }

  if (o.spendingMultiplier !== 1) {
    for (const stream of draft.streams) {
      if (stream.direction === "Expense") {
        stream.annual_amount *= o.spendingMultiplier;
      }
    }
  }

  const returnShift = o.returnShiftBp / BP;
  if (returnShift !== 0) {
    draft.assumptions.strategy_returns = mapRates(
      draft.assumptions.strategy_returns,
      // Not floored at zero: a conservative strategy at 2% shifted down
      // 300 bp is a real question, and the engine has no trouble with a
      // negative expected return.
      (rate) => rate + returnShift,
    );
  }

  if (o.volatilityMultiplier !== 1) {
    draft.assumptions.strategy_volatility = mapRates(
      draft.assumptions.strategy_volatility,
      (sigma) => sigma * o.volatilityMultiplier,
    );
  }

  const inflationShift = o.inflationShiftBp / BP;
  if (inflationShift !== 0) {
    draft.assumptions.inflation += inflationShift;
    // Social Security's yearly increase follows prices, so its rates move by
    // as much, keeping whatever gap the plan has to inflation (#232). A
    // pension's set increase is a term of the pension, and stays.
    draft.assumptions.social_security_cola += inflationShift;
    for (const benefit of draft.social_security) {
      if (benefit.cola_override !== null) benefit.cola_override += inflationShift;
    }
  }

  if (o.ssPayableFraction !== null) {
    const saved = draft.assumptions.social_security_reduction;
    draft.assumptions.social_security_reduction = {
      from: saved?.from ?? { year: SS_TRUST_FUND_DEPLETION_YEAR, month: 1 },
      payable_fraction: o.ssPayableFraction,
    };
  }
}

/** The share of Social Security the saved plan pays once its cut starts —
 * 1 when it assumes no cut. Where the knob's baseline tick sits. */
export function savedSsPayable(plan: Plan): number {
  return plan.assumptions.social_security_reduction?.payable_fraction ?? 1;
}

/** The year the knob's cut starts: the plan's own, else the Trustees'. */
export function ssCutYear(plan: Plan): number {
  return (
    plan.assumptions.social_security_reduction?.from.year ?? SS_TRUST_FUND_DEPLETION_YEAR
  );
}

/** The hypothetical plan: `plan` with the knobs applied, and nothing else
 * touched. Never mutates its argument. */
export function applyOverrides(plan: Plan, o: WhatIfOverrides): Plan {
  const draft: Plan = structuredClone(plan);
  applyOverridesTo(draft, o);
  return draft;
}

/** How far a knob can travel on this plan, in whole years. Always contains
 * zero: the saved plan is valid, so leaving a knob alone is always legal. */
export interface ShiftBounds {
  min: number;
  max: number;
}

/** A contribution that stops a retirement slider short of its ordinary range:
 * the account it goes into, and where it ends. */
export interface ContributionLimit {
  account: Account;
  end: StreamBoundary;
}

/** A retirement slider's range, with the contribution that sets either end of
 * it. An end set by the ordinary range or by a birth date has none. */
export interface RetirementShiftBounds extends ShiftBounds {
  minFrom?: ContributionLimit;
  maxFrom?: ContributionLimit;
}

/** Plan types whose contributions come out of an employer's payroll, and so
 * cannot outlive the owner's retirement. Mirrors `needs_employer` in
 * `engine::model::validation`. */
const EMPLOYER_PLAN_TYPES = new Set(["EmployerPlan", "Plan457b", "SimpleIra", "SepIra"]);

/** The month a contribution's end boundary resolves to for the purpose of
 * "must not be after the owner retires", or null when it moves with the
 * person being shifted (or is anchored before retirement anyway).
 *
 * `PlanEnd` and `AtDeath` are always past retirement and so cannot appear on
 * a valid employer-plan contribution; they return null here and are left to
 * the engine, which is the authority on validity either way. */
function fixedEndMonth(
  plan: Plan,
  end: StreamBoundary,
  shiftingPersonId: string,
): number | null {
  if (typeof end === "string") return null;
  if ("Date" in end) return monthIndex(end.Date);
  if ("AtRetirement" in end && end.AtRetirement !== shiftingPersonId) {
    const other = plan.people.find((p) => p.id === end.AtRetirement);
    return other ? monthIndex(other.retirement) : null;
  }
  // An age is fixed whoever is being shifted: it is measured from a birth
  // date, which the slider does not touch.
  if ("AtAge" in end) {
    const [personId, age] = end.AtAge;
    const other = plan.people.find((p) => p.id === personId);
    return other ? monthIndex(addYears(other.birth, age)) : null;
  }
  return null;
}

/**
 * How far this person's retirement date can move before the plan stops being
 * one the engine will accept.
 *
 * Clamping rather than showing validation errors: a slider that stops is a
 * better answer to "why can't I retire in 2029?" than a chart that vanishes
 * and a message where it used to be. The two rules replicated here are the
 * ones that are *about* a retirement date, both from
 * `engine::model::validation`:
 *
 * 1. Retirement must be after birth.
 * 2. An employer plan's contributions cannot end after its owner retires.
 *
 * They are a clamp, not a revalidation — the engine still validates the draft
 * and the sandbox still shows whatever it says, which is what covers any rule
 * not enumerated here.
 */
export function retirementShiftBounds(
  plan: Plan,
  personId: string,
): RetirementShiftBounds {
  const person = plan.people.find((p) => p.id === personId);
  if (!person) return { min: 0, max: 0 };

  const retirement = monthIndex(person.retirement);
  let min = -MAX_RETIREMENT_SHIFT_YEARS;
  let max = MAX_RETIREMENT_SHIFT_YEARS;
  let minFrom: ContributionLimit | undefined;
  let maxFrom: ContributionLimit | undefined;

  // Rule 1: strictly after birth, hence the +1 month.
  min = Math.max(min, Math.ceil((monthIndex(person.birth) + 1 - retirement) / 12));

  // Rule 2, in both directions: moving *this* person earlier can strand a
  // contribution to their own employer plan, and moving them later can
  // strand someone else's contribution that ends at this person's retirement.
  for (const account of plan.accounts) {
    if (!EMPLOYER_PLAN_TYPES.has(account.plan_type)) continue;
    for (const entry of account.contributions) {
      if (account.owner === personId) {
        const end = fixedEndMonth(plan, entry.end, personId);
        if (end === null) continue;
        const limit = Math.ceil((end - retirement) / 12);
        if (limit > min) {
          min = limit;
          minFrom = { account, end: entry.end };
        }
      } else if (
        typeof entry.end === "object" &&
        "AtRetirement" in entry.end &&
        entry.end.AtRetirement === personId
      ) {
        const owner = plan.people.find((p) => p.id === account.owner);
        if (!owner) continue;
        const limit = Math.floor((monthIndex(owner.retirement) - retirement) / 12);
        if (limit < max) {
          max = limit;
          maxFrom = { account, end: entry.end };
        }
      }
    }
  }

  // A valid plan satisfies every rule at zero. Pinning the range around zero
  // keeps that true even for a plan that reached here invalid.
  return { min: Math.min(0, min), max: Math.max(0, max), minFrom, maxFrom };
}

/** What to say beside a person's retirement slider when a contribution stops it
 * short of its ordinary range: a sentence for each end it does, else nothing.
 * The dates are the saved plan's, which is what `bounds` was worked out from,
 * so another person's retirement is called as saved: their slider may have
 * moved it. */
export function retirementLimitNotes(
  plan: Plan,
  personId: string,
  { minFrom, maxFrom }: RetirementShiftBounds,
): string[] {
  const person = plan.people.find((p) => p.id === personId);
  if (!person) return [];
  const byId = (id: string) => plan.people.find((p) => p.id === id);
  // An account can be left unnamed; Inputs calls it this.
  const called = (account: Account) => account.name.trim() || "Untitled account";
  const notes: string[] = [];

  if (minFrom) {
    const { account, end } = minFrom;
    let ends: string | null = null;
    if (typeof end !== "string") {
      if ("Date" in end) ends = `in ${yearMonth(end.Date)}`;
      if ("AtAge" in end) {
        const other = byId(end.AtAge[0]);
        if (other) ends = `in ${yearMonth(addYears(other.birth, end.AtAge[1]))}`;
      }
      if ("AtRetirement" in end) {
        const other = byId(end.AtRetirement);
        if (other) {
          ends = `when ${other.name} retires (${yearMonth(other.retirement)} as saved)`;
        }
      }
    }
    if (ends) {
      notes.push(
        `A contribution to ${called(account)} ends ${ends}, so ${person.name} can't retire before then here. Change it in Inputs.`,
      );
    }
  }

  // Only a contribution ending at this person's retirement, on someone else's
  // account, can stop a later one.
  const owner = maxFrom && byId(maxFrom.account.owner);
  if (maxFrom && owner) {
    notes.push(
      `${person.name} can't retire after ${owner.name} here (${yearMonth(owner.retirement)} as saved), because a contribution to ${called(maxFrom.account)} runs until ${person.name} retires. Change it in Inputs.`,
    );
  }

  return notes;
}

/**
 * How far the shared longevity knob can travel. One bound that has to hold
 * for everyone, since the knob moves the whole household together.
 *
 * The floor is stricter than validation, which only refuses a plan that
 * nobody outlives the start of: the knob keeps everyone alive for a year,
 * the minimum worth drawing.
 */
export function lifeExpectancyShiftBounds(plan: Plan): ShiftBounds {
  const start = monthIndex(plan.sim_config.start);
  let min = -MAX_LIFE_SHIFT_YEARS;

  for (const person of plan.people) {
    const death = monthIndex(person.birth) + person.life_expectancy_age * 12;
    min = Math.max(min, Math.ceil((start + 12 - death) / 12));
    // `u8`, so an age can never go to or below zero.
    min = Math.max(min, 1 - person.life_expectancy_age);
  }

  return { min: Math.min(0, min), max: MAX_LIFE_SHIFT_YEARS };
}

export interface WhatIfFit {
  overrides: WhatIfOverrides;
  /** True when a setting had to be dropped or changed. */
  moved: boolean;
}

/**
 * Knobs dialled against an earlier version of the plan, as far as `plan` can
 * still take them: a retirement shift for someone no longer on it is dropped,
 * and a knob now past its limit is pulled back to it. A range input shows such
 * a value at its limit while the draft goes on using the old one.
 *
 * Returns `o` itself when nothing needs doing.
 */
export function fitOverrides(plan: Plan, o: WhatIfOverrides): WhatIfFit {
  let moved = false;
  let changed = false;
  const within = (value: number, { min, max }: ShiftBounds) => {
    const fitted = Math.min(max, Math.max(min, value));
    if (fitted !== value) moved = changed = true;
    return fitted;
  };

  const retirementShiftYears: Record<string, number> = {};
  for (const [personId, years] of Object.entries(o.retirementShiftYears)) {
    if (plan.people.some((p) => p.id === personId)) {
      retirementShiftYears[personId] = within(
        years,
        retirementShiftBounds(plan, personId),
      );
    } else {
      changed = true;
      if (years !== 0) moved = true;
    }
  }

  const lifeExpectancyShiftYears = within(
    o.lifeExpectancyShiftYears,
    lifeExpectancyShiftBounds(plan),
  );

  let ssPayableFraction = o.ssPayableFraction;
  if (ssPayableFraction !== null) {
    const saved = savedSsPayable(plan);
    const fitted = within(ssPayableFraction, {
      min: Math.min(MIN_SS_PAYABLE, saved),
      max: 1,
    });
    // The plan may now say what the knob did, which is the knob at rest.
    ssPayableFraction = fitted === saved ? null : fitted;
    if (ssPayableFraction !== o.ssPayableFraction) changed = true;
  }

  if (!changed) return { overrides: o, moved };
  return {
    overrides: {
      ...o,
      retirementShiftYears,
      lifeExpectancyShiftYears,
      ssPayableFraction,
    },
    moved,
  };
}

/** A signed whole-percent reading of a multiplier: 0.9 → "−10%". Clearer
 * than "×0.90" for a knob whose whole point is the size of the change. */
function signedPercent(multiplier: number): string {
  const points = Math.round((multiplier - 1) * 100);
  return points >= 0 ? `+${points}%` : `−${-points}%`;
}

function signedBp(bp: number): string {
  return bp >= 0 ? `+${bp} bp` : `−${-bp} bp`;
}

function years(n: number): string {
  return `${n} ${Math.abs(n) === 1 ? "year" : "years"}`;
}

/**
 * One sentence per knob that is off its rest position — what the draft
 * actually differs by, in the reader's words rather than the field's.
 * Empty when nothing has moved.
 */
export function overrideLabels(plan: Plan, o: WhatIfOverrides): string[] {
  const labels: string[] = [];

  for (const person of plan.people) {
    const shift = o.retirementShiftYears[person.id] ?? 0;
    if (shift === 0) continue;
    labels.push(
      `${person.name} retires ${years(Math.abs(shift))} ${shift < 0 ? "earlier" : "later"}`,
    );
  }
  if (o.spendingMultiplier !== 1) {
    labels.push(`Spending ${signedPercent(o.spendingMultiplier)}`);
  }
  if (o.returnShiftBp !== 0) {
    labels.push(`Returns ${signedBp(o.returnShiftBp)} on every strategy`);
  }
  if (o.volatilityMultiplier !== 1) {
    labels.push(`Volatility ×${o.volatilityMultiplier.toFixed(2)}`);
  }
  if (o.inflationShiftBp !== 0) {
    labels.push(`Inflation ${signedBp(o.inflationShiftBp)}`);
  }
  if (o.lifeExpectancyShiftYears !== 0) {
    const n = Math.abs(o.lifeExpectancyShiftYears);
    labels.push(
      `Everyone lives ${years(n)} ${o.lifeExpectancyShiftYears < 0 ? "less" : "longer"}`,
    );
  }
  if (o.ssPayableFraction !== null) {
    labels.push(
      `Social Security pays ${Math.round(o.ssPayableFraction * 100)}% from ${ssCutYear(plan)}`,
    );
  }

  return labels;
}

/** A name for the scenario a hypothetical would become — the base plan plus
 * what was changed, so a promoted sandbox arrives in the switcher already
 * saying what it is. Editable: this is a starting point, not a decision. */
export function suggestScenarioName(plan: Plan, o: WhatIfOverrides): string {
  const parts: string[] = [];

  for (const person of plan.people) {
    const shift = o.retirementShiftYears[person.id] ?? 0;
    if (shift !== 0) {
      parts.push(`${person.name} retires ${shift > 0 ? "+" : "−"}${Math.abs(shift)}y`);
    }
  }
  if (o.spendingMultiplier !== 1)
    parts.push(`spending ${signedPercent(o.spendingMultiplier)}`);
  if (o.returnShiftBp !== 0) parts.push(`returns ${signedBp(o.returnShiftBp)}`);
  if (o.volatilityMultiplier !== 1)
    parts.push(`vol ×${o.volatilityMultiplier.toFixed(2)}`);
  if (o.inflationShiftBp !== 0) parts.push(`inflation ${signedBp(o.inflationShiftBp)}`);
  if (o.lifeExpectancyShiftYears !== 0) {
    const shift = o.lifeExpectancyShiftYears;
    parts.push(`lifespan ${shift > 0 ? "+" : "−"}${Math.abs(shift)}y`);
  }
  if (o.ssPayableFraction !== null) {
    parts.push(`Social Security ${Math.round(o.ssPayableFraction * 100)}%`);
  }

  return parts.length === 0 ? `${plan.name} copy` : `${plan.name} — ${parts.join(", ")}`;
}
