import type { MonteCarloConfig } from "../types/generated/MonteCarloConfig";
import type { Plan } from "../types/generated/Plan";

// Which edits to a plan can move a number. A projection, a Monte Carlo run and
// a historical replay are each worked out from a plan, so a kept answer still
// holds after an edit that leaves `resultInputs` as it was (#250).

/** Everything in a plan that results are worked out from, as text. The same
 * text means the same results, whatever object holds it.
 *
 * Named by what is left out, so that a new field counts until it is known to
 * move no number. Counting one that doesn't costs a needless run; leaving out
 * one that does would keep old figures on screen. */
export function resultInputs(plan: Plan): string {
  const { name, sim_config, ...rest } = plan;
  const { display_real_dollars, ...sim } = sim_config;
  return JSON.stringify({ ...rest, sim_config: sim });
}

/** What one Monte Carlo answer was worked out from, as text: the plan by its
 * `resultInputs`, the run's config, and the revision of the tax figures. An
 * answer may stand in for a run only if this is the same for both, so every
 * kept answer is found by it, whichever screen asked first (#269). */
export function answerKey(
  inputs: string,
  config: MonteCarloConfig,
  taxFigures: number,
): string {
  return `${inputs}:${config.seed}:${config.n_paths}:${taxFigures}`;
}

/** Whether answers worked out from `asked` are still answers about `plan`. */
export function sameResults(plan: Plan | null, asked: Plan): boolean {
  return plan !== null && (plan === asked || resultInputs(plan) === resultInputs(asked));
}
