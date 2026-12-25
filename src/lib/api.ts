// Typed wrappers over the Tauri commands. All request/response shapes come
// from the ts-rs generated types — never hand-declare engine types here.

import { Channel, invoke } from "@tauri-apps/api/core";
import type { BacktestResult } from "../types/generated/BacktestResult";
import type { CohortDetail } from "../types/generated/CohortDetail";
import type { Household } from "../types/generated/Household";
import type { MonteCarloConfig } from "../types/generated/MonteCarloConfig";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";
import type { TaxFigures } from "../types/generated/TaxFigures";
import type { YearMonth } from "../types/generated/YearMonth";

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
// whole comparison. Neither shape is a ts-rs domain type (this is a
// command-only response), so it's hand-declared like StorageInfo below.
export type ProjectionResult = { Ok: Projection } | { Err: string };

export function runProjections(plans: Plan[]): Promise<ProjectionResult[]> {
  return invoke<ProjectionResult[]>("run_projections", { plans });
}

/** One progress report from an in-flight Monte Carlo run — a command-only
 * shape (src-tauri/src/commands.rs), hand-declared like StorageInfo. */
export interface MonteCarloProgress {
  run_id: number;
  completed: number;
  total: number;
}

/** One entry per scenario, in request order — same shape and same reasoning
 * as `ProjectionResult`: an invalid scenario gets its own Err rather than
 * blanking the comparison. */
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

/** The path-count limits, from the backend: the clamp range and the count
 * above which runs are on demand rather than automatic after every edit. */
export interface MonteCarloLimits {
  min_paths: number;
  max_paths: number;
  auto_run_max_paths: number;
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

/** One person as the new-plan form collects them. A command-only input
 * shape (src-tauri/src/commands.rs), hand-declared like StorageInfo — the
 * generated `Person` carries an id and a life expectancy the form does not
 * ask for and the backend derives. */
export interface NewPerson {
  name: string;
  birth: YearMonth;
  retirement: YearMonth;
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

/** The same thing done to one or more scenarios, given by name. Mirrors
 * `ScenarioChange` in `src-tauri/src/account_changes.rs`. */
export interface ScenarioChange {
  what: string;
  scenarios: string[];
}

/** What an edit to an account did to settings that depend on it. Mirrors
 * `AccountEffects` in `src-tauri/src/account_changes.rs`. */
export interface AccountEffects {
  changed: ScenarioChange[];
  /** What keeps a scenario from projecting until the user has dealt with it. */
  left: ScenarioChange[];
}

/** Resolves to what the save changed in this and the other scenarios, which is
 * nothing unless an account was added, removed, retyped or re-owned. */
export function savePlan(plan: Plan): Promise<AccountEffects> {
  return invoke<AccountEffects>("save_plan", { plan });
}

/** The open plan after an edit to its accounts, with the settings that depend
 * on them brought into line, and what that changed. Mirrors `SettledPlan` in
 * `src-tauri/src/account_changes.rs`. */
export interface SettledPlan {
  plan: Plan;
  changed: string[];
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

/** One row of the scenario switcher. A command-only response shape
 * (src-tauri/src/commands.rs), hand-declared like StorageInfo.
 *
 * Every scenario belongs to a household, and scenarios of one household
 * share every balance — so the switcher groups by `household_id` rather
 * than showing a flat list in which two families' "Base plan" sit side by
 * side. `sample` is the household's, so a row can be badged as an example
 * without loading the scenario behind it. */
export interface PlanSummary {
  /** The scenario's key; see above. */
  id: string;
  name: string;
  household_id: string;
  household_name: string;
  sample: boolean;
}

export function listPlans(): Promise<PlanSummary[]> {
  return invoke<PlanSummary[]>("list_plans");
}

/** A household file in the plans folder that the app is not using, because
 * `used` holds the same household — `storage::IgnoredFile`. */
export interface IgnoredFile {
  file: string;
  used: string;
  household_id: string;
  /** It differs from the one in use and was written later. */
  newer: boolean;
}

export function listIgnoredFiles(): Promise<IgnoredFile[]> {
  return invoke<IgnoredFile[]>("list_ignored_files");
}

/** A household file in the plans folder that can't be opened —
 * `storage::UnreadableFile`. */
export interface UnreadableFile {
  file: string;
  /** Only `damaged` says anything against what is in the file. */
  problem: "damaged" | "newer_version" | "no_access";
  reason: string;
  /** The file in use that holds the same household, if there is one. */
  used: string | null;
  /** What it was called before it was renamed, if that is known and free. */
  old_name: string | null;
  /** The timestamp of the newest snapshot that could replace it. */
  snapshot: string | null;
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

/** One account's balance as read off a statement this sitting. `cost_basis`
 * is taxable accounts only, exactly as on the account itself. */
export interface AccountReading {
  id: string;
  balance: number;
  cost_basis: number | null;
}

/** The one Social Security figure a statement restates. The full retirement
 * age is fixed by birth year and is not a reading, so it is not sent. */
export interface BenefitReading {
  id: string;
  benefit_at_fra: number;
}

/** Which start-dollar figure a `RateChange` is about. Serde's default
 * externally-tagged enum shape, the same one `AllocationRef` and
 * `StreamBoundary` use on the way out. */
export type RateTarget =
  | { Stream: { id: string } }
  | { Contribution: { account: string; id: string } }
  | { OneTimeContribution: { account: string; id: string } };

/** One re-affirmed rate. `amount` is the final figure — kept, grown, or
 * retyped — because the backend deliberately grows nothing on its own; see
 * `grownRate`. */
export interface RateChange {
  target: RateTarget;
  amount: number;
  /** The sibling scenarios to write it into as well. The backend writes one
   * only if its figure still matches the one being replaced. */
  sibling_ids: string[];
}

/** What the Refresh screen sends back (#111). A command-only input shape
 * (src-tauri/src/refresh.rs), hand-declared like `NewPerson`.
 *
 * `accounts` carries every account the screen showed, changed or not: which
 * ones actually gain a dated observation is decided in Rust by comparison,
 * not asserted here. `rates` carries only the figures the user changed —
 * keep is the default and needs no entry. */
export interface RefreshRequest {
  scenario_id: string;
  as_of: YearMonth;
  accounts: AccountReading[];
  benefits: BenefitReading[];
  rates: RateChange[];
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

// StorageInfo is a Tauri-command-only response shape (src-tauri/src/commands.rs),
// not an engine domain type, so it isn't part of the ts-rs pipeline — hand-declared
// here like any other command wrapper's shape.
export interface StorageInfo {
  effective_dir: string;
  /** The folder should be there and isn't. False on a first launch. */
  missing: boolean;
  is_default: boolean;
  default_dir: string;
}

export function getStorageInfo(): Promise<StorageInfo> {
  return invoke<StorageInfo>("get_storage_info");
}

export function chooseStorageDir(): Promise<string | null> {
  return invoke<string | null>("choose_storage_dir");
}

/** What a change of folder did — `migrate::StorageChange`. `unchanged`: it is
 * the folder already in use. `opened_existing`: it had plans, and nothing was
 * copied; `opened_without_tax_figures` is the same with the built-in figures
 * in force. `copied`: it had none, and received a copy of the current ones.
 * `nothing_to_copy`: it had none, and neither did the folder left. */
export type StorageChange =
  | "unchanged"
  | "opened_existing"
  | "opened_without_tax_figures"
  | "copied"
  | "nothing_to_copy";

/** Only `planStore.changeStorageDir` should call this: a pending edit has to
 * be saved before the folder changes, and everything reloaded after. */
export function setStorageDir(path: string): Promise<StorageChange> {
  return invoke<StorageChange>("set_storage_dir", { path });
}

export function revealStorageDir(): Promise<void> {
  return invoke<void>("reveal_storage_dir");
}

// Also a command-only shape, hand-declared like StorageInfo — though what it
// carries is the generated TaxFigures. `figures` is what projections use:
// the file's, or the built-in set when `error` says the file could not be
// used. `built_in` is what the editor's reset offers.
export interface TaxFiguresState {
  path: string;
  figures: TaxFigures;
  built_in: TaxFigures;
  error: string | null;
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
