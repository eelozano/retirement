import type { FilingStatus } from "../types/generated/FilingStatus";
import type { StateTaxPreset } from "../types/generated/StateTaxPreset";
import type { StateTaxProfile } from "../types/generated/StateTaxProfile";

/** A preset's schedule for one filing status, as a copy the plan can own. */
export function presetFor(preset: StateTaxPreset, status: FilingStatus): StateTaxProfile {
  const profile =
    status === "Single" ? preset.profile.single : preset.profile.married_filing_jointly;
  return { ...profile, brackets: profile.brackets.map((b) => ({ ...b })) };
}

function sameFigures(a: StateTaxProfile, b: StateTaxProfile): boolean {
  return (
    a.standard_deduction === b.standard_deduction &&
    a.brackets.length === b.brackets.length &&
    a.brackets.every(
      (rung, i) => rung.up_to === b.brackets[i].up_to && rung.rate === b.brackets[i].rate,
    )
  );
}

/**
 * Whether a plan's state figures are still exactly a preset's, for either
 * filing status. Only then may a change of filing status replace them:
 * anything else was typed by the user or filled in by an earlier release, and
 * stays until they pick a state (#218).
 */
export function isUntouchedPreset(
  stateTax: StateTaxProfile,
  preset: StateTaxPreset,
): boolean {
  return (
    sameFigures(stateTax, preset.profile.single) ||
    sameFigures(stateTax, preset.profile.married_filing_jointly)
  );
}

/** What to say under the state picker about the figures it fills in. */
export function stateTaxHint(
  stateTax: StateTaxProfile,
  status: FilingStatus,
  preset: StateTaxPreset | undefined,
  stateName: string,
): string | undefined {
  if (stateTax.state === "Other" || !preset) return undefined;
  const parts = [
    preset.checked_tax_year === null
      ? `Picking ${stateName} fills in approximate single-filer figures from around 2025. They haven't been checked against the state's own.`
      : `Picking ${stateName} fills in approximate figures for tax year ${preset.checked_tax_year}.`,
    "Some states exempt retirement income that the app will tax.",
  ];
  if (preset.note) parts.push(preset.note);
  if (!sameFigures(stateTax, presetFor(preset, status))) {
    parts.push(
      `The figures below are different. To replace them, pick another state, then ${stateName} again.`,
    );
  }
  return parts.join(" ");
}
