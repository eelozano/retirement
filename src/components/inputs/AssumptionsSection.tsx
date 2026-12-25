import { currencyCompact, ratePercent } from "../../lib/format";
import { medianCompoundedReturn, realReturn, stockBondMix } from "../../lib/returns";
import {
  SS_TRUST_FUND_DEPLETION_YEAR,
  SS_TRUSTEES_PAYABLE_FRACTION,
} from "../../lib/socialSecurity";
import { isUntouchedPreset, presetFor, stateTaxHint } from "../../lib/stateTax";
import { usePlanStore } from "../../store/planStore";
import type { FilingStatus } from "../../types/generated/FilingStatus";
import type { Plan } from "../../types/generated/Plan";
import type { StateCode } from "../../types/generated/StateCode";
import { unofferedAccount } from "./accountContribution";
import { BoundaryDetail } from "./BoundaryDetail";
import {
  CheckboxField,
  InfoTooltip,
  PercentField,
  SelectField,
  YearMonthField,
} from "./fields";
import { boundaryOptions, boundaryToChoice, choiceToBoundary } from "./streamBoundary";
import { TaxBracketEditor } from "./TaxBracketEditor";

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

const STATE_OPTIONS = (Object.keys(STATE_LABELS) as StateCode[]).map((value) => ({
  value,
  label: STATE_LABELS[value],
}));

/**
 * Sweep start, offered as the same boundary vocabulary the stream editors
 * use — plus "never", which is what `sweep_surplus_from: null` means. Plan
 * end and the death boundaries are left out: a sweep that starts when the
 * plan does is "always", one that starts when it ends is nothing, and a
 * sweep beginning at a death answers a question nobody is asking.
 */
const NEVER = "Never";

const SWEEP_OPTIONS = (plan: Plan) => [
  // Read as a sentence with the field label: "Invest leftover cash from
  // never / plan start / Alex retires". Kept short because the select is
  // the same fixed width as every other one in this pane.
  { value: NEVER, label: "Never" },
  ...boundaryOptions(plan, "start").map((o) =>
    o.value === "PlanStart" ? { value: o.value, label: "Plan start (always)" } : o,
  ),
];

/**
 * Where the sweep and any RMD remainder land, offered as the plan's taxable
 * accounts plus a sentinel for "unset" — `reinvest_into: null`, which means
 * the first taxable account in plan order (#58). All taxable accounts are
 * offered, not just the account owner's: today, receiving reinvested cash
 * has no owner-specific consequence the way RMD age or contribution limits
 * do.
 */
const DEFAULT_DESTINATION = "Default";

const REINVEST_OPTIONS = (plan: Plan) => {
  const taxable = plan.accounts.filter((a) => a.kind === "Taxable");
  const firstName = taxable[0]?.name || "the first taxable account";
  // The engine pays into a savings account too. One is not offered, but it is
  // named when a plan file chose it.
  const savings = plan.accounts.filter(
    (a) => a.kind === "Savings" && a.id === plan.assumptions.reinvest_into,
  );
  return [
    { value: DEFAULT_DESTINATION, label: `First taxable account (${firstName})` },
    ...[...taxable, ...savings].map((a) => ({
      value: a.id,
      label: a.name || "Untitled account",
    })),
  ];
};

export function AssumptionsSection() {
  const plan = usePlanStore((s) => s.plan);
  const presets = usePlanStore((s) => s.presets);
  const updatePlan = usePlanStore((s) => s.updatePlan);
  if (!plan) return null;

  const assumptions = plan.assumptions;
  // What "Reset to defaults" restores: the figures a new plan starts from,
  // read from the engine's presets so no rate is written down twice.
  const defaultRates = presets
    ? {
        returns: presets.default_assumptions.strategy_returns,
        volatility: presets.default_assumptions.strategy_volatility,
      }
    : null;
  const atDefaults =
    defaultRates !== null &&
    STRATEGIES.every(
      ({ key }) =>
        assumptions.strategy_returns[key] === defaultRates.returns[key] &&
        assumptions.strategy_volatility[key] === defaultRates.volatility[key],
    );
  const sweep = assumptions.sweep_surplus_from;
  const ssCut = assumptions.social_security_reduction;
  const sweepChoice = sweep === null ? NEVER : boundaryToChoice(sweep);
  const reinvestChoice = assumptions.reinvest_into ?? DEFAULT_DESTINATION;
  return (
    <div className="pane-section">
      <div className="pane-head">
        <h3>Assumptions</h3>
        <p>Set once, revisited rarely.</p>
      </div>
      <fieldset>
        <legend>Economy &amp; taxes</legend>
        <PercentField
          label="Inflation"
          tooltip="Grows every amount set to rise with inflation, indexes the tax brackets and contribution limits forward each year, and sets the deflator behind the today's-dollars toggle. The expected returns below are nominal, so this is what comes off them."
          rate={assumptions.inflation}
          onChange={(rate) =>
            updatePlan((d) => {
              d.assumptions.inflation = rate;
            })
          }
        />
        <SelectField
          label="Filing status"
          value={assumptions.filing_status}
          options={FILING_STATUS_OPTIONS}
          onChange={(filing_status: FilingStatus) =>
            updatePlan((d) => {
              d.assumptions.filing_status = filing_status;
              // The state's schedule is per filing status too, so figures
              // nobody has edited follow the change. Edited ones, and a
              // preset from an earlier release, stay as they are.
              const { state_tax } = d.assumptions;
              const preset = presets?.state_tax_presets[state_tax.state];
              if (preset && isUntouchedPreset(state_tax, preset)) {
                d.assumptions.state_tax = presetFor(preset, filing_status);
              }
            })
          }
        />
        <SelectField
          label="State"
          value={assumptions.state_tax.state}
          options={STATE_OPTIONS}
          hint={stateTaxHint(
            assumptions.state_tax,
            assumptions.filing_status,
            presets?.state_tax_presets[assumptions.state_tax.state],
            STATE_LABELS[assumptions.state_tax.state],
          )}
          onChange={(state: StateCode) =>
            updatePlan((d) => {
              // "Other / custom" keeps the figures already there: the person
              // is adjusting them, and a preset's schedule would erase them
              // (#255). Any other state prefills from its preset for this
              // filing status. The brackets below stay fully editable either
              // way.
              if (state === "Other") {
                d.assumptions.state_tax = { ...d.assumptions.state_tax, state };
                return;
              }
              const preset = presets?.state_tax_presets[state];
              d.assumptions.state_tax = preset
                ? presetFor(preset, d.assumptions.filing_status)
                : { state, brackets: [{ up_to: null, rate: 0 }], standard_deduction: 0 };
            })
          }
        />
        <TaxBracketEditor
          value={assumptions.state_tax}
          onChange={(state_tax) =>
            updatePlan((d) => {
              d.assumptions.state_tax = state_tax;
            })
          }
        />
        <SelectField
          label="Invest leftover cash from"
          tooltip="Leftover cash each year is income minus contributions, taxes, and modelled spending — and it means two different things. While you're working it's what you live on: you enter what you save, not what you spend, so sweeping it into a brokerage would invest money you've already spent. In retirement it's genuinely left over, and leaving it out understates the portfolio every year. Starting the sweep at a retirement date says both."
          value={sweepChoice}
          options={SWEEP_OPTIONS(plan)}
          onChange={(choice) =>
            updatePlan((d) => {
              d.assumptions.sweep_surplus_from =
                choice === NEVER
                  ? null
                  : choiceToBoundary(
                      choice,
                      d.assumptions.sweep_surplus_from ?? "PlanStart",
                    );
            })
          }
        />
        {sweep !== null && (
          <BoundaryDetail
            label="Sweep start"
            boundary={sweep}
            onChange={(boundary) =>
              updatePlan((d) => {
                d.assumptions.sweep_surplus_from = boundary;
              })
            }
          />
        )}
        <SelectField
          label="Reinvest leftover cash into"
          tooltip="Where swept surplus and the after-tax remainder of a required minimum distribution land. Left at the default, it's the first taxable account in plan order — whichever happens to be listed first. With more than one taxable account, naming one directly keeps that from being an accident: which account it is changes how the money grows and what later withdrawals cost in tax."
          value={reinvestChoice}
          options={REINVEST_OPTIONS(plan)}
          otherLabel={unofferedAccount(plan, reinvestChoice)}
          onChange={(choice) =>
            updatePlan((d) => {
              d.assumptions.reinvest_into =
                choice === DEFAULT_DESTINATION ? null : choice;
            })
          }
        />
        <PercentField
          label="Social Security COLA"
          rate={assumptions.social_security_cola}
          onChange={(rate) =>
            updatePlan((d) => {
              d.assumptions.social_security_cola = rate;
            })
          }
        />
        <CheckboxField
          label="Assume a Social Security cut"
          hint={`Defaults to ${SS_TRUST_FUND_DEPLETION_YEAR} at ${Math.round(SS_TRUSTEES_PAYABLE_FRACTION * 100)}% payable; both are yours to change.`}
          tooltip={`The Trustees project the trust funds run dry in ${SS_TRUST_FUND_DEPLETION_YEAR}, after which payroll tax covers about ${Math.round(SS_TRUSTEES_PAYABLE_FRACTION * 100)}% of scheduled benefits, unless Congress acts. Survivor benefits are cut alike.`}
          checked={ssCut !== null}
          onChange={(checked) =>
            updatePlan((d) => {
              d.assumptions.social_security_reduction = checked
                ? {
                    from: { year: SS_TRUST_FUND_DEPLETION_YEAR, month: 1 },
                    payable_fraction: SS_TRUSTEES_PAYABLE_FRACTION,
                  }
                : null;
            })
          }
        />
        {ssCut !== null && (
          <>
            <PercentField
              label="Share of benefits still paid"
              rate={ssCut.payable_fraction}
              minPercent={0}
              maxPercent={100}
              onChange={(rate) =>
                updatePlan((d) => {
                  if (d.assumptions.social_security_reduction) {
                    d.assumptions.social_security_reduction.payable_fraction = rate;
                  }
                })
              }
            />
            <YearMonthField
              label="Cut starts"
              value={ssCut.from}
              onChange={(from) =>
                updatePlan((d) => {
                  if (d.assumptions.social_security_reduction) {
                    d.assumptions.social_security_reduction.from = from;
                  }
                })
              }
            />
          </>
        )}
      </fieldset>
      {plan.people.length > 1 && (
        <fieldset>
          <legend>
            After the first death
            <InfoTooltip text="From the first death the projection draws one Social Security benefit — the larger of the two — and a joint filer becomes a single filer the following year, against roughly half the brackets and half the standard deduction." />
          </legend>
          <PercentField
            label="Surviving household's spending"
            hint="Left at 100% until you set it."
            tooltip="Share of household spending (the expenses no single person owns) that continues for the survivor. Planners commonly use 70–80%: one person doesn't cost what two did, but housing, utilities, and property tax barely move. Expenses owned by a person are left alone — their own end date says when they stop."
            rate={assumptions.survivor_expense_factor}
            minPercent={0}
            maxPercent={100}
            onChange={(rate) =>
              updatePlan((d) => {
                d.assumptions.survivor_expense_factor = rate;
              })
            }
          />
        </fieldset>
      )}
      <fieldset>
        <legend>
          Investment strategies
          <InfoTooltip text="Each account picks one of these on the Accounts pane. Returns are nominal — inflation comes off them — and each is the average of a single year, not the rate a balance compounds at over decades. The volatility is how wide the Monte Carlo fan gets, and width has a price: the same average return compounds more slowly the more it varies, so the median Monte Carlo path ends below the deterministic projection even though both were given this number. Whole-portfolio figures, prefilled but yours to change." />
        </legend>
        {STRATEGIES.map(({ key, variant, label }) => {
          const held = plan.accounts.filter((a) => a.allocation === variant);
          const balance = held.reduce((sum, a) => sum + a.balance, 0);
          // What the stored figure means, said out loud: the same rate with
          // inflation out of it, and the rate a Monte Carlo path actually
          // compounds at once this volatility drags on it.
          const nominal = assumptions.strategy_returns[key];
          const real = realReturn(nominal, assumptions.inflation);
          const compounded = medianCompoundedReturn(
            nominal,
            assumptions.strategy_volatility[key],
          );
          return (
            <div key={key} className="strategy-group">
              <h4 className="strategy-name">
                <span>
                  {label}
                  {presets && (
                    <InfoTooltip
                      text={`The default figures are for a ${stockBondMix(presets.strategy_stock_share[key])} stocks/bonds portfolio. Edit them if yours is invested differently.`}
                    />
                  )}
                </span>
                <span className="strategy-usage">
                  {held.length === 0
                    ? "no accounts"
                    : `${held.length} ${held.length === 1 ? "account" : "accounts"} · ${currencyCompact(balance)}`}
                </span>
              </h4>
              <PercentField
                label="Expected return"
                hint={`${ratePercent(real)} after this plan's ${ratePercent(assumptions.inflation)} inflation. Monte Carlo paths compound at about ${ratePercent(compounded)} a year at this volatility.`}
                rate={nominal}
                onChange={(rate) =>
                  updatePlan((d) => {
                    d.assumptions.strategy_returns[key] = rate;
                  })
                }
              />
              <PercentField
                label="Volatility"
                rate={assumptions.strategy_volatility[key]}
                minPercent={0}
                maxPercent={100}
                onChange={(rate) =>
                  updatePlan((d) => {
                    d.assumptions.strategy_volatility[key] = rate;
                  })
                }
              />
            </div>
          );
        })}
        <div className="preset-row">
          <button
            type="button"
            className="add"
            disabled={defaultRates === null || atDefaults}
            onClick={() =>
              updatePlan((d) => {
                if (defaultRates === null) return;
                d.assumptions.strategy_returns = { ...defaultRates.returns };
                d.assumptions.strategy_volatility = { ...defaultRates.volatility };
              })
            }
          >
            Reset to defaults
          </button>
          <InfoTooltip text="Sets every strategy's expected return and volatility, in this scenario only, to the figures a new plan starts from. Anything typed above is replaced." />
        </div>
        <PercentField
          label="Taxable dividend yield"
          hint="New plans start at 1.3%, about what a broad stock index fund pays. At 0%, a brokerage's gains are all taxed when sold."
          tooltip="The part of a taxable account's return paid out each year as qualified dividends. It comes out of the expected return above rather than adding to it, so balances don't change — but the dividends are taxed as capital gains every year instead of waiting for a sale, and later sales owe correspondingly less because each dividend raises the account's cost basis. Applies to every taxable account; retirement accounts and savings are unaffected."
          rate={assumptions.dividend_yield}
          minPercent={0}
          maxPercent={20}
          onChange={(rate) =>
            updatePlan((d) => {
              d.assumptions.dividend_yield = rate;
            })
          }
        />
      </fieldset>
    </div>
  );
}
