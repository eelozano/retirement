import type { FilingStatus } from "../types/generated/FilingStatus";
import type { StateCode } from "../types/generated/StateCode";

/**
 * The investment strategies in risk order: the key each is stored under on
 * `StrategyRates`, the `AllocationRef` variant that selects it, and the name
 * it is shown under.
 *
 * Each tier's stock/bond mix comes from the engine's presets
 * (`strategy_stock_share`), the mix the shipped default figures describe and
 * a historical replay earns. A projection prices a strategy from its return
 * and volatility alone, so the mix is said only in a tooltip beside the
 * figures it explains, never in the account picker, where an edited return
 * would make it untrue.
 *
 * An ordered list rather than `Object.keys` over the rates, so nothing
 * starts rendering them alphabetically, and one source of truth for the
 * assumptions editor, the per-account picker and the report.
 */
export const STRATEGIES = [
  { key: "very_aggressive", variant: "VeryAggressive", label: "Very Aggressive" },
  { key: "aggressive", variant: "Aggressive", label: "Aggressive" },
  { key: "moderate", variant: "Moderate", label: "Moderate" },
  { key: "conservative", variant: "Conservative", label: "Conservative" },
  { key: "very_conservative", variant: "VeryConservative", label: "Very Conservative" },
] as const;

export type StrategyKey = (typeof STRATEGIES)[number]["key"];
export type StrategyVariant = (typeof STRATEGIES)[number]["variant"];

export const FILING_STATUS_OPTIONS: { value: FilingStatus; label: string }[] = [
  { value: "Single", label: "Single" },
  { value: "MarriedFilingJointly", label: "Married filing jointly" },
];

export const STATE_LABELS: Record<StateCode, string> = {
  Alabama: "Alabama",
  Alaska: "Alaska",
  Arizona: "Arizona",
  Arkansas: "Arkansas",
  California: "California",
  Colorado: "Colorado",
  Connecticut: "Connecticut",
  Delaware: "Delaware",
  Florida: "Florida",
  Georgia: "Georgia",
  Hawaii: "Hawaii",
  Idaho: "Idaho",
  Illinois: "Illinois",
  Indiana: "Indiana",
  Iowa: "Iowa",
  Kansas: "Kansas",
  Kentucky: "Kentucky",
  Louisiana: "Louisiana",
  Maine: "Maine",
  Maryland: "Maryland",
  Massachusetts: "Massachusetts",
  Michigan: "Michigan",
  Minnesota: "Minnesota",
  Mississippi: "Mississippi",
  Missouri: "Missouri",
  Montana: "Montana",
  Nebraska: "Nebraska",
  Nevada: "Nevada",
  NewHampshire: "New Hampshire",
  NewJersey: "New Jersey",
  NewMexico: "New Mexico",
  NewYork: "New York",
  NorthCarolina: "North Carolina",
  NorthDakota: "North Dakota",
  Ohio: "Ohio",
  Oklahoma: "Oklahoma",
  Oregon: "Oregon",
  Pennsylvania: "Pennsylvania",
  RhodeIsland: "Rhode Island",
  SouthCarolina: "South Carolina",
  SouthDakota: "South Dakota",
  Tennessee: "Tennessee",
  Texas: "Texas",
  Utah: "Utah",
  Vermont: "Vermont",
  Virginia: "Virginia",
  Washington: "Washington",
  WashingtonDc: "Washington, DC",
  WestVirginia: "West Virginia",
  Wisconsin: "Wisconsin",
  Wyoming: "Wyoming",
  Other: "Other / custom",
};

/** What the year's MAGI is called wherever it is shown — one definition,
 * named on screen (#186). */
export const MAGI_LABEL = "MAGI (ACA)";
