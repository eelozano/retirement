//! Tauri IPC surface — a thin adapter over the engine and storage layers.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use engine::model::{Household, Plan, TaxFigures};
use engine::presets::Presets;
use engine::{
    BacktestResult, CohortDetail, MonteCarloConfig, MonteCarloResult, Projection, RunControl,
};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use ts_rs::TS;

use crate::account_changes::{settle_open, AccountEffects, SettledPlan};
use crate::opened::{key, ScenarioRef, Session};
use crate::{migrate, refresh, settings, storage, tax_figures};

/// Household ids already snapshotted into history this session, so the
/// once-per-session pre-edit snapshot (see `save_plan`) fires on the first
/// save of a launch, not on every debounced autosave after that.
#[derive(Default)]
pub struct SnapshotState(Mutex<HashSet<String>>);

impl SnapshotState {
    /// Snapshots the household holding a scenario, the first time since
    /// launch that any of its scenarios is about to change. A snapshot is the
    /// whole household, so one per scenario would fill its bounded history
    /// with near-copies (#244).
    ///
    /// And again when its file was changed outside the app since: the save
    /// that follows puts the open plan's facts over whatever that was.
    ///
    /// The one gate `save_plan` and `refresh_household` share, so a refresh
    /// followed by an edit is one "how the plan looked when I sat down"
    /// entry, not two. A delete and a restore take their own, every time.
    fn snapshot_before_change<'a>(
        &self,
        base: &Path,
        at: impl Into<ScenarioRef<'a>>,
    ) -> Result<(), String> {
        let at = at.into();
        let (path, household) = storage::household_of(base, &at)?;
        let id = household.id;
        let changed = at.session.is_some_and(|s| s.changed_outside(&id, &path));
        if self.0.lock().unwrap().insert(id.clone()) || changed {
            storage::snapshot_file(base, &path, &id)?;
        }
        Ok(())
    }

    /// Forgets every id, as at launch. The gate is keyed by id alone, and
    /// another storage folder can hold a household with the same one, whose
    /// first edit needs its own snapshot.
    fn start_over(&self) {
        self.0.lock().unwrap().clear();
    }
}

/// Held while a household file is read, changed and written back, by the three
/// commands that do so off the main thread and can overlap (#249): `save_plan`,
/// `delete_plan` and `restore_unreadable_file`. The others run on the main
/// thread without it, and rely on the frontend sending them only once the last
/// save and any delete or restore have ended (`leavePlan` in `planStore.ts`).
#[derive(Default)]
pub struct HouseholdWrites(Mutex<()>);

/// The Monte Carlo run currently in flight, if any: its id and the handle
/// that stops it. One slot, not a map — the app has one window and one
/// headline, and starting a run supersedes whatever was running. The id is
/// what lets `cancel_monte_carlo` ignore a stale Cancel click aimed at a run
/// that has already been replaced.
#[derive(Default)]
pub struct MonteCarloState(Mutex<Option<(u32, Arc<RunControl>)>>);

impl MonteCarloState {
    /// Takes the single run slot for `run_id`, cancelling whatever held it.
    /// One slot for every caller, deliberately: a comparison batch and the
    /// Plan screen's own run would otherwise compete for the same rayon
    /// pool, each making the other look slow. Nothing here ranks
    /// the callers: the frontend's Scenarios and What-if screens hold their
    /// batches until the Plan screen's run has finished, so opening one
    /// doesn't leave that screen's number stale.
    fn claim(&self, run_id: u32) -> Arc<RunControl> {
        let control = Arc::new(RunControl::new());
        if let Some((_, previous)) = self.0.lock().unwrap().replace((run_id, control.clone())) {
            previous.cancel();
        }
        control
    }

    /// Releases the slot, but only if it is still `run_id`'s: a newer run may
    /// already have replaced it, and that one's handle must stay reachable.
    fn release(&self, run_id: u32) {
        let mut slot = self.0.lock().unwrap();
        if matches!(&*slot, Some((id, _)) if *id == run_id) {
            *slot = None;
        }
    }

    /// Stops the in-flight run if it is still the one the caller means. A
    /// Cancel aimed at a run that has since been replaced is a no-op rather
    /// than a cancel of its successor.
    fn cancel_if_current(&self, run_id: u32) {
        if let Some((id, control)) = &*self.0.lock().unwrap() {
            if *id == run_id {
                control.cancel();
            }
        }
    }
}

/// Where settings.json lives — fixed, not user-configurable (it's what
/// makes the plans directory itself relocatable without a bootstrapping
/// chicken-and-egg problem).
fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(root) = settings::data_root_override() {
        return Ok(root.join("config"));
    }
    app.path()
        .app_config_dir()
        .map_err(|e| format!("resolving app config dir: {e}"))
}

/// The computed default plans dir (Documents/Retirement Planner, or the
/// Linux home-dir fallback), independent of any user override.
fn default_plans_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(root) = settings::data_root_override() {
        return Ok(root);
    }
    settings::default_plans_dir(app.path().document_dir().ok(), app.path().home_dir().ok())
}

/// Resolved effective plans base dir — the user's chosen location if one is
/// set in settings.json, else the computed default. Replaces the old,
/// hardcoded `app_data_dir`-only `data_dir`.
///
/// An error when that folder has gone missing (#242), which keeps every
/// command that goes through here from recreating it.
fn plans_base_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    settings::existing_plans_dir(&config_dir(app)?, &default_plans_dir(app)?)
}

/// `plans_base_dir` whether or not the folder is there, for the two commands
/// Settings needs to say where it was and to choose another.
fn configured_base_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    settings::effective_plans_dir(&config_dir(app)?, &default_plans_dir(app)?)
}

/// The yearly tax figures every projection runs under, read fresh from the
/// storage folder so an edit to `tax-figures.yaml` applies at the next
/// recalculation. A file that cannot be used falls back to the built-in
/// figures rather than failing the projection — see `tax_figures`.
fn figures_in_force(app: &tauri::AppHandle) -> Result<TaxFigures, String> {
    Ok(tax_figures::load(&plans_base_dir(app)?).figures)
}

/// The pre-#13 storage location, used only to detect and migrate old plans
/// on first launch after this feature ships.
fn legacy_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // Under an override, point at a path inside the root that will not
    // exist, so a demo run never migrates the real legacy plans into itself.
    if let Some(root) = settings::data_root_override() {
        return Ok(root.join("legacy"));
    }
    app.path()
        .app_data_dir()
        .map_err(|e| format!("resolving legacy app data dir: {e}"))
}

/// A plan that fails validation is never simulated or written to disk; every
/// message is user-facing (see `engine::model::validate`), so callers can
/// join them straight into a banner.
fn require_valid(plan: &Plan) -> Result<(), String> {
    let errors = plan.validate();
    if errors.is_empty() {
        return Ok(());
    }
    Err(errors
        .into_iter()
        .map(|e| e.message)
        .collect::<Vec<_>>()
        .join("\n"))
}

/// Stateless projection: the frontend sends the full plan (a few KB) and gets
/// the full deterministic projection back.
#[tauri::command]
pub fn run_projection(app: tauri::AppHandle, plan: Plan) -> Result<Projection, String> {
    require_valid(&plan)?;
    Ok(engine::run_deterministic(&plan, &figures_in_force(&app)?))
}

/// The plan replayed against every start year in the bundled history
/// (#178): one summary per start year and the counts behind the historical
/// success rate. About one run per year since 1871 — a few percent of a
/// default Monte Carlo — so there is no progress channel or cancel; it runs
/// on a blocking thread for the same reason Monte Carlo does.
#[tauri::command]
pub async fn run_backtest(app: tauri::AppHandle, plan: Plan) -> Result<BacktestResult, String> {
    require_valid(&plan)?;
    let figures = figures_in_force(&app)?;
    tauri::async_runtime::spawn_blocking(move || engine::run_backtest(&plan, &figures))
        .await
        .map_err(|e| format!("backtest worker failed: {e}"))
}

/// One start year of `run_backtest` in full, for its year-by-year ledger.
/// Re-run on demand rather than carried in the summary: one run is cheap,
/// and every cohort's full projection would be megabytes over IPC.
#[tauri::command]
pub async fn run_backtest_cohort(
    app: tauri::AppHandle,
    plan: Plan,
    start_year: i32,
) -> Result<CohortDetail, String> {
    require_valid(&plan)?;
    let figures = figures_in_force(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        engine::run_backtest_cohort(&plan, &figures, start_year)
    })
    .await
    .map_err(|e| format!("backtest worker failed: {e}"))?
    .ok_or_else(|| format!("{start_year} is outside the historical record"))
}

/// Load the current plan, or `None` when the user has none. Before looking,
/// runs the two one-shot, copy-forward migrations: legacy pre-#13 JSON
/// plans into the new location as YAML, and version-1 files — one
/// self-contained plan each — into version-2 households (#109). Neither is
/// permanent dual-format support; both are no-ops once they have run.
///
/// If a scenario was chosen as active in a previous session, it's loaded
/// directly; otherwise falls back to the first stored scenario. The active
/// id also decides whose balances a migrated household keeps, which is why
/// it is read before the migration rather than after.
///
/// `None` means a fresh install (or a user who deleted every scenario), and
/// the frontend shows the welcome screen, once `list_unreadable_files` has
/// told it there is nothing it missed. It deliberately does **not** mean
/// "invent a household": bootstrapping the example plan here was #103.
#[tauri::command]
pub fn load_plan(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
) -> Result<Option<Plan>, String> {
    let base = plans_base_dir(&app)?;
    let config = config_dir(&app)?;
    let active = settings::active_plan_id(&config);
    let found = migrate::find_at_startup(
        &base,
        || Ok(legacy_data_dir(&app)?.join("plans")),
        active.as_deref(),
        settings::used_before(&config)?,
    )?;
    found
        .map(|(household, plan)| read_keyed(&base, &session, &key(&household, &plan.id)))
        .transpose()
}

/// The scenario `key` names, as the frontend is to have it: carrying its key,
/// and with the file it was read from remembered.
fn read_keyed(base: &Path, session: &Session, key: &str) -> Result<Plan, String> {
    let at = session.at(key);
    Ok(at.keyed(storage::load_plan(base, &at)?))
}

/// First simulated month for a plan created today: **this** month.
///
/// It used to be January of the current year, on the reasoning that periods
/// are annual and the tax model is a calendar-year model. The periods are
/// still calendar years — the engine lays its grid on January boundaries
/// and opens with a prorated stub — but the start is now the month the
/// household actually sat down, because that is the month their balances
/// are from. A plan created in September no longer applies a full year of
/// salary, contributions, spending and growth to balances that are already
/// eight months into it (#106).
///
/// UTC rather than local time: `time`'s local offset needs a feature flag
/// and is unsound in a multi-threaded process. The two can disagree only on
/// the first or last day of a month, and only by one month on a figure the
/// user can see named on the Plan screen.
fn new_plan_start() -> engine::model::YearMonth {
    let now = time::OffsetDateTime::now_utc();
    engine::model::YearMonth::new(now.year(), u8::from(now.month()))
}

/// One person as the new-plan form collects them. A command-only input
/// shape: `engine::model::Person` deserializes only through a private wire
/// struct, and the form has no business supplying an id or a life
/// expectancy — those are derived in the backend.
#[derive(serde::Deserialize, TS)]
#[ts(export)]
pub struct NewPerson {
    name: String,
    birth: engine::model::YearMonth,
    retirement: engine::model::YearMonth,
}

/// The life expectancy someone described on the welcome form starts with,
/// which asks for none: the usual planning age, or five years past their age
/// at the plan start if that is later, so nobody is created already past it.
/// Never above 120, the highest the People screen takes.
fn starting_life_expectancy(
    birth: engine::model::YearMonth,
    start: engine::model::YearMonth,
) -> u8 {
    let usual = engine::presets::default_assumptions().plan_end_age;
    let age = birth.months_until(start) / 12;
    (age + 5).clamp(i64::from(usual), 120) as u8
}

/// Creates a plan for a household the user has just described: their people,
/// and nothing else — no accounts, no income, no spending.
///
/// This is the path #103 was missing. Before it, `duplicate_plan` was the
/// only way to make a scenario, so "start fresh" meant editing someone
/// else's numbers down and hoping you caught them all.
#[tauri::command]
pub fn create_plan(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
    name: String,
    people: Vec<NewPerson>,
) -> Result<Plan, String> {
    if people.is_empty() {
        return Err("A plan needs at least one person.".to_string());
    }
    let base = plans_base_dir(&app)?;
    let ids = storage::person_ids(&people.iter().map(|p| p.name.as_str()).collect::<Vec<_>>());
    let people = people
        .into_iter()
        .zip(ids)
        .map(|(p, id)| engine::model::Person {
            id,
            name: p.name,
            birth: p.birth,
            retirement: p.retirement,
            life_expectancy_age: starting_life_expectancy(p.birth, new_plan_start()),
        })
        .collect();

    // Validate before anything is written: `people` came from the frontend,
    // and a plan the engine would reject must not reach the plans directory
    // where it would fail to load on every launch after this.
    let plan = storage::new_plan(&name, new_plan_start(), people);
    require_valid(&plan)?;
    let created = storage::create_plan(&base, plan)?;
    read_keyed(&base, &session, &key(&created.id, &created.id))
}

/// Writes a copy of the invented example household and returns it — the
/// "load an example to look around" half of the welcome screen. The plan
/// carries `sample: true` so the UI labels it as an example for as long as
/// it exists.
#[tauri::command]
pub fn create_sample_plan(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
) -> Result<Plan, String> {
    let base = plans_base_dir(&app)?;
    let created = storage::create_sample_plan(&base, new_plan_start())?;
    read_keyed(&base, &session, &key(&created.id, &created.id))
}

/// Saves a plan, snapshotting its household's pre-edit state into history
/// first — but only on the first save for that household since app launch. The store
/// autosaves on a debounce after every edit, so gating on session-once
/// keeps each history entry meaning "how the plan looked when I sat down"
/// rather than one entry per keystroke.
///
/// Off the main thread, where a disk that stops answering would freeze the
/// app and even Cmd+Q with it (#249). The frontend sends one save at a time.
///
/// Returns what an edit to an account changed in other settings, by scenario.
#[tauri::command(async)]
pub fn save_plan(
    app: tauri::AppHandle,
    state: tauri::State<SnapshotState>,
    session: tauri::State<Session>,
    writes: tauri::State<HouseholdWrites>,
    plan: Plan,
) -> Result<AccountEffects, String> {
    require_valid(&plan)?;
    let base = plans_base_dir(&app)?;
    let _writing = writes.0.lock().unwrap_or_else(PoisonError::into_inner);
    let at = session.at(&plan.id);
    state.snapshot_before_change(&base, &at)?;
    storage::save_plan_at(&base, &at, &plan)
}

/// Brings the open plan's own settings into line with an edit to its
/// accounts, before it is projected and saved. `before` is the plan as last
/// saved. See `engine::model::settle_accounts`.
#[tauri::command]
pub fn settle_accounts(plan: Plan, before: Plan) -> SettledPlan {
    settle_open(plan, &before)
}

/// One row of the scenario switcher: the scenario, and the household whose
/// balances it projects. A command-only response shape, not the storage
/// layer's `PlanSummary`.
#[derive(Serialize, TS)]
#[ts(export)]
pub struct PlanSummary {
    /// The scenario's key, not its id in the file; see `opened.rs`.
    id: String,
    name: String,
    /// Which household this scenario belongs to. Scenarios of one household
    /// share every balance, so the switcher groups by it rather than
    /// presenting a flat list in which "Base plan" and "Base plan" mean two
    /// different families.
    household_id: String,
    household_name: String,
    /// The household's example flag, so a row can be badged without loading
    /// the scenario behind it.
    sample: bool,
    /// The one the household's other scenarios are compared with: see
    /// `storage::PlanSummary::first`.
    first: bool,
}

#[tauri::command]
pub fn list_plans(app: tauri::AppHandle) -> Result<Vec<PlanSummary>, String> {
    Ok(storage::list_plans(&plans_base_dir(&app)?)?
        .into_iter()
        .map(|s| PlanSummary {
            id: key(&s.household_id, &s.id),
            name: s.name,
            household_id: s.household_id,
            household_name: s.household_name,
            sample: s.sample,
            first: s.first,
        })
        .collect())
}

/// Household files in the plans directory that the app is not using because
/// another holds the same household, for the frontend to name (#241).
#[tauri::command]
pub fn list_ignored_files(app: tauri::AppHandle) -> Result<Vec<storage::IgnoredFile>, String> {
    storage::ignored_files(&plans_base_dir(&app)?)
}

/// Household files in the plans directory that can't be opened, with the
/// newest snapshot of each, for the frontend to name (#242).
#[tauri::command]
pub fn list_unreadable_files(
    app: tauri::AppHandle,
) -> Result<Vec<storage::UnreadableFile>, String> {
    storage::unreadable_files(&plans_base_dir(&app)?)
}

/// Puts a snapshot in place of a file `list_unreadable_files` named. The
/// damaged file goes to `.trash`. The caller reloads what it shows.
///
/// Off the main thread because it may have to wait for a save.
#[tauri::command(async)]
pub fn restore_unreadable_file(
    app: tauri::AppHandle,
    writes: tauri::State<HouseholdWrites>,
    file: String,
    timestamp: String,
) -> Result<(), String> {
    let _writing = writes.0.lock().unwrap_or_else(PoisonError::into_inner);
    storage::restore_unreadable(&plans_base_dir(&app)?, &file, &timestamp)
}

/// The household behind a scenario: its facts, and the month its balances
/// are as of. The `Plan` a scenario composes to carries the balances
/// themselves, but not how old they are — that lives here, and is what the
/// as-of cue reads (#110).
#[tauri::command]
pub fn get_household(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
    id: String,
) -> Result<Household, String> {
    storage::load_household(&plans_base_dir(&app)?, session.at(&id))
}

/// Loads a specific scenario, e.g. when switching in the scenario picker. Its
/// `id`, like every one the frontend sends, is a key; see `opened.rs`.
#[tauri::command]
pub fn load_plan_named(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
    id: String,
) -> Result<Plan, String> {
    read_keyed(&plans_base_dir(&app)?, &session, &id)
}

/// The scenario is on screen now: the file it was read from is the one its
/// edits go to, and it is the one to load on next launch.
#[tauri::command]
pub fn set_active_plan(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
    id: String,
) -> Result<(), String> {
    if let Some(household) = session.at(&id).household {
        session.opened(&household);
    }
    settings::set_active_plan_id(&config_dir(&app)?, &id)
}

/// Branches a new scenario off an existing one under a new name, so the
/// user can explore an alternative without losing the original. It copies
/// the scenario's *policy* only: the household's balances are shared, not
/// duplicated, so the two scenarios cannot drift apart on a fact (#109).
///
/// `changes` is how a What-if is saved: the scenario with its settings moved,
/// which the new one is written with. Refused, nothing is written.
#[tauri::command]
pub fn duplicate_plan(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
    id: String,
    new_name: String,
    changes: Option<Plan>,
) -> Result<Plan, String> {
    if let Some(plan) = &changes {
        require_valid(plan)?;
    }
    let at = session.at(&id);
    let base = plans_base_dir(&app)?;
    let copy = storage::duplicate_plan_with(&base, &at, &new_name, changes.as_ref())?;
    Ok(at.keyed(copy))
}

/// Removes a scenario — including the last one, which returns the app to the
/// welcome screen.
///
/// Refusing the last delete (as this did before #103) meant a user handed the
/// example household on first run could not get rid of it without first
/// duplicating it. Deletion is still not destruction: deleting a household's
/// last scenario moves its whole file to `.trash`, and deleting any other
/// leaves the household's facts where they are. Both snapshot the household
/// first, outside `SnapshotState`'s once-per-session gate.
///
/// Off the main thread because it may have to wait for a save.
#[tauri::command(async)]
pub fn delete_plan(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
    writes: tauri::State<HouseholdWrites>,
    id: String,
) -> Result<(), String> {
    let _writing = writes.0.lock().unwrap_or_else(PoisonError::into_inner);
    storage::delete_plan(&plans_base_dir(&app)?, session.at(&id))
}

/// A plan's snapshot history, newest first, for the restore UI in Storage
/// settings.
#[tauri::command]
pub fn list_snapshots(app: tauri::AppHandle, id: String) -> Result<Vec<String>, String> {
    storage::list_snapshots(&plans_base_dir(&app)?, &id)
}

/// Restores a **household** to a prior snapshot — its balances and every
/// one of its scenarios together, since that is what one file holds —
/// itself snapshotting the pre-restore state first so restoring is
/// undoable. Returns the restored plan so the caller can re-activate it
/// without a second round-trip; it is the scenario the caller was on, or
/// the household's first if that scenario did not exist yet.
#[tauri::command]
pub fn restore_snapshot(
    app: tauri::AppHandle,
    session: tauri::State<Session>,
    id: String,
    timestamp: String,
) -> Result<Plan, String> {
    let at = session.at(&id);
    let restored = storage::restore_snapshot(&plans_base_dir(&app)?, &at, &timestamp)?;
    Ok(at.keyed(restored))
}

/// Records a refresh: the balances the household has just re-read, dated to
/// the month they sat down, with the projection's start moved there (#111).
///
/// Snapshots the pre-refresh household into `.history` on the same
/// once-per-session gate as `save_plan`, so a refresh is one more "how the
/// plan looked when I sat down" entry rather than a special kind of edit.
/// The unpruned pre-refresh copy `refresh::refresh_household` keeps under
/// `.refreshes/` is a different thing with a different purpose — see that
/// module.
///
/// Returns the active scenario recomposed against the new facts, so the
/// caller can open it without a second round-trip, exactly as
/// `restore_snapshot` does.
#[tauri::command]
pub fn refresh_household(
    app: tauri::AppHandle,
    state: tauri::State<SnapshotState>,
    session: tauri::State<Session>,
    request: refresh::RefreshRequest,
) -> Result<Plan, String> {
    let base = plans_base_dir(&app)?;
    let at = session.at(&request.scenario_id);
    state.snapshot_before_change(&base, &at)?;
    let request = request.within(&at);
    let refreshed = refresh::refresh_household_at(&base, &at, &request, new_plan_start())?;
    Ok(at.keyed(refreshed))
}

/// Projects several scenarios in one round-trip for the comparison view.
/// Each scenario's result is independent so one invalid or unsimulatable
/// plan doesn't blank out the rest of the comparison.
#[tauri::command]
pub fn run_projections(app: tauri::AppHandle, plans: Vec<Plan>) -> Vec<Result<Projection, String>> {
    let figures = figures_in_force(&app);
    plans
        .iter()
        .map(|plan| {
            require_valid(plan)?;
            Ok(engine::run_deterministic(plan, figures.as_ref()?))
        })
        .collect()
}

/// One progress report from an in-flight Monte Carlo run. `run_id` is echoed
/// so a report from a superseded run can be told apart from the current one;
/// `total` is the clamped path count the run is actually doing.
#[derive(Serialize, Clone, Copy, TS)]
#[ts(export)]
pub struct MonteCarloProgress {
    run_id: u32,
    completed: u32,
    total: u32,
}

/// How often the progress channel is fed. Coarse on purpose: the frontend
/// paints a count, not an animation, and at the default path count the whole
/// run is only a couple of ticks long.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);

/// Runs `work` on this thread while a scoped ticker samples `control` and
/// feeds `on_progress`. The engine itself never sees the channel — it only
/// increments its own counter, which is what lets a batch of scenarios share
/// one climbing number (see `run_monte_carlos`).
///
/// A scoped thread rather than a tokio timer: the runtime's `time` feature is
/// not otherwise needed, and a ticker that ends with the scope cannot outlive
/// the run it reports on.
fn with_progress<T>(
    control: &RunControl,
    run_id: u32,
    total: u32,
    on_progress: Channel<MonteCarloProgress>,
    work: impl FnOnce() -> T,
) -> T {
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            while !done.load(Ordering::Relaxed) {
                std::thread::sleep(PROGRESS_INTERVAL);
                if done.load(Ordering::Relaxed) {
                    break;
                }
                let _ = on_progress.send(MonteCarloProgress {
                    run_id,
                    completed: control.completed(),
                    total,
                });
            }
        });
        let result = work();
        done.store(true, Ordering::Relaxed);
        result
    })
}

/// Monte Carlo across one or more plans: N stochastic paths each, in parallel,
/// returning a success rate and per-period net-worth percentiles. The Plan
/// screen sends a batch of one, and the Scenarios and What-if screens send
/// several, which is the reason they can show probability of success at all.
///
/// Per-plan `Result`, like `run_projections`: one invalid plan gets its own
/// error and the rest of the table still fills in. The outer `Option` is the
/// batch's cancellation, and `None` is not an error: the caller asked for it
/// and keeps its last result. A cancel abandons the whole batch, since a table
/// half-measured against a superseded selection is worse than the previous one.
///
/// Async, with the engine on a blocking thread, so rayon's work never sits on
/// the IPC thread and the window stays live for the duration. Starting a run
/// cancels the one before it.
///
/// The path count arrives from the frontend, so it is clamped here as well as
/// in `settings::set_monte_carlo_paths`: this command is stateless and will run
/// whatever it is handed.
///
/// Every plan runs at the same `config`, seed included. That is the point:
/// common random numbers mean two plans are measured against the same draws,
/// so the *difference* between their success rates is far less noisy than
/// either rate's own sampling margin.
///
/// Plans run one after another rather than in parallel, since each already
/// saturates rayon across its own paths, and share one `RunControl`, whose
/// counter never resets. That is what makes batch progress a single climbing
/// number rather than a bar that restarts per plan.
#[tauri::command]
pub async fn run_monte_carlos(
    app: tauri::AppHandle,
    state: tauri::State<'_, MonteCarloState>,
    plans: Vec<Plan>,
    config: MonteCarloConfig,
    run_id: u32,
    on_progress: Channel<MonteCarloProgress>,
) -> Result<Option<Vec<Result<MonteCarloResult, String>>>, String> {
    let config = MonteCarloConfig {
        n_paths: settings::clamp_monte_carlo_paths(config.n_paths),
        ..config
    };
    let figures = figures_in_force(&app)?;

    // Validated up front so the path total can exclude the scenarios that
    // will never run: a progress bar whose ceiling counts work nobody is
    // doing would stop short of it and look stuck.
    let validated: Vec<Result<Plan, String>> = plans
        .into_iter()
        .map(|plan| require_valid(&plan).map(|()| plan))
        .collect();
    let total = config
        .n_paths
        .saturating_mul(validated.iter().filter(|p| p.is_ok()).count() as u32);

    let worker = state.claim(run_id);
    let control = worker.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        with_progress(&control, run_id, total, on_progress, || {
            validated
                .into_iter()
                .map(|plan| match plan {
                    // An invalid scenario is this scenario's error, not the
                    // batch's: `Ok(Err(_))` keeps its row and its message.
                    Err(message) => Ok(Err(message)),
                    Ok(plan) => {
                        engine::run_monte_carlo_with(&plan, &figures, &config, &control).map(Ok)
                    }
                })
                // Short-circuits on the first `Cancelled`, which is the whole
                // batch giving up rather than one scenario failing.
                .collect::<Result<Vec<_>, _>>()
        })
    })
    .await
    .map_err(|e| format!("Monte Carlo worker failed: {e}"))?;

    state.release(run_id);
    Ok(outcome.ok())
}

/// Stops the in-flight run if it is still the one the caller means; see
/// [`MonteCarloState::cancel_if_current`].
#[tauri::command]
pub fn cancel_monte_carlo(state: tauri::State<'_, MonteCarloState>, run_id: u32) {
    state.cancel_if_current(run_id);
}

/// The path-count limits, defined once here and read by the frontend rather
/// than duplicated: the clamp range, and the count above which runs are on
/// demand instead of automatic.
#[derive(Serialize, Clone, Copy, TS)]
#[ts(export)]
pub struct MonteCarloLimits {
    min_paths: u32,
    max_paths: u32,
    auto_run_max_paths: u32,
}

#[tauri::command]
pub fn get_monte_carlo_limits() -> MonteCarloLimits {
    MonteCarloLimits {
        min_paths: settings::MIN_MONTE_CARLO_PATHS,
        max_paths: settings::MAX_MONTE_CARLO_PATHS,
        auto_run_max_paths: settings::AUTO_RUN_MAX_MONTE_CARLO_PATHS,
    }
}

/// Paths per Monte Carlo run. Always a concrete number — the "unset means
/// default" resolution happens in `settings`, so the frontend never carries a
/// second copy of the default.
#[tauri::command]
pub fn get_monte_carlo_paths(app: tauri::AppHandle) -> Result<u32, String> {
    Ok(settings::monte_carlo_paths(&config_dir(&app)?))
}

#[tauri::command]
pub fn set_monte_carlo_paths(app: tauri::AppHandle, paths: u32) -> Result<(), String> {
    settings::set_monte_carlo_paths(&config_dir(&app)?, paths)
}

/// Where plans are currently stored, for display in the Storage settings
/// panel.
#[derive(Serialize, TS)]
#[ts(export)]
pub struct StorageInfo {
    effective_dir: PathBuf,
    /// The folder should be there and isn't; see `settings::plans_dir_missing`.
    missing: bool,
    is_default: bool,
    default_dir: PathBuf,
}

#[tauri::command]
pub fn get_storage_info(app: tauri::AppHandle) -> Result<StorageInfo, String> {
    let default_dir = default_plans_dir(&app)?;
    let effective_dir = configured_base_dir(&app)?;
    Ok(StorageInfo {
        missing: settings::plans_dir_missing(&config_dir(&app)?, &effective_dir)?,
        is_default: effective_dir == default_dir,
        effective_dir,
        default_dir,
    })
}

/// Opens a native folder picker. Returns `None` if the user cancels.
#[tauri::command]
pub async fn choose_storage_dir(app: tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.dialog().file().pick_folder(move |folder| {
        let tx = tx.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tx.send(folder).await;
        });
    });
    let picked = rx.recv().await.flatten();
    Ok(picked.and_then(|fp| fp.into_path().ok()))
}

/// Points plan storage at a new folder: see `migrate::change_storage_dir`,
/// which decides whether the plans are copied there. The caller must save any
/// pending edit first and reload everything after, because every command
/// resolves the folder afresh.
#[tauri::command]
pub fn set_storage_dir(
    app: tauri::AppHandle,
    state: tauri::State<SnapshotState>,
    session: tauri::State<Session>,
    path: PathBuf,
) -> Result<migrate::StorageChange, String> {
    let change =
        migrate::change_storage_dir(&config_dir(&app)?, &configured_base_dir(&app)?, &path)?;
    if change != migrate::StorageChange::Unchanged {
        state.start_over();
        session.start_over();
    }
    Ok(change)
}

/// Opens a native folder picker and writes a timestamped copy of the whole
/// plans directory and the tax figures into the chosen folder — the off-machine backup story:
/// point it at an external drive or a sync folder, by explicit user action.
/// Returns the created folder's path, or `None` if the user cancels.
#[tauri::command]
pub async fn export_plans(app: tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.dialog().file().pick_folder(move |folder| {
        let tx = tx.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tx.send(folder).await;
        });
    });
    let picked = rx.recv().await.flatten();
    let Some(dest_parent) = picked.and_then(|fp| fp.into_path().ok()) else {
        return Ok(None);
    };
    let dest = storage::export_plans(&plans_base_dir(&app)?, &dest_parent)?;
    Ok(Some(dest))
}

/// Opens a native save-file dialog and writes `contents` to wherever the
/// user picks — the projection CSV export's write side. Generic rather than
/// CSV-specific since "write this text to a user-chosen path" has no
/// export-specific logic in it; the basis-aware formatting lives entirely on
/// the frontend, which is what already knows the display basis and the
/// projection shape. Returns the written path, or `None` if the user cancels.
#[tauri::command]
pub async fn export_text_file(
    app: tauri::AppHandle,
    suggested_name: String,
    contents: String,
) -> Result<Option<PathBuf>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.dialog()
        .file()
        .set_file_name(&suggested_name)
        .add_filter("CSV", &["csv"])
        .save_file(move |path| {
            let tx = tx.clone();
            tauri::async_runtime::spawn(async move {
                let _ = tx.send(path).await;
            });
        });
    let picked = rx.recv().await.flatten();
    let Some(path) = picked.and_then(|fp| fp.into_path().ok()) else {
        return Ok(None);
    };
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;
    Ok(Some(path))
}

/// Renders the calling window's contents to a paginated PDF at a
/// user-chosen path — the printable report's "Save as PDF…" button. macOS
/// only: it drives WKWebView's real print pipeline directly (see `pdf.rs`),
/// headless and pointed at a file instead of the interactive sheet, and
/// there is no cross-platform equivalent. `@media print` in `App.css`
/// controls what's isolated and how it paginates; this command itself only
/// picks the destination and hands it off.
#[tauri::command]
pub async fn export_report_pdf(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    suggested_name: String,
) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let (tx, mut rx) = tauri::async_runtime::channel(1);
        app.dialog()
            .file()
            .set_file_name(&suggested_name)
            .add_filter("PDF", &["pdf"])
            .save_file(move |path| {
                let tx = tx.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = tx.send(path).await;
                });
            });
        let picked = rx.recv().await.flatten();
        let Some(path) = picked.and_then(|fp| fp.into_path().ok()) else {
            return Ok(None);
        };
        crate::pdf::render(window, path.clone()).await?;
        Ok(Some(path))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, window, suggested_name);
        Err("PDF export is only available on macOS today.".to_string())
    }
}

/// Reveals the current plans folder in Finder/Explorer.
#[tauri::command]
pub fn reveal_storage_dir(app: tauri::AppHandle) -> Result<(), String> {
    let dir = plans_base_dir(&app)?;
    app.opener()
        .reveal_item_in_dir(&dir)
        .map_err(|e| e.to_string())
}

/// Default assumptions and state tax profiles — defined once, in Rust —
/// with the tax figures actually in force in place of the built-in ones, so
/// the limits the account editor quotes are the ones projections use.
#[tauri::command]
pub fn get_presets(app: tauri::AppHandle) -> Result<Presets, String> {
    Ok(engine::presets::presets_for(figures_in_force(&app)?))
}

/// The tax figures for the settings window and the in-app editor: those in
/// force, where they live, and the built-in set the editor's reset offers.
/// `error` is set when `tax-figures.yaml` could not be used and the built-in
/// figures are standing in — the one place that is surfaced.
#[derive(Serialize, TS)]
#[ts(export)]
pub struct TaxFiguresState {
    path: PathBuf,
    figures: TaxFigures,
    built_in: TaxFigures,
    error: Option<String>,
}

#[tauri::command]
pub fn get_tax_figures(app: tauri::AppHandle) -> Result<TaxFiguresState, String> {
    let base = plans_base_dir(&app)?;
    let loaded = tax_figures::load(&base);
    Ok(TaxFiguresState {
        path: tax_figures::path(&base),
        figures: loaded.figures,
        built_in: TaxFigures::built_in(),
        error: loaded.error,
    })
}

/// Writes the editor's figures to `tax-figures.yaml`. Every later
/// projection reads them; re-running the ones on screen is the caller's job.
#[tauri::command]
pub fn save_tax_figures(app: tauri::AppHandle, figures: TaxFigures) -> Result<(), String> {
    tax_figures::save(&plans_base_dir(&app)?, &figures)
}

#[tauri::command]
pub fn engine_version() -> String {
    engine::version().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    // The welcome form asks for no life expectancy, so whoever it describes
    // has to come out with one they have not already reached (#228).
    #[test]
    fn a_household_of_any_age_can_create_a_plan() {
        let start = engine::model::YearMonth::new(2026, 6);
        let households: [&[i32]; 7] = [
            &[94],
            &[95],
            &[100],
            &[94, 94],
            &[95, 95],
            &[100, 100],
            &[40, 100],
        ];
        for ages in households {
            let people = ages
                .iter()
                .enumerate()
                .map(|(i, &age)| {
                    let birth = engine::model::YearMonth::new(start.year - age, start.month);
                    engine::model::Person {
                        id: format!("p{i}"),
                        name: format!("Person {i}"),
                        birth,
                        retirement: engine::model::YearMonth::new(birth.year + 65, birth.month),
                        life_expectancy_age: starting_life_expectancy(birth, start),
                    }
                })
                .collect();
            let plan = storage::new_plan("Ours", start, people);
            assert_eq!(require_valid(&plan), Ok(()), "{ages:?}");
            for (person, &age) in plan.people.iter().zip(ages) {
                let expected = i32::from(person.life_expectancy_age);
                assert!(expected > age && expected <= 120, "{ages:?}: {expected}");
            }
        }
    }

    #[test]
    fn a_new_person_is_planned_to_95_or_a_few_years_past_their_age() {
        let start = engine::model::YearMonth::new(2026, 6);
        let at = |year| starting_life_expectancy(engine::model::YearMonth::new(year, 6), start);
        assert_eq!(at(1986), 95);
        assert_eq!(at(1936), 95);
        assert_eq!(at(1932), 99);
        assert_eq!(at(1926), 105);
        // The highest the People screen takes.
        assert_eq!(at(1908), 120);
        // Born after the plan starts.
        assert_eq!(at(2027), 95);
    }

    // The Monte Carlo slot. `run_id`s come from the frontend, one per run it
    // starts, and a Cancel or a finishing run names the id it means.

    #[test]
    fn claiming_hands_out_a_live_control() {
        let state = MonteCarloState::default();
        let control = state.claim(1);
        assert!(!control.is_cancelled());
    }

    #[test]
    fn claiming_cancels_the_run_it_supersedes() {
        let state = MonteCarloState::default();
        let first = state.claim(1);
        let second = state.claim(2);
        assert!(first.is_cancelled(), "the old run is told to stop");
        assert!(!second.is_cancelled(), "the new run is not");
    }

    #[test]
    fn cancelling_the_current_run_stops_it() {
        let state = MonteCarloState::default();
        let control = state.claim(7);
        state.cancel_if_current(7);
        assert!(control.is_cancelled());
    }

    #[test]
    fn a_stale_cancel_does_not_stop_the_successor() {
        let state = MonteCarloState::default();
        let _old = state.claim(1);
        let current = state.claim(2);
        // A Cancel click aimed at run 1, arriving after run 2 replaced it.
        state.cancel_if_current(1);
        assert!(!current.is_cancelled());
    }

    #[test]
    fn cancelling_with_nothing_running_is_a_no_op() {
        let state = MonteCarloState::default();
        state.cancel_if_current(1);
        let control = state.claim(1);
        assert!(
            !control.is_cancelled(),
            "an earlier cancel is not remembered"
        );
    }

    #[test]
    fn releasing_frees_the_slot_for_its_own_run() {
        let state = MonteCarloState::default();
        let control = state.claim(1);
        state.release(1);
        // Nothing is in the slot, so a Cancel for it reaches nobody.
        state.cancel_if_current(1);
        assert!(!control.is_cancelled());
    }

    #[test]
    fn a_stale_release_leaves_the_new_run_reachable() {
        let state = MonteCarloState::default();
        let _old = state.claim(1);
        let current = state.claim(2);
        // Run 1 finishes after run 2 has taken the slot.
        state.release(1);
        state.cancel_if_current(2);
        assert!(current.is_cancelled(), "run 2 can still be cancelled");
    }

    // The once-per-session snapshot gate.

    struct TempBase(PathBuf);

    impl TempBase {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "retirement-commands-test-{tag}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempBase(dir)
        }
    }

    impl Drop for TempBase {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn household(base: &Path) -> Plan {
        storage::create_plan(base, engine::presets::seed_plan()).unwrap()
    }

    /// What `save_plan` does once the plan is valid.
    fn edit(state: &SnapshotState, base: &Path, id: &str) {
        let mut plan = storage::load_plan(base, id).unwrap();
        plan.assumptions.inflation += 0.001;
        state.snapshot_before_change(base, id).unwrap();
        storage::save_plan(base, &plan).unwrap();
    }

    fn snapshots(base: &Path, id: &str) -> usize {
        storage::list_snapshots(base, id).unwrap().len()
    }

    #[test]
    fn editing_every_scenario_of_a_household_takes_one_snapshot() {
        let base = TempBase::new("one-per-household");
        let state = SnapshotState::default();
        let mut ids = vec![household(&base.0).id];
        for n in 2..=7 {
            let name = format!("Scenario {n}");
            ids.push(
                storage::duplicate_plan(&base.0, "base-plan", &name)
                    .unwrap()
                    .id,
            );
        }

        for id in &ids {
            edit(&state, &base.0, id);
            edit(&state, &base.0, id);
        }

        assert_eq!(snapshots(&base.0, "base-plan"), 1);
    }

    #[test]
    fn each_household_has_its_own_first_change() {
        let base = TempBase::new("two-households");
        let state = SnapshotState::default();
        let first = household(&base.0);
        let second = household(&base.0);

        edit(&state, &base.0, &first.id);
        edit(&state, &base.0, &second.id);

        assert_eq!(snapshots(&base.0, &first.id), 1);
        assert_eq!(snapshots(&base.0, &second.id), 1);
    }

    #[test]
    fn a_delete_takes_its_snapshot_after_the_session_has_one() {
        let base = TempBase::new("delete-after-edit");
        let state = SnapshotState::default();
        household(&base.0);
        let other = storage::duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();
        edit(&state, &base.0, "base-plan");

        storage::delete_plan(&base.0, &other.id).unwrap();

        assert_eq!(snapshots(&base.0, "base-plan"), 2);
    }

    #[test]
    fn a_change_of_folder_makes_the_next_save_a_first_one_again() {
        let base = TempBase::new("start-over");
        let state = SnapshotState::default();
        household(&base.0);
        edit(&state, &base.0, "base-plan");

        state.start_over();
        edit(&state, &base.0, "base-plan");

        assert_eq!(snapshots(&base.0, "base-plan"), 2);
    }

    #[test]
    fn an_edit_made_outside_the_app_is_snapshotted_before_it_is_saved_over() {
        let base = TempBase::new("changed-outside");
        let (state, session) = (SnapshotState::default(), Session::default());
        household(&base.0);
        let at = session.at("base-plan/base-plan");
        let mut plan = read_keyed(&base.0, &session, "base-plan/base-plan").unwrap();
        session.opened("base-plan");
        let mut save = || {
            plan.assumptions.inflation += 0.001;
            state.snapshot_before_change(&base.0, &at).unwrap();
            storage::save_plan_at(&base.0, &at, &plan).unwrap();
        };
        save();
        save();
        assert_eq!(snapshots(&base.0, "base-plan"), 1);

        let path = storage::household_path(&base.0, "base-plan");
        let mut file = storage::load_household_file(&path).unwrap();
        file.accounts[0].observations[0].balance = 777_000.0;
        storage::save_household_file(&path, &file).unwrap();
        save();
        save();

        assert_eq!(snapshots(&base.0, "base-plan"), 2);
        let stamps = storage::list_snapshots(&base.0, "base-plan").unwrap();
        let kept = storage::restore_snapshot(&base.0, "base-plan", &stamps[0]).unwrap();
        assert_eq!(kept.accounts[0].balance, 777_000.0);
    }
}
