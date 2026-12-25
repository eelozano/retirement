import { useEffect, useRef, useState } from "react";
import {
  contributionSummary,
  defaultContribution,
  NO_CONTRIBUTION,
  newOneTimeContribution,
  takesOutsideMoney,
} from "../../lib/accountContribution";
import {
  ACCOUNT_TYPE_OPTIONS,
  accountTypeByValue,
  accountTypeFor,
} from "../../lib/accountTypes";
import { penaltyFreeMonth, rule55 } from "../../lib/drawdown";
import { currency, ratePercent, yearMonth } from "../../lib/format";
import { STRATEGIES, type StrategyVariant } from "../../lib/names";
import { usePlanStore } from "../../store/planStore";
import type { Account } from "../../types/generated/Account";
import type { AllocationRef } from "../../types/generated/AllocationRef";
import type { Plan } from "../../types/generated/Plan";
import type { StrategyRates } from "../../types/generated/StrategyRates";
import type { YearMonth } from "../../types/generated/YearMonth";
import { ContributionCard } from "./ContributionCard";
import { EmployerMatchFields } from "./EmployerMatchFields";
import {
  CheckboxField,
  InfoTooltip,
  NumberField,
  PercentField,
  SelectField,
  TextField,
} from "./fields";
import { OneTimeContributionCard } from "./OneTimeContributionCard";
import { FACT_VS_POLICY } from "./shared";

/** A sensible starting rate for a newly-typed Savings account. */
const DEFAULT_SAVINGS_RATE = 0.02;

/** The picker value standing for "a rate I type", rather than a strategy. */
const FIXED_RATE = "FixedRate";

type AllocationChoice = StrategyVariant | typeof FIXED_RATE;

function isDefaultSavingsRate(allocation: AllocationRef): boolean {
  return typeof allocation === "object" && allocation.FixedRate === DEFAULT_SAVINGS_RATE;
}

/**
 * Which row of the picker an allocation is on. Total, unlike the version
 * before #129: with `Custom` gone, an allocation is either a strategy name
 * or a fixed rate, so a fixed-rate account no longer falls through to
 * reading "Moderate" in a select it never chose.
 */
function allocationChoice(allocation: AllocationRef): AllocationChoice {
  return typeof allocation === "string" ? allocation : FIXED_RATE;
}

/**
 * Labels name the rate, not an asset mix: "Aggressive (90/10)" described
 * weights that no longer exist, and the return is the thing picking a
 * strategy actually decides.
 */
function allocationOptions(returns: StrategyRates) {
  return [
    ...STRATEGIES.map(({ key, variant, label }) => ({
      value: variant,
      label: `${label} (${ratePercent(returns[key])})`,
    })),
    { value: FIXED_RATE, label: "Fixed rate…" },
  ];
}

function allocationLabel(allocation: AllocationRef, returns: StrategyRates): string {
  if (typeof allocation === "object") {
    return `Fixed ${ratePercent(allocation.FixedRate)}`;
  }
  const strategy = STRATEGIES.find((s) => s.variant === allocation);
  return strategy
    ? `${strategy.label} (${ratePercent(returns[strategy.key])})`
    : allocation;
}

/**
 * What the Rule of 55 checkbox says under itself: whether the election would
 * hold, and from when — the same check the engine makes, so a date that
 * does not qualify is visible here before it is a warning on the Plan
 * screen. The glanceable dates stay inline as the hint; the mechanism they
 * depend on (why leaving at 55 matters, why 59½ is the alternative) is
 * background explanation, so it lives in the tooltip instead.
 */
function rule55Hint(plan: Plan, account: Account): { hint: string; tooltip: string } {
  const owner = plan.people.find((p) => p.id === account.owner);
  const name = owner?.name || "The owner";
  const without = owner
    ? ` Without it, withdrawals before ${yearMonth(penaltyFreeMonth(owner))} (59½) pay a 10% penalty.`
    : "";
  const check = rule55(plan, account);
  if (check.eligible) {
    return {
      hint: `This scenario's retirement date qualifies from ${yearMonth(check.from)}.${without}`,
      tooltip: `Leaving this employer in or after the year they turn 55 lets ${name} withdraw from its plan without the 10% penalty, if the plan allows it.`,
    };
  }
  return check.reason === "SeparatedBefore55"
    ? {
        hint: `This scenario retires ${name} before the year they turn 55, so the penalty still applies.${without}`,
        tooltip:
          "Only applies when leaving this employer in or after the calendar year you turn 55.",
      }
    : {
        hint: `Only a 401(k), 403(b) or similar employer plan qualifies.${without}`,
        tooltip: "",
      };
}

/**
 * The balance sheet as a table — the task here is comparing accounts to each
 * other, which a masonry card grid could not do. Selecting a row opens an
 * editor below for everything that belongs to the account: type, owner,
 * allocation, balance, what goes into it, and any employer match.
 *
 * Contributions lived on the owner's card in the People pane for a while,
 * on the argument that saving is part of the paycheck story and stops at
 * retirement. Dated entries ended that: an entry now carries its own window
 * and can outlive a retirement, so the 3% on a savings account and the
 * match on a 401(k) read as facts about the account — which is where the
 * data model always kept them.
 *
 * The type, owner and "Remove account" handlers change the account only. What
 * that means for the settings that depend on it — here, on other screens and
 * in the other scenarios — is the engine's `settle_accounts`, which the store
 * asks for as soon as an account has changed (#202, #227).
 */
export function AccountsSection() {
  const plan = usePlanStore((s) => s.plan);
  const presets = usePlanStore((s) => s.presets);
  const household = usePlanStore((s) => s.household);
  const updatePlan = usePlanStore((s) => s.updatePlan);
  const beforeSavings = usePlanStore((s) => s.allocationBeforeSavings);
  const setBeforeSavings = usePlanStore((s) => s.setAllocationBeforeSavings);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const editorRef = useRef<HTMLFieldSetElement>(null);
  // The editor sits below a table that can run long, so selecting a row (or
  // adding one) can leave it below the fold with no visible cue that it
  // exists — scroll it into view whenever the selection changes.
  useEffect(() => {
    if (selectedId) {
      editorRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    }
  }, [selectedId]);
  if (!plan) return null;

  const accounts = plan.accounts;
  // Falls back to the first account whenever `selectedId` is unset or no
  // longer exists (nothing selected yet, or the selected account was just
  // removed) rather than leaving the editor empty.
  const selected = accounts.find((a) => a.id === selectedId) ?? accounts[0] ?? null;
  const selectedIndex = selected ? accounts.findIndex((a) => a.id === selected.id) : -1;
  const rule55Info = selected ? rule55Hint(plan, selected) : null;
  // The basis box shows 0 for none entered, and giving up on an edit must
  // leave none entered rather than a 0.
  const rememberBasis = () => {
    const before = selected?.cost_basis ?? null;
    return () =>
      updatePlan((d) => {
        d.accounts[selectedIndex].cost_basis = before;
      });
  };

  // Typing over a fixed rate makes it the user's own, and it stays when the
  // account leaves Savings. Giving up on the typing undoes that too.
  const rememberRate = () => {
    if (!selected) return () => {};
    const { id, allocation } = selected;
    const earlier = beforeSavings(id);
    return () => {
      setBeforeSavings(id, earlier);
      updatePlan((d) => {
        d.accounts[selectedIndex].allocation = allocation;
      });
    };
  };

  /** A change of type, with what it means for the account's allocation. */
  const retype = (value: string) => {
    const type = accountTypeByValue(value);
    if (!type || !selected) return;
    const toSavings = type.kind === "Savings" && selected.kind !== "Savings";
    const fromSavings = type.kind !== "Savings" && selected.kind === "Savings";
    // Worked out here and not in the edit, which may be made a second time on
    // top of a newer plan.
    const restored =
      fromSavings && isDefaultSavingsRate(selected.allocation)
        ? beforeSavings(selected.id)
        : null;
    if (toSavings) setBeforeSavings(selected.id, selected.allocation);
    if (fromSavings) setBeforeSavings(selected.id, null);
    updatePlan((d) => {
      const account = d.accounts[selectedIndex];
      const wasRoth = account.kind === "Roth";
      account.kind = type.kind;
      account.plan_type = type.planType;
      // A taxable account's basis, or a Roth's contributions — the
      // after-tax dollars in it. A Roth moving between an IRA and
      // an employer plan keeps what was entered; anything else
      // starts blank, which reads as all earnings.
      if (type.kind === "Taxable") {
        account.cost_basis ??= account.balance;
      } else if (type.kind !== "Roth" || !wasRoth) {
        account.cost_basis = null;
      }
      // A newly-typed Savings account starts on a savings rate rather
      // than a market strategy, and gets its earlier allocation back on
      // leaving if that rate still stands. A rate the user typed stays:
      // a fixed rate is legal on any kind (#129).
      if (toSavings) account.allocation = { FixedRate: DEFAULT_SAVINGS_RATE };
      if (restored) account.allocation = restored;
    });
  };

  // The household's own reading of this account's last balance, not the
  // plan's start date — a partially refreshed household can have accounts
  // at different ages (#111). Falls back to the plan's start for an account
  // the household hasn't fetched yet (still loading, or added this session
  // and not yet saved).
  const accountAsOf = (accountId: string): YearMonth => {
    const observations = household?.accounts.find(
      (a) => a.id === accountId,
    )?.observations;
    return observations?.[observations.length - 1]?.as_of ?? plan.sim_config.start;
  };

  const addAccount = () => {
    const id = `account-${Date.now()}`;
    updatePlan((d) => {
      const owner = d.people[0]?.id ?? "";
      d.accounts.push({
        id,
        owner,
        kind: "Taxable",
        name: "New account",
        balance: 0,
        cost_basis: 0,
        allocation: "Moderate",
        plan_type: "None",
        contributions: [defaultContribution({ id, owner })],
        one_time_contributions: [],
        employer_match: null,
        rule_of_55: false,
      });
    });
    setSelectedId(id);
  };

  return (
    <div className="pane-section">
      <div className="pane-head">
        <h3>Accounts</h3>
        <p>
          The balance sheet, as a table for comparing accounts to each other. Select a row
          to edit it below.
        </p>
      </div>

      <div className="input-card">
        {accounts.length === 0 ? (
          <p className="field-hint">No accounts yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="input-table">
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Type</th>
                  <th>Owner</th>
                  <th>Allocation</th>
                  <th>Contributing</th>
                  <th className="num">Balance</th>
                  <th>As of</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((account) => (
                  <tr
                    key={account.id}
                    data-selected={account.id === selected?.id}
                    // The button in the first cell is the accessible control
                    // (keyboard-reachable, has a clear name); this handler is
                    // a mouse-only convenience so the *whole* row responds,
                    // not just the account name's text.
                    onClick={() => setSelectedId(account.id)}
                  >
                    <td>
                      <button
                        type="button"
                        className="row-select"
                        aria-current={account.id === selected?.id ? "true" : undefined}
                        onClick={() => setSelectedId(account.id)}
                      >
                        {account.name || "Untitled account"}
                      </button>
                    </td>
                    <td>
                      {accountTypeFor(account.kind, account.plan_type)?.label ??
                        account.kind}
                    </td>
                    <td>
                      {plan.people.find((p) => p.id === account.owner)?.name ?? "—"}
                    </td>
                    <td>
                      {allocationLabel(
                        account.allocation,
                        plan.assumptions.strategy_returns,
                      )}
                    </td>
                    <td>{contributionSummary(account)}</td>
                    <td className="num">{currency(account.balance)}</td>
                    <td>{yearMonth(accountAsOf(account.id))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <button type="button" className="add" onClick={addAccount}>
          Add account
        </button>
      </div>

      {selected && (
        <fieldset className="input-card" key={selected.id} ref={editorRef}>
          <legend>
            Editing: {selected.name || "Untitled account"}
            <InfoTooltip text={FACT_VS_POLICY.account} />
          </legend>
          <TextField
            label="Name"
            value={selected.name}
            onChange={(name) =>
              updatePlan((d) => {
                d.accounts[selectedIndex].name = name;
              })
            }
          />
          <SelectField
            label="Type"
            value={accountTypeFor(selected.kind, selected.plan_type)?.value ?? ""}
            options={ACCOUNT_TYPE_OPTIONS}
            tooltip={accountTypeFor(selected.kind, selected.plan_type)?.description}
            onChange={retype}
          />
          <SelectField
            label="Owner"
            value={selected.owner}
            options={plan.people.map((p) => ({ value: p.id, label: p.name }))}
            onChange={(owner) =>
              updatePlan((d) => {
                d.accounts[selectedIndex].owner = owner;
              })
            }
          />
          <SelectField
            label="Allocation"
            value={allocationChoice(selected.allocation)}
            options={allocationOptions(plan.assumptions.strategy_returns)}
            onChange={(choice) => {
              setBeforeSavings(selected.id, null);
              updatePlan((d) => {
                d.accounts[selectedIndex].allocation =
                  choice === FIXED_RATE
                    ? { FixedRate: DEFAULT_SAVINGS_RATE }
                    : (choice as StrategyVariant);
              });
            }}
          />
          {typeof selected.allocation === "object" && (
            <PercentField
              label="Fixed rate"
              rate={selected.allocation.FixedRate}
              minPercent={0}
              maxPercent={30}
              remember={rememberRate}
              tooltip="A rate this account grows at every year, instead of one of the plan's investment strategies — a bank savings or money-market rate, a CD ladder, or a mix the three strategies don't describe."
              onChange={(rate) => {
                setBeforeSavings(selected.id, null);
                updatePlan((d) => {
                  d.accounts[selectedIndex].allocation = { FixedRate: rate };
                });
              }}
            />
          )}
          <NumberField
            label={`Balance as of ${yearMonth(accountAsOf(selected.id))} ($)`}
            value={selected.balance}
            onChange={(balance) =>
              updatePlan((d) => {
                d.accounts[selectedIndex].balance = balance;
              })
            }
          />
          {selected.kind === "Taxable" && (
            <NumberField
              label="Cost basis ($)"
              value={selected.cost_basis ?? 0}
              remember={rememberBasis}
              onChange={(basis) =>
                updatePlan((d) => {
                  d.accounts[selectedIndex].cost_basis = basis;
                })
              }
            />
          )}
          {selected.kind === "Roth" && (
            <NumberField
              label="Contributions to date ($)"
              value={selected.cost_basis ?? 0}
              remember={rememberBasis}
              tooltip="What you've put in, not what it has grown to. Before 59½ contributions come back tax- and penalty-free while earnings pay income tax and the 10% penalty, so this decides what the account can bridge. Left at 0, the whole balance counts as earnings."
              onChange={(contributions) =>
                updatePlan((d) => {
                  d.accounts[selectedIndex].cost_basis = contributions;
                })
              }
            />
          )}
          {selected.plan_type === "EmployerPlan" &&
            (selected.kind === "TraditionalPreTax" || selected.kind === "Roth") && (
              <CheckboxField
                label="Withdraw under the Rule of 55"
                checked={selected.rule_of_55}
                hint={rule55Info?.hint}
                tooltip={rule55Info?.tooltip || undefined}
                onChange={(checked) =>
                  updatePlan((d) => {
                    d.accounts[selectedIndex].rule_of_55 = checked;
                  })
                }
              />
            )}
          <div className="band">
            <p className="band-label">Contributions</p>
            {selected.contributions.length === 0 &&
              selected.one_time_contributions.length === 0 && (
                <p className="field-hint">Nothing goes into this account yet.</p>
              )}
            {selected.contributions.map((entry, entryIndex) => (
              <ContributionCard
                key={entry.id}
                plan={plan}
                accountIndex={selectedIndex}
                entryIndex={entryIndex}
                presets={presets}
                updatePlan={updatePlan}
              />
            ))}
            <button
              type="button"
              className="add"
              onClick={() =>
                updatePlan((d) => {
                  const account = d.accounts[selectedIndex];
                  account.contributions.push({
                    id: `contribution-${Date.now()}`,
                    name: "",
                    rule: NO_CONTRIBUTION,
                    start: "PlanStart",
                    end: { AtRetirement: account.owner },
                  });
                })
              }
            >
              Add contribution
            </button>
            {/* Shown wherever there are entries — even on an account retyped to
                one that can't take them, so validation's complaint has a card
                to point at and the entry stays removable. Only an account that
                can take money from outside the plan offers to add one. */}
            {selected.one_time_contributions.map((entry, entryIndex) => (
              <OneTimeContributionCard
                key={`one-time:${entry.id}`}
                plan={plan}
                accountIndex={selectedIndex}
                entryIndex={entryIndex}
                updatePlan={updatePlan}
              />
            ))}
            {takesOutsideMoney(selected) && (
              <button
                type="button"
                className="add"
                onClick={() =>
                  updatePlan((d) => {
                    d.accounts[selectedIndex].one_time_contributions.push(
                      newOneTimeContribution(d),
                    );
                  })
                }
              >
                Add one-time contribution
              </button>
            )}
          </div>
          {(selected.plan_type === "EmployerPlan" ||
            selected.employer_match !== null) && (
            <div className="band">
              <p className="band-label">Employer contributions</p>
              <EmployerMatchFields
                plan={plan}
                account={selected}
                accountIndex={selectedIndex}
                updatePlan={updatePlan}
              />
            </div>
          )}
          <button
            type="button"
            className="remove"
            onClick={() =>
              updatePlan((d) => {
                d.accounts.splice(selectedIndex, 1);
              })
            }
          >
            Remove account
          </button>
        </fieldset>
      )}
    </div>
  );
}
