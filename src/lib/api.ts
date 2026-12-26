// Typed wrappers over the Tauri commands. All request/response shapes come
// from the ts-rs generated types — never hand-declare one here that mirrors a
// Rust struct or enum. `apiCommands.test.ts` checks the command names.

import { Channel, invoke } from "@tauri-apps/api/core";
import type { AccountEffects } from "../types/generated/AccountEffects";
import type { AccountReading } from "../types/generated/AccountReading";
import type { BacktestResult } from "../types/generated/BacktestResult";
import type { BenefitReading } from "../types/generated/BenefitReading";
import type { CohortDetail } from "../types/generated/CohortDetail";
import type { Household } from "../types/generated/Household";
import type { IgnoredFile } from "../types/generated/IgnoredFile";
import type { MonteCarloConfig } from "../types/generated/MonteCarloConfig";
import type { MonteCarloLimits } from "../types/generated/MonteCarloLimits";
import type { MonteCarloProgress } from "../types/generated/MonteCarloProgress";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { NewPerson } from "../types/generated/NewPerson";
import type { Plan } from "../types/generated/Plan";
import type { PlanSummary } from "../types/generated/PlanSummary";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";
import type { RateChange } from "../types/generated/RateChange";
import type { RateTarget } from "../types/generated/RateTarget";
import type { RefreshRequest } from "../types/generated/RefreshRequest";
import type { ScenarioChange } from "../types/generated/ScenarioChange";
import type { SettledPlan } from "../types/generated/SettledPlan";
import type { StorageChange } from "../types/generated/StorageChange";
import type { StorageInfo } from "../types/generated/StorageInfo";
import type { TaxFigures } from "../types/generated/TaxFigures";
import type { TaxFiguresState } from "../types/generated/TaxFiguresState";
import type { UnreadableFile } from "../types/generated/UnreadableFile";

// Command shapes, re-exported for the screens that call these wrappers.
export type {
  AccountEffects,
  AccountReading,
  BenefitReading,
  IgnoredFile,
  MonteCarloLimits,
  MonteCarloProgress,
  NewPerson,
  PlanSummary,
  RateChange,
  RateTarget,
  RefreshRequest,
  ScenarioChange,
  SettledPlan,
  StorageChange,
  StorageInfo,
  TaxFiguresState,
  UnreadableFile,
};

export function runProjection(plan: Plan): Promise<Projection> {
  return invoke<Projection>("run_projection", { plan });
}

/** The plan replayed against every start year in the bundled history (#178). */
export function runBacktest(plan: Plan): Promise<BacktestResult> {
  return invoke<BacktestResult>("run_backtest", { plan });
}

/** One start year of `runBacktest` in full, for its year-by-year ledger. */
export function runBacktestCohort(plan: Plan, startYear: number): Promise<CohortDetail> {
  return invoke<CohortDetail>("run_backtest_cohort", { plan, startYear });
}

// One entry per scenario result, in the same order as the request — a
// scenario that fails validation gets its own Err rather than blanking the
// whole comparison. Hand-declared because it is serde's encoding of
// `std::result::Result`: there is no struct or enum of ours to derive on.
export type ProjectionResult = { Ok: Projection } | { Err: string };

export function runProjections(plans: Plan[]): Promise<ProjectionResult[]> {
  return invoke<ProjectionResult[]>("run_projections", { plans });
}

/** One entry per scenario, in request order — same shape as `ProjectionResult`
 * and hand-declared for the same reason: an invalid scenario gets its own Err
 * rather than blanking the comparison. */
export type MonteCarloResultEntry = { Ok: MonteCarloResult } | { Err: string };

/** Starts a Monte Carlo run across `plans`, superseding (cancelling) any run
 * in flight, at one shared config. The seed is part of it, so the plans are
 * measured against the same draws and their *differences* are comparable.
 * Callers go through `lib/monteCarloRunner`, which owns the run ids.
 *
 * Resolves to `null` if the run was cancelled, by `cancelMonteCarlo` or by a
 * later run. Cancellation is not a rejection: the caller asked for it and
 * keeps its previous result. Progress is aggregated across the batch: one
 * climbing count over every plan's paths, not a bar that restarts per plan.
 *
 * The Tauri `Channel` is built here so callers only ever see a callback, and
 * tests can mock this module without a transport. */
export function runMonteCarlos(
  plans: Plan[],
  config: MonteCarloConfig,
  runId: number,
  onProgress: (progress: MonteCarloProgress) => void,
): Promise<MonteCarloResultEntry[] | null> {
  const channel = new Channel<MonteCarloProgress>();
  channel.onmessage = onProgress;
  return invoke<MonteCarloResultEntry[] | null>("run_monte_carlos", {
    plans,
    config,
    runId,
    onProgress: channel,
  });
}

/** Stops the run with this id if it is still the one in flight; a no-op for
 * a run that has already finished or been superseded. */
export function cancelMonteCarlo(runId: number): Promise<void> {
  return invoke<void>("cancel_monte_carlo", { runId });
}

export function getMonteCarloLimits(): Promise<MonteCarloLimits> {
  return invoke<MonteCarloLimits>("get_monte_carlo_limits");
}

/** The plan to open, or `null` when the user has none — a fresh install, or
 * one where every scenario has been deleted. Null is a normal state the
 * welcome screen answers, not an error: the app no longer invents a
 * household to have something to show (#103). */
export function loadPlan(): Promise<Plan | null> {
  return invoke<Plan | null>("load_plan");
}

/** Creates a plan holding just this household: no accounts, no income, no
 * spending. The "start from scratch" half of the welcome screen. */
export function createPlan(name: string, people: NewPerson[]): Promise<Plan> {
  return invoke<Plan>("create_plan", { name, people });
}

/** Writes a copy of the invented example household and returns it — the
 * "load an example to look around" half of the welcome screen. The plan it
 * returns has `sample: true`, and keeps it. */
export function createSamplePlan(): Promise<Plan> {
  return invoke<Plan>("create_sample_plan");
}

export function loadPlanNamed(id: string): Promise<Plan> {
  return invoke<Plan>("load_plan_named", { id });
}

/** Resolves to what the save changed in this and the other scenarios, which is
 * nothing unless an account was added, removed, retyped or re-owned. */
export function savePlan(plan: Plan): Promise<AccountEffects> {
  return invoke<AccountEffects>("save_plan", { plan });
}

/** The engine's `settle_accounts`, for the plan on screen. `before` is the plan
 * as last saved. The save does the same to every other scenario. */
export function settleAccounts(plan: Plan, before: Plan): Promise<SettledPlan> {
  return invoke<SettledPlan>("settle_accounts", { plan, before });
}

// Every scenario id here, going out or coming back, is a key: the household's
// id and the scenario's together, made in `src-tauri/src/opened.rs`. Two
// households can hold the same scenario id (#302), so only the pair says which
// scenario is meant. That covers `Plan.id`, `PlanSummary.id`, and the
// `scenario_id` and `sibling_ids` of a refresh. Treat it as opaque: compare it,
// and send it back. `household_id` and `Household.id` are plain ids.

export function listPlans(): Promise<PlanSummary[]> {
  return invoke<PlanSummary[]>("list_plans");
}

export function listIgnoredFiles(): Promise<IgnoredFile[]> {
  return invoke<IgnoredFile[]>("list_ignored_files");
}

export function listUnreadableFiles(): Promise<UnreadableFile[]> {
  return invoke<UnreadableFile[]>("list_unreadable_files");
}

/** Only `planStore.restoreUnreadableFile` should call this, because what is
 * on screen has to be read again after. */
export function restoreUnreadableFile(file: string, timestamp: string): Promise<void> {
  return invoke<void>("restore_unreadable_file", { file, timestamp });
}

/** The household behind a scenario: its people, accounts, and the dated
 * balance observations every scenario of that household projects from.
 *
 * The `Plan` a scenario loads as already carries the balances themselves;
 * what only this has is how old they are — which is what the as-of cue on
 * the Plan screen, the comparison and the report will read (#110). */
export function getHousehold(scenarioId: string): Promise<Household> {
  return invoke<Household>("get_household", { id: scenarioId });
}

export function setActivePlan(id: string): Promise<void> {
  return invoke<void>("set_active_plan", { id });
}

/** A new scenario branched off `id`. With `changes`, that scenario's plan with
 * other settings, the new one is written with those in one go. */
export function duplicatePlan(
  id: string,
  newName: string,
  changes?: Plan,
): Promise<Plan> {
  return invoke<Plan>("duplicate_plan", { id, newName, changes });
}

export function deletePlan(id: string): Promise<void> {
  return invoke<void>("delete_plan", { id });
}

/** A plan's snapshot timestamps, newest first — see StorageSettings. */
export function listSnapshots(id: string): Promise<string[]> {
  return invoke<string[]>("list_snapshots", { id });
}

export function restoreSnapshot(id: string, timestamp: string): Promise<Plan> {
  return invoke<Plan>("restore_snapshot", { id, timestamp });
}

/** Records a sitting and returns the active scenario recomposed against the
 * refreshed facts, so the caller can open it without a second round-trip. */
export function refreshHousehold(request: RefreshRequest): Promise<Plan> {
  return invoke<Plan>("refresh_household", { request });
}

export function getPresets(): Promise<Presets> {
  return invoke<Presets>("get_presets");
}

export function engineVersion(): Promise<string> {
  return invoke<string>("engine_version");
}

export function getStorageInfo(): Promise<StorageInfo> {
  return invoke<StorageInfo>("get_storage_info");
}

export function chooseStorageDir(): Promise<string | null> {
  return invoke<string | null>("choose_storage_dir");
}

/** Only `planStore.changeStorageDir` should call this: a pending edit has to
 * be saved before the folder changes, and everything reloaded after. */
export function setStorageDir(path: string): Promise<StorageChange> {
  return invoke<StorageChange>("set_storage_dir", { path });
}

export function revealStorageDir(): Promise<void> {
  return invoke<void>("reveal_storage_dir");
}

export function getTaxFigures(): Promise<TaxFiguresState> {
  return invoke<TaxFiguresState>("get_tax_figures");
}

/** Rejects with the validation problems, having written nothing, when the
 * figures are not usable. */
export function saveTaxFigures(figures: TaxFigures): Promise<void> {
  return invoke<void>("save_tax_figures", { figures });
}

/** Paths per Monte Carlo run. Always concrete — the backend resolves "unset"
 * to its own default, and clamps, so the frontend holds neither number. */
export function getMonteCarloPaths(): Promise<number> {
  return invoke<number>("get_monte_carlo_paths");
}

export function setMonteCarloPaths(paths: number): Promise<void> {
  return invoke<void>("set_monte_carlo_paths", { paths });
}

/** Opens a folder picker and writes a timestamped copy of the whole plans
 * directory there. Resolves to the created folder's path, or null if the
 * user cancels the picker. */
export function exportPlans(): Promise<string | null> {
  return invoke<string | null>("export_plans");
}

/** Opens a save-file dialog pre-filled with `suggestedName` and writes
 * `contents` there. Resolves to the written path, or null if the user
 * cancels the picker. */
export function exportTextFile(
  suggestedName: string,
  contents: string,
): Promise<string | null> {
  return invoke<string | null>("export_text_file", { suggestedName, contents });
}

/** Renders this window straight to a paginated PDF file at a user-chosen
 * path — no print dialog involved, but paginated exactly as one would be,
 * via `@media print` (App.css) and the real print pipeline. macOS only
 * today. Resolves to the written path, or null if the user cancels the
 * picker. */
export function exportReportPdf(suggestedName: string): Promise<string | null> {
  return invoke<string | null>("export_report_pdf", { suggestedName });
}

/** Calls `onQuit` whenever something asks the app to quit. Until this is
 * called the app quits without asking; after it, the app waits for
 * `answerQuit`, for up to five seconds (`src-tauri/src/quit.rs`). */
export function watchQuit(onQuit: () => void): Promise<void> {
  const channel = new Channel<null>();
  channel.onmessage = onQuit;
  return invoke<void>("watch_quit", { onQuit: channel });
}

/** Quits, or says the app is staying open for now, which stops the limit.
 * True after an earlier false still quits. */
export function answerQuit(quit: boolean): Promise<void> {
  return invoke<void>("answer_quit", { quit });
}
