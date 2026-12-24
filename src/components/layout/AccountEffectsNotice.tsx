import type { ScenarioChange } from "../../lib/api";
import { usePlanStore } from "../../store/planStore";

/** Says what an edit to an account changed in settings that depend on it, and
 * in which scenarios (#202, #227). An account belongs to the household, so most
 * of them are scenarios the user isn't looking at. Stays until dismissed. */
export function AccountEffectsNotice() {
  const effects = usePlanStore((s) => s.accountEffects);
  const dismiss = usePlanStore((s) => s.dismissAccountEffects);
  if (!effects) return null;

  return (
    <div role="status" className="banner notice account-effects">
      {effects.changed.length > 0 && (
        <>
          <p>Your change to the accounts also changed these settings:</p>
          <Changes list={effects.changed} />
        </>
      )}
      {effects.left.length > 0 && (
        <>
          <p>These scenarios can't be projected until you remove something:</p>
          <Changes list={effects.left} />
        </>
      )}
      <button type="button" onClick={dismiss}>
        Dismiss
      </button>
    </div>
  );
}

function Changes({ list }: { list: ScenarioChange[] }) {
  return (
    <ul>
      {list.map(({ what, scenarios }) => (
        <li key={what}>
          {what}. <span className="account-effects-where">In: {names(scenarios)}.</span>
        </li>
      ))}
    </ul>
  );
}

/** Scenario names can hold commas ("Retire at 55, MAGI under $80k"), so each is
 * quoted. */
function names(scenarios: string[]): string {
  return scenarios.map((name) => `"${name}"`).join(", ");
}
