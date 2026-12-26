import { useEffect, useState } from "react";
import type { PlanSummary } from "../../lib/api";
import { usePlanStore } from "../../store/planStore";
import type { Plan } from "../../types/generated/Plan";
import { InfoTooltip } from "../inputs/fields";
import { ComparisonView } from "./ComparisonView";
import { useIgnoredFiles } from "./IgnoredFilesNotice";
import { Modal } from "./Modal";
import { ScenarioChanges, useScenarioPlans } from "./ScenarioChanges";
import { useFocusReturn } from "./useFocusReturn";

// The scenarios destination: manage the scenario list (switch, duplicate,
// delete) and, once there's more than one to compare, the comparison view
// right below it — one scenario-related surface instead of two.
//
// Grouped by household, because that is what a scenario now branches from
// (#109): every scenario under one heading projects the same balances as of
// the same month, and only the policy differs. A flat list would put two
// families' "Base plan" side by side and imply they were comparable.

interface HouseholdGroup {
  id: string;
  name: string;
  sample: boolean;
  scenarios: PlanSummary[];
  /** The one the others are compared with: the first in the household's file,
   * which the list, being by name, may not put first (#267). */
  reference: PlanSummary;
}

/** Scenarios grouped by household, households in the order the backend
 * listed them (file order) and scenarios in the order within each. */
export function groupByHousehold(scenarios: PlanSummary[]): HouseholdGroup[] {
  const groups: HouseholdGroup[] = [];
  for (const scenario of scenarios) {
    const existing = groups.find((g) => g.id === scenario.household_id);
    if (existing) {
      existing.scenarios.push(scenario);
      if (scenario.first) existing.reference = scenario;
      continue;
    }
    groups.push({
      id: scenario.household_id,
      name: scenario.household_name,
      sample: scenario.sample,
      scenarios: [scenario],
      reference: scenario,
    });
  }
  return groups;
}

/** A row's change summary, once both its plan and its household's first
 * have loaded. */
function Changes(props: { plan: Plan | undefined; reference: Plan | undefined }) {
  const { plan, reference } = props;
  if (!plan || !reference) return null;
  return <ScenarioChanges plan={plan} reference={reference} />;
}

/** Asks before a scenario is deleted, naming it, and says where it can be
 * got back from (#240). The household's last scenario is a different thing to
 * lose: the whole household goes, and the app has no list to restore it from. */
function ConfirmDelete(props: {
  scenario: PlanSummary;
  household: HouseholdGroup;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const { scenario, household } = props;
  const last = household.scenarios.length === 1;
  // Other files holding this household. One takes over once the one in use
  // is gone, which has to be said before it looks like the delete failed.
  const copies = useIgnoredFiles().filter((f) => f.household_id === household.id);
  return (
    <Modal
      open
      onClose={props.onCancel}
      title={`Delete “${scenario.name}”?`}
      closeLabel="Cancel"
      actions={
        <button type="button" className="modal-destructive" onClick={props.onDelete}>
          Delete
        </button>
      }
    >
      {last ? (
        <>
          <p>
            This is the only scenario of {household.name}, so the household goes with it,
            balances included. Its file is moved to the hidden .trash folder inside the
            plans folder. The app can't bring it back by itself.
          </p>
          {copies.length > 0 && (
            <p>
              The plans folder also holds {copies.map((c) => `“${c.file}”`).join(", ")},
              with the same household in it, so the app will open{" "}
              {copies.length === 1 ? "that file" : "one of those files"} next. Move{" "}
              {copies.length === 1 ? "it" : "them"} out of the folder first if the
              household should be gone.
            </p>
          )}
        </>
      ) : (
        <>
          <p>
            The scenario is removed from {household.name}. The balances and the other
            scenarios stay.
          </p>
          <p>
            A snapshot is taken first. To get the scenario back, open Settings with this
            household open, and under Snapshot history restore the one dated when you
            deleted it. A restore returns the whole household to that moment, undoing
            later changes too.
          </p>
        </>
      )}
    </Modal>
  );
}

export function ScenariosScreen() {
  const scenarios = usePlanStore((s) => s.scenarios);
  const plan = usePlanStore((s) => s.plan);
  const switchScenario = usePlanStore((s) => s.switchScenario);
  const duplicateActive = usePlanStore((s) => s.duplicateActive);
  const deleteScenario = usePlanStore((s) => s.deleteScenario);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<PlanSummary | null>(null);
  const rememberFocus = useFocusReturn(busy);
  const planFor = useScenarioPlans(scenarios, plan);

  // By name and not the plan object, which a switch of dollars also replaces:
  // that must not wipe what is being typed.
  const name = plan?.name;
  useEffect(() => {
    if (name !== undefined) setNewName(`${name} copy`);
  }, [name]);

  if (!plan) return null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  const groups = groupByHousehold(scenarios);
  const activeHousehold = groups.find((g) => g.scenarios.some((s) => s.id === plan.id));
  const deletingFrom = groups.find((g) => g.id === deleting?.household_id);

  return (
    <main className="charts">
      <section className="card" aria-label="Scenarios">
        <h2>Scenarios</h2>
        <div className="scenario-households">
          {groups.map((group) => (
            <div className="scenario-household" key={group.id}>
              {/* The heading is shown even for a single household: it is what
                  says out loud that these scenarios share one set of
                  balances, which is the whole reason they are comparable. */}
              <h3>
                {group.name}
                {/* The same badge the header puts beside the plan name, for
                    the same reason (#103): the numbers are invented, and a
                    rename must not be enough to lose that. It belongs on the
                    household, because that is what holds the balances. */}
                {group.sample && (
                  <span
                    className="sample-badge"
                    title="Invented data — not your finances"
                  >
                    Example
                  </span>
                )}
              </h3>
              <ul className="scenario-list">
                {group.scenarios.map((s) => (
                  <li key={s.id} className={s.id === plan.id ? "scenario-active" : ""}>
                    <div className="scenario-label">
                      <span className="scenario-name">{s.name}</span>
                      {group.scenarios.length > 1 &&
                        (s === group.reference ? (
                          <span className="scenario-summary">
                            The others are compared with this one
                          </span>
                        ) : (
                          <Changes
                            plan={planFor(s.id)}
                            reference={planFor(group.reference.id)}
                          />
                        ))}
                    </div>
                    {s.id === plan.id ? (
                      <span className="scenario-badge">Current</span>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          rememberFocus();
                          run(() => switchScenario(s.id));
                        }}
                      >
                        Switch
                      </button>
                    )}
                    {/* Enabled even for the last scenario: refusing that (#103)
                        left anyone handed the example household unable to get rid
                        of it. Deleting the last scenario there is returns to the
                        welcome screen, and the household's file moves to .trash. */}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        rememberFocus();
                        setDeleting(s);
                      }}
                    >
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="scenario-new">
          <input
            type="text"
            aria-label="New scenario name"
            value={newName}
            onChange={(e) => setNewName(e.currentTarget.value)}
          />
          <button
            type="button"
            disabled={busy || newName.trim() === ""}
            onClick={() => {
              rememberFocus();
              run(() => duplicateActive(newName.trim()));
            }}
          >
            Duplicate current as new scenario
          </button>
        </div>
        <p className="field-hint">
          A new scenario branches{" "}
          {activeHousehold ? `“${activeHousehold.name}”` : "this household"}.
          <InfoTooltip text="It shares the same balances, and carries its own retirement dates, contributions, spending and claiming ages." />
        </p>
      </section>

      {scenarios.length > 1 && <ComparisonView />}

      {deleting && deletingFrom && (
        <ConfirmDelete
          scenario={deleting}
          household={deletingFrom}
          onCancel={() => setDeleting(null)}
          onDelete={() => {
            setDeleting(null);
            run(() => deleteScenario(deleting.id));
          }}
        />
      )}
    </main>
  );
}
