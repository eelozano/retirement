import {
  bridgePolicy,
  defaultOrderPolicy,
  newPhaseId,
  penaltyWarning,
  phaseStartMonth,
  sameSource,
  sourceLabel,
} from "../../lib/drawdown";
import { yearMonth } from "../../lib/format";
import {
  boundaryOptions,
  boundaryToChoice,
  choiceToBoundary,
} from "../../lib/streamBoundary";
import { usePlanStore } from "../../store/planStore";
import type { AccountKind } from "../../types/generated/AccountKind";
import type { DrawdownPhase } from "../../types/generated/DrawdownPhase";
import type { PhaseStart } from "../../types/generated/PhaseStart";
import type { Plan } from "../../types/generated/Plan";
import type { StackSource } from "../../types/generated/StackSource";
import { BoundaryDetail } from "./BoundaryDetail";
import { AmountInput, InfoTooltip, NumberField, SelectField, TextField } from "./fields";

const PROPORTIONAL = "Proportional";
const PHASED = "Phased";

const MODE_OPTIONS = [
  // Short: the select is the pane's fixed width, and the hint below says
  // what each one means.
  { value: PROPORTIONAL, label: "By balance" },
  { value: PHASED, label: "In my order" },
];

/** A phase start as a select value: a boundary choice, or `PenaltyFree:<id>`. */
function startToChoice(start: PhaseStart): string {
  return "PenaltyFree" in start
    ? `PenaltyFree:${start.PenaltyFree}`
    : boundaryToChoice(start.Boundary);
}

function choiceToStart(choice: string, prev: PhaseStart): PhaseStart {
  if (choice.startsWith("PenaltyFree:")) {
    return { PenaltyFree: choice.slice("PenaltyFree:".length) };
  }
  const prevBoundary = "Boundary" in prev ? prev.Boundary : "PlanStart";
  return { Boundary: choiceToBoundary(choice, prevBoundary) };
}

/** Where a later phase can start: any start boundary but plan start, which
 * belongs to the first phase, plus each person's 59½. */
function startOptions(plan: Plan) {
  return [
    ...boundaryOptions(plan, "start").filter((o) => o.value !== "PlanStart"),
    ...plan.people.map((p) => ({
      value: `PenaltyFree:${p.id}`,
      label: `${p.name} reaches 59½`,
    })),
  ];
}

const RULE_OPTIONS = [
  { value: "Stack", label: "In my order" },
  { value: "MagiTarget", label: "To a MAGI target" },
] as const;

/** What a new target starts at, for the user to retype: a number in the range
 * the ACA's subsidy thresholds fall in, not a statutory figure. */
const DEFAULT_MAGI_TARGET = 50_000;

/** The order a MAGI target draws in — `strategies::phased`, in words. */
function MagiTargetRule() {
  return (
    <div className="band">
      <p className="band-label">
        How it draws each year
        <InfoTooltip
          text={
            "MAGI here is the whole calendar year's, as the ACA premium credit counts it, " +
            "so a year this phase shares with another counts what the other part drew. " +
            "An account that becomes penalty-free partway through a year counts as " +
            "penalized for all of that year — start a phase at 59½ to change that."
          }
        />
      </p>
      <ol className="field-hint magi-rule">
        <li>
          Pre-tax and taxable money together, up to the target: as much pre-tax as fits
          once the brokerage sales covering the rest have counted their gains.
        </li>
        <li>Then money that adds nothing to MAGI: savings, Roth, then HSA.</li>
        <li>
          Then over the target, only if it has to: the rest of the brokerage, then the
          rest of the pre-tax.
        </li>
        <li>Money with a 10% early-withdrawal penalty last.</li>
      </ol>
      <p className="field-hint">
        A year that needs less than the target stays below it. A year that cannot stay
        under it goes over and is flagged, rather than the plan running out with money
        left.
      </p>
    </div>
  );
}

const ADD_PROMPT = "__add__";
const KINDS: AccountKind[] = ["Savings", "Taxable", "TraditionalPreTax", "Roth", "Hsa"];

/** What a stack can still add: each account, then each kind, minus what the
 * stack already lists. */
function addOptions(plan: Plan, phase: DrawdownPhase) {
  const sources: StackSource[] = [
    ...plan.accounts.map((a) => ({ Account: a.id })),
    ...KINDS.filter((k) => plan.accounts.some((a) => a.kind === k)).map((k) => ({
      Kind: k,
    })),
  ];
  return [
    { value: ADD_PROMPT, label: "Choose…" },
    ...sources
      .filter((source) => !phase.stack.some((e) => sameSource(e.source, source)))
      .map((source) => ({
        value: JSON.stringify(source),
        label: sourceLabel(plan, source),
      })),
  ];
}

/**
 * Which accounts pay when spending outruns income, and in what order.
 *
 * The default is the one the engine has always used — every account, in
 * proportion to its balance — and a plan saved before this existed keeps
 * it. The alternative is phases: stretches of the plan, each with an ordered
 * list. The two presets cover the common cases so most households never
 * edit a list by hand: the default order, and a bridge to 59½ for anyone
 * retiring before it.
 */
export function DrawdownSection() {
  const plan = usePlanStore((s) => s.plan);
  const updatePlan = usePlanStore((s) => s.updatePlan);
  if (!plan) return null;

  const policy = plan.assumptions.drawdown;
  const phases = policy === "Proportional" ? null : policy.Phased;
  const bridge = bridgePolicy(plan);

  const updatePhase = (index: number, mutate: (phase: DrawdownPhase) => void) =>
    updatePlan((d) => {
      const drawdown = d.assumptions.drawdown;
      if (drawdown !== "Proportional") mutate(drawdown.Phased[index]);
    });

  return (
    <div className="pane-section">
      <div className="pane-head">
        <h3>Withdrawals</h3>
        <p>Which accounts pay when spending outruns income, and in what order.</p>
      </div>

      <fieldset className="input-card">
        <legend>Order</legend>
        <SelectField
          label="Withdraw"
          value={phases ? PHASED : PROPORTIONAL}
          options={MODE_OPTIONS}
          tooltip={
            phases
              ? "Each phase draws its list top to bottom, or holds MAGI near a target. Anything a list leaves out is drawn after it: money that carries no early-withdrawal penalty first, then by type — savings, taxable, pre-tax, Roth, HSA."
              : "Every account pays its share of each year's shortfall, in proportion to its balance — including a 401(k) or IRA before 59½, which pays the 10% early-withdrawal penalty."
          }
          onChange={(mode) =>
            updatePlan((d) => {
              d.assumptions.drawdown =
                mode === PROPORTIONAL ? "Proportional" : defaultOrderPolicy();
            })
          }
        />
        {phases && (
          <div className="preset-row">
            <button
              type="button"
              className="add"
              onClick={() =>
                updatePlan((d) => {
                  d.assumptions.drawdown = defaultOrderPolicy();
                })
              }
            >
              Use the default order
            </button>
            <button
              type="button"
              className="add"
              disabled={bridge === null}
              title={
                bridge === null ? "Nobody in this plan retires before 59½." : undefined
              }
              onClick={() =>
                updatePlan((d) => {
                  const next = bridgePolicy(d);
                  if (next) d.assumptions.drawdown = next;
                })
              }
            >
              Bridge to 59½
            </button>
          </div>
        )}
      </fieldset>

      {phases?.map((phase, index) => {
        const from = phaseStartMonth(plan, phase.start);
        return (
          <fieldset className="input-card" key={phase.id}>
            <legend>{phase.name || "Untitled phase"}</legend>
            <TextField
              label="Name"
              value={phase.name}
              onChange={(name) =>
                updatePhase(index, (p) => {
                  p.name = name;
                })
              }
            />
            {index === 0 ? (
              <p className="field-hint">
                From the start of the plan
                {phases.length > 1 ? " until the next phase begins." : "."}
              </p>
            ) : (
              <>
                <SelectField
                  label="Starts"
                  value={startToChoice(phase.start)}
                  options={startOptions(plan)}
                  hint={from ? `That's ${yearMonth(from)}.` : undefined}
                  onChange={(choice) =>
                    updatePhase(index, (p) => {
                      p.start = choiceToStart(choice, p.start);
                    })
                  }
                />
                {"Boundary" in phase.start && (
                  <BoundaryDetail
                    label="Start"
                    boundary={phase.start.Boundary}
                    onChange={(boundary) =>
                      updatePhase(index, (p) => {
                        p.start = { Boundary: boundary };
                      })
                    }
                  />
                )}
              </>
            )}

            <SelectField
              label="Draw"
              value={phase.rule === "Stack" ? "Stack" : "MagiTarget"}
              options={RULE_OPTIONS}
              tooltip="In my order: a list you arrange. To a MAGI target: one number, and the engine orders the accounts itself to hold each year's MAGI near it — for the years an ACA premium credit depends on it."
              onChange={(value) =>
                updatePhase(index, (p) => {
                  p.rule =
                    value === "Stack"
                      ? "Stack"
                      : { MagiTarget: { target: DEFAULT_MAGI_TARGET } };
                })
              }
            />
            {phase.rule !== "Stack" ? (
              <>
                <NumberField
                  label="Keep MAGI near (today's $ a year)"
                  value={phase.rule.MagiTarget.target}
                  min={0}
                  step={1000}
                  hint="Grown with inflation each year, like every today's-dollar figure."
                  onChange={(target) =>
                    updatePhase(index, (p) => {
                      p.rule = { MagiTarget: { target } };
                    })
                  }
                />
                <MagiTargetRule />
              </>
            ) : (
              <div className="band">
                <p className="band-label">
                  Draw from, in order
                  <InfoTooltip
                    text={
                      "A balance to keep is held back until everything else is spent, then used " +
                      "rather than letting the plan run out with money in the bank. An entry for " +
                      'a whole type — "All Roth accounts" — draws every account of that type ' +
                      "together, in proportion to balance."
                    }
                  />
                </p>
                {phase.stack.length === 0 ? (
                  <p className="field-hint">
                    Nothing listed — every account is drawn in the default order.
                  </p>
                ) : (
                  <table className="drawdown-stack">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>From</th>
                        <th>Keep at least (today's $)</th>
                        <th>
                          <span className="visually-hidden">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {phase.stack.map((entry, i) => {
                        const label = sourceLabel(plan, entry.source);
                        const penalized = penaltyWarning(plan, entry.source, from);
                        return (
                          <tr key={JSON.stringify(entry.source)}>
                            <td>{i + 1}</td>
                            <td>
                              {label}
                              {penalized && (
                                <small className="penalty-note">
                                  10% penalty until {yearMonth(penalized)}
                                </small>
                              )}
                            </td>
                            <td>
                              <AmountInput
                                ariaLabel={`Keep at least in ${label}`}
                                value={entry.floor}
                                onChange={(floor) =>
                                  updatePhase(index, (p) => {
                                    p.stack[i].floor = floor;
                                  })
                                }
                              />
                            </td>
                            <td className="stack-actions">
                              <button
                                type="button"
                                className="remove"
                                aria-label={`Move ${label} up`}
                                disabled={i === 0}
                                onClick={() =>
                                  updatePhase(index, (p) => {
                                    [p.stack[i - 1], p.stack[i]] = [
                                      p.stack[i],
                                      p.stack[i - 1],
                                    ];
                                  })
                                }
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                className="remove"
                                aria-label={`Move ${label} down`}
                                disabled={i === phase.stack.length - 1}
                                onClick={() =>
                                  updatePhase(index, (p) => {
                                    [p.stack[i], p.stack[i + 1]] = [
                                      p.stack[i + 1],
                                      p.stack[i],
                                    ];
                                  })
                                }
                              >
                                ↓
                              </button>
                              <button
                                type="button"
                                className="remove"
                                aria-label={`Remove ${label}`}
                                onClick={() =>
                                  updatePhase(index, (p) => {
                                    p.stack.splice(i, 1);
                                  })
                                }
                              >
                                Remove
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
                <SelectField
                  label="Add to the list"
                  value={ADD_PROMPT}
                  options={addOptions(plan, phase)}
                  onChange={(value) => {
                    if (value === ADD_PROMPT) return;
                    const source = JSON.parse(value) as StackSource;
                    updatePhase(index, (p) => {
                      p.stack.push({ source, floor: 0 });
                    });
                  }}
                />
              </div>
            )}

            {index > 0 && (
              <button
                type="button"
                className="remove"
                onClick={() =>
                  updatePlan((d) => {
                    const drawdown = d.assumptions.drawdown;
                    if (drawdown !== "Proportional") drawdown.Phased.splice(index, 1);
                  })
                }
              >
                Remove phase
              </button>
            )}
          </fieldset>
        );
      })}

      {phases && (
        <button
          type="button"
          className="add"
          onClick={() =>
            updatePlan((d) => {
              const drawdown = d.assumptions.drawdown;
              if (drawdown === "Proportional") return;
              const first = d.people[0];
              drawdown.Phased.push({
                id: newPhaseId(),
                name: "New phase",
                start: first ? { PenaltyFree: first.id } : { Boundary: "PlanEnd" },
                rule: "Stack",
                stack: [],
              });
            })
          }
        >
          Add phase
        </button>
      )}
    </div>
  );
}
