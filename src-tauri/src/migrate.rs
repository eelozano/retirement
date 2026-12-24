//! One-shot, copy-forward migrations. Three of them share this module
//! because they share a posture: **nothing is ever deleted**, only copied or
//! set aside, so a migration can lose data only by duplicating it.
//!
//! - `migrate_json_dir_to_yaml` brings legacy pre-#13 JSON plans from the
//!   old app-data directory into the user-visible plans directory as YAML.
//!   They arrive as version-1 documents, and the next migration picks them
//!   up.
//! - `migrate_v1_plans` turns version-1 files — one self-contained `Plan`
//!   each, every scenario carrying its own copy of every balance — into
//!   version-2 households (#109).
//! - `change_storage_dir` points the app at another storage folder from
//!   Settings, copying the plans along when that folder has none.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use engine::model::{
    decompose, empty_household, AccountsBefore, Household, HouseholdFile, HouseholdId, Plan,
};

use crate::account_changes::settle_stored;
use crate::opened::ScenarioRef;
use crate::storage::Problem;
use crate::{settings, storage, tax_figures};

/// Copy every `*.json` plan file from a legacy plans directory into
/// `to_base` (a storage base dir), converting each to YAML. Files that fail
/// to parse are left in place and simply skipped, matching
/// `storage::list_plans`'s silent-skip policy. Returns the number of plans
/// migrated.
///
/// The YAML it writes is a **version-1** document, exactly as the app wrote
/// them before #109: converting the format and splitting households are two
/// separate jobs, and `migrate_v1_plans` runs straight after this one.
pub fn migrate_json_dir_to_yaml(legacy_plans_dir: &Path, to_base: &Path) -> Result<usize, String> {
    if !legacy_plans_dir.exists() {
        return Ok(0);
    }
    let dir = storage::plans_dir(to_base);
    let mut migrated = 0;
    for entry in fs::read_dir(legacy_plans_dir)
        .map_err(|e| format!("reading {}: {e}", legacy_plans_dir.display()))?
    {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(json) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut plan) = serde_json::from_str::<Plan>(&json) else {
            continue;
        };
        // Pre-#13 JSON plans predate the #6 `id` field too; back it out of
        // the name, the way plan files were keyed before ids existed.
        if plan.id.trim().is_empty() {
            plan.id = storage::slugify(&plan.name);
        }
        let Ok(yaml) = serde_yaml_ng::to_string(&plan) else {
            continue;
        };
        fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
        if fs::write(dir.join(format!("{}.yaml", plan.id)), yaml).is_ok() {
            migrated += 1;
        }
    }
    Ok(migrated)
}

/// What `change_storage_dir` did, for the settings window to say. The
/// frontend mirrors it as `StorageChange` in `src/lib/api.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageChange {
    /// The chosen folder is the one already in use.
    Unchanged,
    /// The chosen folder already had plans: the app now uses those, and
    /// copied nothing. The tax figures are that folder's too.
    OpenedExisting,
    /// The same, but that folder has no tax figures that can be used, so the
    /// built-in ones apply.
    OpenedWithoutTaxFigures,
    /// The chosen folder had no plans, so the current ones were copied there.
    Copied,
    /// Neither folder had plans. The one left may be missing.
    NothingToCopy,
}

/// Points plan storage at `new_base`, from Settings → "Change location…".
///
/// Someone's only copy of their plans can be at either end, so no file that
/// already exists is ever written to (#239):
///
/// - The folder already in use is left alone, whatever path it was reached
///   by. Copying a file onto itself empties it.
/// - A folder that already has plans is opened as it is. Copying into it
///   could replace a plan of the same name, or mix two sets of plans.
/// - Only a folder without plans receives a copy, and each file is created
///   new (`storage::copy_new`). The copy takes each household's snapshots
///   and pre-refresh copies along (#244).
///
/// A folder whose plans can't be read is refused while the one in use opens
/// a plan, so there is something to stay with. Otherwise (#242), it is
/// opened, and the app names the files and offers their snapshots.
///
/// Two kinds of folder are refused, with what to do about them (#300): a
/// backup that was never finished, and one that holds plan files, or what may
/// be, outside `plans/` with none in it. Copying into that would put the
/// current plans inside what is likely a backup from an earlier version.
///
/// The setting is written last. If anything fails before that, the app still
/// points at the old folder and what the copy did is undone: left behind,
/// the plans copied so far would look like plans the folder already had, and
/// trying again would open that partial set.
pub fn change_storage_dir(
    config_dir: &Path,
    old_base: &Path,
    new_base: &Path,
) -> Result<StorageChange, String> {
    // The chosen folder may not exist yet, and a path has to exist to be
    // resolved.
    fs::create_dir_all(new_base).map_err(|e| format!("creating {}: {e}", new_base.display()))?;
    let marker = new_base.join(storage::UNFINISHED_MARKER);
    if marker
        .try_exists()
        .map_err(|e| format!("reading {}: {e}", marker.display()))?
    {
        return Err(format!(
            "{} is a backup that wasn't finished, so plans may be missing from it. Nothing was \
             changed. Choose another backup. To open what is in this one anyway, delete the file \
             “{}” from it first.",
            new_base.display(),
            storage::UNFINISHED_MARKER
        ));
    }
    // Ahead of the folder already in use: an earlier version pointed at its
    // own backup stayed pointed at it.
    if let Some(why) = refuse_outside_plans_folder(new_base) {
        return Err(why);
    }
    if is_same_dir(old_base, new_base) {
        return Ok(StorageChange::Unchanged);
    }

    if !storage::household_file_paths(new_base)?.is_empty() {
        if !opens_a_plan(new_base) && opens_a_plan(old_base) {
            return Err(format!(
                "The plans in {} can't be read, so nothing was changed. The app is still using {}.",
                new_base.display(),
                old_base.display()
            ));
        }
        settings::set_plans_dir(config_dir, new_base)?;
        return Ok(if tax_figures::usable(new_base) {
            StorageChange::OpenedExisting
        } else {
            StorageChange::OpenedWithoutTaxFigures
        });
    }

    let mut changes = Changes::default();
    let moved = copy_storage(old_base, new_base, &mut changes)
        .and_then(|plans| settings::set_plans_dir(config_dir, new_base).map(|()| plans));
    match moved {
        Ok(0) => Ok(StorageChange::NothingToCopy),
        Ok(_) => Ok(StorageChange::Copied),
        Err(e) => {
            changes.undo();
            Err(e)
        }
    }
}

/// Why `dir` is refused for what it holds outside `plans/`, where the app
/// looks, when `plans/` holds no plan file. Plan files directly in it are a
/// backup as earlier versions wrote it (#300), or a `plans` folder itself.
///
/// It goes by what is in the files, so other YAML doesn't count, and by the
/// snapshots too, which still tell when the plan files are gone or damaged.
/// What can't be told apart is refused as well: taking it for an empty folder
/// would copy the current plans into it.
fn refuse_outside_plans_folder(dir: &Path) -> Option<String> {
    if !storage::household_file_paths(dir).is_ok_and(|files| files.is_empty()) {
        return None;
    }
    let mut unsure = None;
    let mut holds_plan = |files: Result<Vec<PathBuf>, String>| {
        let mut found = false;
        match files {
            Err(why) => {
                unsure.get_or_insert(why);
            }
            Ok(files) => {
                for file in files.iter().filter(|f| !f.is_dir()) {
                    match is_plan(file) {
                        Ok(is) => found |= is,
                        Err(why) => {
                            unsure.get_or_insert(why);
                        }
                    }
                }
            }
        }
        found
    };
    let at_top = holds_plan(storage::yaml_files(dir));
    let kept: Vec<&str> = storage::KEPT_BY_ID
        .into_iter()
        .filter(|kind| holds_plan(kept_files(&dir.join(kind))))
        .collect();
    // A file that can't be read may hold more than its snapshots do, so that
    // is said before any steps for bringing one back.
    match unsure {
        Some(why) if !at_top => Some(format!(
            "Not everything in {} can be read, so nothing was changed: {why}.",
            dir.display()
        )),
        _ => (at_top || !kept.is_empty()).then(|| how_to_open(dir, at_top, &kept)),
    }
}

/// Whether a YAML file outside `plans/` is a plan file, `Err` with why when
/// that can't be told.
fn is_plan(path: &Path) -> Result<bool, String> {
    // A link to nowhere holds nothing.
    if matches!(fs::metadata(path), Err(e) if e.kind() == ErrorKind::NotFound) {
        return Ok(false);
    }
    match storage::parse_household_file(path) {
        Ok(_) => Ok(true),
        Err(why) => match why.problem {
            Problem::Damaged => Ok(read_v1(path).is_some()),
            Problem::NoAccess => Err(format!("{} can't be read ({})", path.display(), why.reason)),
            // Other apps number their schemas too.
            Problem::NewerVersion => {
                let ours = fs::read_to_string(path)
                    .is_ok_and(|yaml| yaml.lines().any(|line| line.starts_with("scenarios:")));
                if ours {
                    Err(format!(
                        "{} was saved by a newer version of the app",
                        path.display()
                    ))
                } else {
                    Ok(false)
                }
            }
        },
    }
}

/// The YAML files in one of `storage::KEPT_BY_ID`: a folder per household.
fn kept_files(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let failed = |e: std::io::Error| format!("reading {}: {e}", dir.display());
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(failed(e)),
    };
    let mut files = Vec::new();
    for entry in entries {
        let entry = entry.map_err(failed)?;
        if entry.file_type().map_err(failed)?.is_dir() {
            files.extend(storage::yaml_files(&entry.path())?);
        }
    }
    Ok(files)
}

/// What to do about a folder with plans outside `plans/`: `at_top` when some
/// are directly in it, and `kept` naming its folders that hold others. Nothing
/// is moved for the user: a backup stays as it was written.
fn how_to_open(dir: &Path, at_top: bool, kept: &[&str]) -> String {
    let has_figures = tax_figures::path(dir).exists();
    let chosen = dir.display();
    let is_plans = dir
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("plans"));
    if let Some(parent) = dir.parent().filter(|_| is_plans) {
        let parent = parent.display();
        let figures = if has_figures {
            format!("Move tax-figures.yaml from it up into {parent} first. ")
        } else {
            String::new()
        };
        return format!(
            "{chosen} is a “plans” folder itself, and the app looks for one inside the \
             folder you choose. Nothing was changed. {figures}Choose the folder above it, \
             {parent}, instead."
        );
    }
    let mut steps = vec![
        "Make a new, empty folder.".to_string(),
        "Copy this folder into it, and rename the copy to “plans”.".to_string(),
    ];
    if has_figures {
        steps.push("Move tax-figures.yaml from “plans” up into the new folder.".to_string());
    }
    if let Some(history) = kept.first().filter(|_| !at_top) {
        steps.push(format!(
            "No plan file here opens, so bring one back: in “plans”, press Command-Shift-Period \
             to see hidden files and open {history}. For each household you want, copy the \
             newest file from its folder into “plans” and name it after that folder, ending \
             in .yaml."
        ));
    }
    steps.push("Choose the new folder.".to_string());
    let steps: String = steps
        .iter()
        .enumerate()
        .map(|(i, step)| format!("\n{}. {step}", i + 1))
        .collect();
    let hidden = match kept {
        [] => String::new(),
        [one] => format!("the hidden {one} folder"),
        many => format!("the hidden {} folders", many.join(" and ")),
    };
    let to_move = match (at_top, hidden.is_empty()) {
        (true, true) => "those files".to_string(),
        (true, false) => format!("those files and {hidden}"),
        (false, _) => hidden,
    };
    format!(
        "The plans in {chosen} aren't in a folder named “plans”, which is where the app \
         looks. A backup from an earlier version of the app is like this. Nothing was \
         changed. To restore it:{steps}\nTo keep plans here instead, move {to_move} out first."
    )
}

/// Whether two paths lead to the same folder, past symlinks, a trailing
/// slash, and letter case where the disk ignores it: `canonicalize` gives
/// the name as it is on disk. A path that can't be resolved matches nothing.
fn is_same_dir(a: &Path, b: &Path) -> bool {
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// Whether opening `base` would find a plan to show. Version-1 files count:
/// `find_at_startup` turns them into households before it looks.
fn opens_a_plan(base: &Path) -> bool {
    match storage::load_first(base) {
        Ok(Some(_)) => true,
        Ok(None) => read_v1_files(base).is_ok_and(|files| !files.is_empty()),
        Err(_) => false,
    }
}

/// What a copy into a folder without plans has done there, so a failure can
/// take it back.
#[derive(Default)]
struct Changes {
    files: Vec<PathBuf>,
    /// Folders that were not there before, parents first.
    dirs: Vec<PathBuf>,
    /// Folders renamed out of the way: where each was, and where it is now.
    set_aside: Vec<(PathBuf, PathBuf)>,
}

impl Changes {
    fn create_dir(&mut self, dir: &Path) -> Result<(), String> {
        let missing: Vec<&Path> = dir.ancestors().take_while(|d| !d.exists()).collect();
        self.dirs
            .extend(missing.into_iter().rev().map(Path::to_path_buf));
        fs::create_dir_all(dir).map_err(|e| format!("creating {}: {e}", dir.display()))
    }

    fn copy(&mut self, from: &Path, to_dir: &Path) -> Result<(), String> {
        let dest = to_dir.join(from.file_name().unwrap_or_default());
        storage::copy_new(from, &dest)?;
        self.files.push(dest);
        Ok(())
    }

    fn undo(self) {
        for file in self.files {
            let _ = fs::remove_file(file);
        }
        // Only succeeds on a folder with nothing in it.
        for dir in self.dirs.into_iter().rev() {
            let _ = fs::remove_dir(dir);
        }
        for (was, now) in self.set_aside {
            let _ = fs::rename(now, was);
        }
    }
}

/// Copies every plan file, what is kept for each household, and the tax
/// figures into a folder without plans. A plain file copy: same format on
/// both ends, no reparse needed. `changes` records what was done, also when
/// this fails. Returns how many plan files there were.
///
/// The plan files go last (#242). They are what makes a folder one that
/// already has plans, so if the app is killed partway, choosing the folder
/// again copies everything again, rather than opening it without its history.
fn copy_storage(from: &Path, to: &Path, changes: &mut Changes) -> Result<usize, String> {
    let to_dir = storage::plans_dir(to);
    let plans = storage::household_file_paths(from)?;
    let households: BTreeSet<OsString> = plans
        .iter()
        .map(|path| match storage::load_household_file(path) {
            Ok(file) => OsString::from(file.id),
            // An unreadable file is taken to be named for its household.
            Err(_) => path.file_stem().unwrap_or_default().to_os_string(),
        })
        .collect();
    for kind in storage::KEPT_BY_ID {
        copy_kept(
            &storage::plans_dir(from).join(kind),
            &to_dir.join(kind),
            &households,
            changes,
        )?;
    }
    if tax_figures::copy(from, to)? {
        changes.files.push(tax_figures::path(to));
    }
    for path in &plans {
        changes.create_dir(&to_dir)?;
        changes.copy(path, &to_dir)?;
    }
    Ok(plans.len())
}

/// Brings along one of `storage::KEPT_BY_ID`: a folder of files per household
/// id.
///
/// The folder being moved to has no plans, so anything it keeps under an id
/// that is arriving belongs to a household it no longer has, which only
/// shares the name. It is renamed out of the way first: merged, it would be
/// listed as the arriving household's, and restoring it would replace that
/// household (#244).
fn copy_kept(
    from: &Path,
    to: &Path,
    households: &BTreeSet<OsString>,
    changes: &mut Changes,
) -> Result<(), String> {
    let mut kept = Vec::new();
    if from.exists() {
        for entry in fs::read_dir(from).map_err(|e| format!("reading {}: {e}", from.display()))? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.path().is_dir() {
                kept.push((entry.file_name(), storage::yaml_files(&entry.path())?));
            }
        }
    }

    let arriving = households.iter().chain(kept.iter().map(|(id, _)| id));
    for id in arriving {
        let dir = to.join(id);
        if storage::yaml_files(&dir)?.is_empty() {
            continue;
        }
        let mut name = id.clone();
        name.push(format!(".before-{}", storage::iso_stamp_now()));
        let aside = to.join(name);
        fs::rename(&dir, &aside).map_err(|e| format!("moving {}: {e}", dir.display()))?;
        changes.set_aside.push((dir, aside));
    }

    for (id, files) in &kept {
        let dir = to.join(id);
        changes.create_dir(&dir)?;
        for file in files {
            changes.copy(file, &dir)?;
        }
    }
    Ok(())
}

/// What a non-sample household is called after the migration, and what the
/// example household is called. Both are renamable on the refresh screen
/// (#111) — these are the names the user has never been asked for.
const MIGRATED_HOUSEHOLD_NAME: &str = "My household";
const MIGRATED_SAMPLE_NAME: &str = "Example household";

/// A version-1 plan file, read and kept beside the path it came from.
struct V1 {
    path: PathBuf,
    plan: Plan,
    modified: SystemTime,
}

/// The grouping key: what makes two version-1 plans scenarios of the *same*
/// household rather than two households.
///
/// Whether the plan is the bundled example, and then who the people are —
/// their ids and birth months. That keeps a loaded example household apart
/// from the user's own, and separates real plans that describe genuinely
/// different people (someone modelling their own retirement and their
/// parents'). It deliberately ignores balances and names: those are exactly
/// the facts that drifted between copies, which is the problem being fixed.
type GroupKey = (bool, BTreeSet<(String, String)>);

fn group_key(plan: &Plan) -> GroupKey {
    (
        plan.sample,
        plan.people
            .iter()
            .map(|p| {
                (
                    p.id.clone(),
                    format!("{:04}-{:02}", p.birth.year, p.birth.month),
                )
            })
            .collect(),
    )
}

/// Turns every version-1 file under `plans/` into version-2 households.
///
/// One pass, all or nothing per run: half a migration would leave the app
/// with nothing loadable. `active` is the scenario id `settings.json`
/// records, which decides whose facts a group keeps — the plan the user was
/// last looking at is the one whose balances they most recently touched.
///
/// Returns the number of households written; 0 when there is nothing to do,
/// which is every launch after the first.
pub fn migrate_v1_plans(base: &Path, active: Option<&str>) -> Result<usize, String> {
    let v1 = read_v1_files(base)?;
    if v1.is_empty() {
        return Ok(0);
    }

    // Groups in a stable order (file order within the group), so a rerun on
    // the same directory would name the households the same way.
    let mut groups: BTreeMap<String, Vec<V1>> = BTreeMap::new();
    for file in v1 {
        let (sample, people) = group_key(&file.plan);
        let key = format!(
            "{}|{}",
            u8::from(sample),
            people
                .iter()
                .map(|(id, birth)| format!("{id}@{birth}"))
                .collect::<Vec<_>>()
                .join(",")
        );
        groups.entry(key).or_default().push(file);
    }

    let mut taken: BTreeSet<String> = storage::taken_ids(base);
    // Scenario ids are the old plan ids, so reserve them before minting
    // household ids: a household must not take a name a scenario answers to.
    for members in groups.values() {
        taken.extend(members.iter().map(|m| m.plan.id.clone()));
    }

    let mut used_names: BTreeSet<String> = BTreeSet::new();
    let mut report = String::new();
    let mut written = 0;

    for members in groups.values() {
        let chosen = choose_facts_source(members, active);
        let name = household_name(chosen.plan.sample, &mut used_names);
        let id = storage::fresh_id(&taken, &name);
        taken.insert(id.clone());

        let skeleton = empty_household(id, name, chosen.plan.sim_config.start);
        let (household, chosen_scenario) = decompose(&chosen.plan, &skeleton);

        let mut scenarios = Vec::new();
        for member in members {
            if member.plan.id == chosen.plan.id {
                scenarios.push(chosen_scenario.clone());
                continue;
            }
            report += &disagreements(&household, member, chosen);
            let (_, mut scenario) = decompose(&member.plan, &household);
            // The member may have named accounts the household does not
            // have (or lacked ones it does): line its policy up with the
            // facts that were kept, exactly as a save does.
            storage::fill_in(&mut scenario, &chosen_scenario);
            let before = AccountsBefore::from(&member.plan);
            let settled = settle_stored(&mut scenario, &household, &before)?;
            if !settled.changed.is_empty() {
                report += &format!(
                    "  Scenario \"{}\" ({}) — settings changed to fit those accounts\n",
                    member.plan.name, member.plan.id
                );
                for what in &settled.changed {
                    report += &format!("    {what}\n");
                }
            }
            scenarios.push(scenario);
        }

        let path = storage::household_path(base, &household.id);
        storage::save_household_file(&path, &HouseholdFile::new(household, scenarios))?;
        written += 1;
    }

    for members in groups.values() {
        for member in members {
            set_aside(base, &member.path)?;
        }
    }

    if !report.is_empty() {
        write_report(base, &report)?;
    }
    Ok(written)
}

fn read_v1_files(base: &Path) -> Result<Vec<V1>, String> {
    let mut files = Vec::new();
    for path in storage::household_file_paths(base)? {
        let Some(mut plan) = read_v1(&path) else {
            continue;
        };
        // Plans written before #6 have no id; they were keyed by filename.
        if plan.id.trim().is_empty() {
            plan.id = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(storage::slugify)
                .unwrap_or_else(|| storage::slugify(&plan.name));
        }
        let modified = fs::metadata(&path)
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        files.push(V1 {
            path,
            plan,
            modified,
        });
    }
    Ok(files)
}

/// The plan in `path`, when it is a version-1 file.
fn read_v1(path: &Path) -> Option<Plan> {
    let yaml = fs::read_to_string(path).ok()?;
    // Read the version before the document: a version-2 household file is
    // not a `Plan` and must not be reported as an unreadable one.
    let value = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&yaml).ok()?;
    if value.get("schema_version").and_then(|v| v.as_u64()) != Some(1) {
        return None;
    }
    serde_yaml_ng::from_str(&yaml).ok()
}

/// Whose balances the household keeps: the scenario the user had open if it
/// is in this group, else the file written most recently.
fn choose_facts_source<'a>(members: &'a [V1], active: Option<&str>) -> &'a V1 {
    active
        .and_then(|id| members.iter().find(|m| m.plan.id == id))
        .or_else(|| members.iter().max_by_key(|m| m.modified))
        .unwrap_or(&members[0])
}

fn household_name(sample: bool, used: &mut BTreeSet<String>) -> String {
    let base = if sample {
        MIGRATED_SAMPLE_NAME
    } else {
        MIGRATED_HOUSEHOLD_NAME
    };
    let name = (1..)
        .map(|n| {
            if n == 1 {
                base.to_string()
            } else {
                format!("{base} {n}")
            }
        })
        .find(|candidate| !used.contains(candidate))
        .expect("an unused household name");
    used.insert(name.clone());
    name
}

/// Every fact a household states, as text, keyed so two households can be
/// compared field by field. Text rather than the values themselves because
/// the only consumer is a report the user reads.
fn fact_lines(household: &Household) -> BTreeMap<String, String> {
    let mut facts = BTreeMap::new();
    let month = |m: engine::model::YearMonth| format!("{:04}-{:02}", m.year, m.month);
    let money = |v: f64| format!("{v:.2}");

    facts.insert("balances as of".to_string(), month(household.as_of));
    for p in &household.people {
        facts.insert(format!("person {} · name", p.id), p.name.clone());
        facts.insert(format!("person {} · birth", p.id), month(p.birth));
    }
    for a in &household.accounts {
        let key = |field: &str| format!("account {} · {field}", a.id);
        facts.insert(key("name"), a.name.clone());
        facts.insert(key("owner"), a.owner.clone());
        facts.insert(key("type"), format!("{:?}", a.kind));
        facts.insert(key("contribution bucket"), format!("{:?}", a.plan_type));
        facts.insert(key("allocation"), format!("{:?}", a.allocation));
        if let Some(current) = a.current() {
            facts.insert(key("balance"), money(current.balance));
            if let Some(basis) = current.cost_basis {
                facts.insert(key("cost basis"), money(basis));
            }
        }
    }
    for b in &household.social_security {
        let key = |field: &str| format!("Social Security {} · {field}", b.id);
        facts.insert(key("owner"), b.owner.clone());
        facts.insert(key("benefit at FRA"), money(b.benefit_at_fra));
        facts.insert(
            key("full retirement age"),
            match b.full_retirement_age {
                Some(fra) => format!("{}y{}m", fra.years, fra.months),
                None => "SSA's age for the birth year".to_string(),
            },
        );
    }
    facts
}

/// The part of `member`'s facts that this migration drops, rendered for the
/// report. Empty when the two agree, which is the normal case: the user's
/// scenarios were all duplicated from one plan.
fn disagreements(kept: &Household, member: &V1, chosen: &V1) -> String {
    let skeleton = empty_household(
        kept.id.clone(),
        kept.name.clone(),
        member.plan.sim_config.start,
    );
    let (theirs, _) = decompose(&member.plan, &skeleton);

    let kept_facts = fact_lines(kept);
    let their_facts = fact_lines(&theirs);

    let mut lines = String::new();
    for (field, dropped) in &their_facts {
        let keeping = kept_facts.get(field);
        if keeping == Some(dropped) {
            continue;
        }
        let keeping = keeping.map_or("(not in the household)", |v| v.as_str());
        lines += &format!("    {field}: dropped {dropped}, kept {keeping}\n");
    }
    if lines.is_empty() {
        return String::new();
    }
    format!(
        "  Scenario \"{}\" ({}) — facts kept from \"{}\"\n{lines}",
        member.plan.name, member.plan.id, chosen.plan.name
    )
}

fn write_report(base: &Path, body: &str) -> Result<(), String> {
    let stamp = storage::iso_stamp_now();
    let path = storage::plans_dir(base).join(format!("migration-{stamp}.txt"));
    let text = format!(
        "Retirement Planner — household migration, {stamp}\n\
         \n\
         Your scenarios now share one set of balances: a balance is a fact\n\
         about the household, not something that varies between scenarios.\n\
         Where scenarios disagreed about a fact, one value was kept and the\n\
         others were dropped. They are listed below.\n\
         \n\
         Nothing was deleted. Your previous files are in plans/.v1/, exactly\n\
         as they were.\n\
         \n{body}"
    );
    fs::write(&path, text).map_err(|e| format!("writing {}: {e}", path.display()))
}

/// Moves a version-1 file into `plans/.v1/`, out of the way of the loader
/// but never deleted.
fn set_aside(base: &Path, path: &Path) -> Result<(), String> {
    let dir = storage::v1_dir(base);
    fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    let dest = dir.join(path.file_name().unwrap_or_default());
    fs::rename(path, &dest).map_err(|e| format!("setting aside {}: {e}", path.display()))
}

/// What `load_plan` does at launch: run the two one-shot migrations, tidy the
/// plans directory, and open the plan the user was last on.
///
/// The order is the contract. Legacy JSON comes first, and only when the
/// plans directory does not exist yet and the app was not `used_before` — it
/// is for a first launch after #13, and must never re-import into a directory
/// the user already has, nor stand in for plans that have gone (#242).
/// `legacy_plans` is a closure so that a path which cannot be resolved is an
/// error only when it is needed. The version-1 migration follows, because
/// the legacy one writes version-1 files for it to pick up; it takes
/// `active` as it was **before** the migration, since that decides whose
/// balances a joined household keeps. Cleanup comes last of the three.
///
/// Then the active scenario, if there is one and it still loads; otherwise
/// the first stored one — an active id whose plan was deleted or moved must
/// not keep the app from opening. It comes with its household's id. `None` is
/// a fresh install, unless `storage::unreadable_files` names files that
/// couldn't be opened.
///
/// `active` is a key as `settings::active_plan_id` gives it. The version-1
/// migration goes by the scenario's id alone: those files have no households.
pub fn find_at_startup(
    base: &Path,
    legacy_plans: impl FnOnce() -> Result<PathBuf, String>,
    active: Option<&str>,
    used_before: bool,
) -> Result<Option<(HouseholdId, Plan)>, String> {
    if !used_before && !storage::plans_dir(base).exists() {
        let legacy_plans = legacy_plans()?;
        if legacy_plans.exists() {
            migrate_json_dir_to_yaml(&legacy_plans, base)?;
        }
    }
    let active = active.map(ScenarioRef::from);
    migrate_v1_plans(base, active.as_ref().map(|at| at.id.as_str()))?;
    storage::cleanup(base)?;
    if let Some(found) = active.and_then(|at| storage::last_open(base, &at)) {
        return Ok(Some(found));
    }
    storage::first_stored(base)
}

/// `find_at_startup` without the household.
#[cfg(test)]
pub fn open_at_startup(
    base: &Path,
    legacy_plans: impl FnOnce() -> Result<PathBuf, String>,
    active: Option<&str>,
    used_before: bool,
) -> Result<Option<Plan>, String> {
    let found = find_at_startup(base, legacy_plans, active, used_before)?;
    Ok(found.map(|(_, plan)| plan))
}

#[cfg(test)]
mod tests {
    use engine::model::{TaxFigures, YearMonth};

    use super::*;

    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "retirement-migrate-test-{tag}-{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// `plan` as the version-1 JSON a pre-#13 install left behind.
    fn v1_json(plan: &Plan) -> String {
        let mut value = serde_json::to_value(plan).unwrap();
        value["schema_version"] = serde_json::Value::from(1u32);
        serde_json::to_string_pretty(&value).unwrap()
    }

    /// Writes `plan` as the version-1 document the app used to write: one
    /// self-contained plan per file, keyed by its id.
    fn write_v1(base: &Path, plan: &Plan) {
        let dir = storage::plans_dir(base);
        fs::create_dir_all(&dir).unwrap();
        let mut value = serde_yaml_ng::to_value(plan).unwrap();
        value["schema_version"] = serde_yaml_ng::Value::from(1u32);
        fs::write(
            dir.join(format!("{}.yaml", plan.id)),
            serde_yaml_ng::to_string(&value).unwrap(),
        )
        .unwrap();
    }

    fn v1_scenario(id: &str, name: &str) -> Plan {
        let mut plan = engine::presets::seed_plan();
        plan.id = id.to_string();
        plan.name = name.to_string();
        plan.sample = false;
        plan
    }

    #[test]
    fn migrate_json_dir_to_yaml_converts_and_preserves_originals() {
        let legacy_base = TempDir::new("legacy");
        let legacy_plans = legacy_base.0.join("plans");
        fs::create_dir_all(&legacy_plans).unwrap();

        let plan = engine::presets::seed_plan();
        let legacy_path = legacy_plans.join("base-plan.json");
        fs::write(&legacy_path, v1_json(&plan)).unwrap();

        let to_base = TempDir::new("new");
        let migrated = migrate_json_dir_to_yaml(&legacy_plans, &to_base.0).unwrap();
        assert_eq!(migrated, 1);

        // Lands at to_base/plans/<slug>.yaml, not doubly-nested, and the
        // household migration takes it from there.
        assert!(storage::plans_dir(&to_base.0)
            .join("base-plan.yaml")
            .exists());
        assert_eq!(migrate_v1_plans(&to_base.0, None).unwrap(), 1);
        let reloaded = storage::load_plan(&to_base.0, "base-plan").unwrap();
        assert_eq!(reloaded.name, plan.name);

        // Original untouched.
        assert!(legacy_path.exists());
    }

    #[test]
    fn migrate_json_dir_to_yaml_backfills_missing_id() {
        // Pre-#13 JSON plans predate the #6 `id` field entirely — simulate
        // one by stripping "id" from the serialized seed plan.
        let legacy_base = TempDir::new("legacy-no-id");
        let legacy_plans = legacy_base.0.join("plans");
        fs::create_dir_all(&legacy_plans).unwrap();

        let plan = engine::presets::seed_plan();
        let mut value: serde_json::Value = serde_json::from_str(&v1_json(&plan)).unwrap();
        value.as_object_mut().unwrap().remove("id");
        fs::write(
            legacy_plans.join("base-plan.json"),
            serde_json::to_string_pretty(&value).unwrap(),
        )
        .unwrap();

        let to_base = TempDir::new("new-no-id");
        assert_eq!(
            migrate_json_dir_to_yaml(&legacy_plans, &to_base.0).unwrap(),
            1
        );
        assert_eq!(migrate_v1_plans(&to_base.0, None).unwrap(), 1);

        let summaries = storage::list_plans(&to_base.0).unwrap();
        assert_eq!(summaries.len(), 1);
        assert!(!summaries[0].id.is_empty());
    }

    #[test]
    fn migrate_json_dir_to_yaml_missing_source_is_noop() {
        let to_base = TempDir::new("noop-target");
        let missing = TempDir::new("noop-source-parent").0.join("nonexistent");
        assert_eq!(migrate_json_dir_to_yaml(&missing, &to_base.0).unwrap(), 0);
        assert!(!to_base.0.join("plans").exists());
    }

    /// A storage folder in use, the settings that name it, and a parent to
    /// put other folders in.
    struct Move {
        root: TempDir,
        config: PathBuf,
        old: PathBuf,
    }

    impl Move {
        /// The folder in use holds the example household and tax figures.
        fn new(tag: &str) -> Self {
            let root = TempDir::new(tag);
            let (config, old) = (root.0.join("config"), root.0.join("Old Plans"));
            storage::create_plan(&old, engine::presets::seed_plan()).unwrap();
            fs::write(tax_figures::path(&old), "ours").unwrap();
            settings::set_plans_dir(&config, &old).unwrap();
            Move { root, config, old }
        }

        fn to(&self, new: &Path) -> Result<StorageChange, String> {
            change_storage_dir(&self.config, &self.old, new)
        }

        /// The folder settings.json names.
        fn in_use(&self) -> PathBuf {
            settings::effective_plans_dir(&self.config, Path::new("/unset")).unwrap()
        }
    }

    /// Every file under `dir` with its contents, so a test can say that
    /// nothing at all in a folder changed.
    fn contents(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut found = BTreeMap::new();
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                found.extend(contents(&path));
            } else {
                found.insert(path.clone(), fs::read(&path).unwrap());
            }
        }
        found
    }

    /// The strings `StorageChange` in `src/lib/api.ts` is written against.
    #[test]
    fn a_storage_change_is_sent_as_the_frontend_spells_it() {
        use StorageChange::*;
        assert_eq!(
            serde_json::to_string(&[
                Unchanged,
                OpenedExisting,
                OpenedWithoutTaxFigures,
                Copied,
                NothingToCopy
            ])
            .unwrap(),
            r#"["unchanged","opened_existing","opened_without_tax_figures","copied","nothing_to_copy"]"#
        );
    }

    #[test]
    fn choosing_the_folder_in_use_changes_nothing() {
        let m = Move::new("move-same");
        let before = contents(&m.root.0);
        assert_eq!(m.to(&m.old).unwrap(), StorageChange::Unchanged);
        assert_eq!(contents(&m.root.0), before);
    }

    #[test]
    fn choosing_the_folder_in_use_by_another_path_changes_nothing() {
        let m = Move::new("move-same-other-path");
        let before = contents(&m.old);
        let mut others = vec![
            PathBuf::from(format!("{}/", m.old.display())),
            m.root.0.join("config").join("..").join("Old Plans"),
        ];
        #[cfg(unix)]
        {
            let link = m.root.0.join("link");
            std::os::unix::fs::symlink(&m.old, &link).unwrap();
            others.push(link);
        }
        // Only the same folder where the disk ignores case, as macOS does
        // by default.
        let other_case = m.root.0.join("OLD plans");
        if other_case.exists() {
            others.push(other_case);
        }

        for path in others {
            let change = m.to(&path).unwrap();
            assert_eq!(change, StorageChange::Unchanged, "{}", path.display());
            assert_eq!(contents(&m.old), before, "{}", path.display());
            assert_eq!(m.in_use(), m.old);
        }
    }

    /// A new Mac: "My plan" made to get in, then the app pointed at the old
    /// folder, which has a plan of the same name.
    #[test]
    fn a_folder_with_plans_is_opened_as_it_is() {
        let m = Move::new("move-existing");
        let new = m.root.0.join("New");
        let mut theirs = engine::presets::seed_plan();
        theirs.name = "Theirs".to_string();
        storage::create_plan(&new, theirs).unwrap();
        fs::write(tax_figures::path(&new), "theirs").unwrap();
        // The same file name at both ends.
        fs::rename(
            storage::plans_dir(&new).join("theirs.yaml"),
            storage::plans_dir(&new).join("base-plan.yaml"),
        )
        .unwrap();
        // One that is only in the folder being left.
        let mut only_here = engine::presets::seed_plan();
        only_here.name = "Only here".to_string();
        storage::create_plan(&m.old, only_here).unwrap();
        let (old_before, new_before) = (contents(&m.old), contents(&new));

        assert_eq!(m.to(&new).unwrap(), StorageChange::OpenedWithoutTaxFigures);

        assert_eq!(contents(&new), new_before, "nothing overwritten or added");
        assert_eq!(contents(&m.old), old_before);
        assert_eq!(m.in_use(), new);
    }

    #[test]
    fn a_folder_of_version_1_plans_is_opened_too() {
        let m = Move::new("move-existing-v1");
        let new = m.root.0.join("New");
        write_v1(&new, &v1_scenario("base-plan", "From an old version"));
        let before = contents(&new);

        assert_eq!(m.to(&new).unwrap(), StorageChange::OpenedWithoutTaxFigures);
        assert_eq!(contents(&new), before);
        assert_eq!(m.in_use(), new);
    }

    /// The folder in use still works, so the app stays with it.
    #[test]
    fn a_folder_whose_plans_cannot_be_read_is_refused() {
        let m = Move::new("move-unreadable");
        let new = m.root.0.join("New");
        fs::create_dir_all(storage::plans_dir(&new)).unwrap();
        // What the bug this guards against used to leave behind.
        fs::write(storage::plans_dir(&new).join("base-plan.yaml"), "").unwrap();
        let before = contents(&m.root.0);

        let error = m.to(&new).unwrap_err();
        assert!(error.contains("can't be read"), "{error}");
        assert_eq!(contents(&m.root.0), before);
        assert_eq!(m.in_use(), m.old);
    }

    #[test]
    fn a_folder_whose_only_file_was_renamed_is_opened() {
        let m = Move::new("move-existing-renamed");
        let new = m.root.0.join("New");
        storage::create_plan(&new, engine::presets::seed_plan()).unwrap();
        let dir = storage::plans_dir(&new);
        fs::rename(dir.join("base-plan.yaml"), dir.join("Our plan.yaml")).unwrap();
        let before = contents(&new);

        assert_eq!(m.to(&new).unwrap(), StorageChange::OpenedWithoutTaxFigures);
        assert_eq!(contents(&new), before);
    }

    /// Stray copies go along, and the same file is in use at the other end:
    /// which of two renamed files that is goes by when they were written, so
    /// a copy made now would hand it to whichever was copied last.
    #[test]
    fn a_copy_leaves_the_same_files_in_use() {
        let m = Move::new("move-strays");
        let dir = storage::plans_dir(&m.old);
        fs::copy(dir.join("base-plan.yaml"), dir.join("base-plan copy.yaml")).unwrap();
        storage::create_sample_plan(&m.old, YearMonth::new(2026, 1)).unwrap();
        let newer = dir.join("A.yaml");
        let older = dir.join("B.yaml");
        fs::rename(dir.join("example-household.yaml"), &newer).unwrap();
        fs::copy(&newer, &older).unwrap();
        for (path, seconds) in [(&newer, 2_000_000), (&older, 1_000_000)] {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(seconds))
                .unwrap();
        }
        let ignored = storage::ignored_files(&m.old).unwrap();
        assert_eq!(
            ignored.iter().map(|i| i.file.as_str()).collect::<Vec<_>>(),
            ["B.yaml", "base-plan copy.yaml"]
        );

        let new = m.root.0.join("New");
        assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);

        assert_eq!(storage::ignored_files(&new).unwrap(), ignored);
    }

    #[test]
    fn an_empty_or_missing_folder_receives_a_copy() {
        let m = Move::new("move-empty");
        let before = contents(&m.old);
        let empty = m.root.0.join("Empty");
        fs::create_dir_all(&empty).unwrap();

        for new in [empty, m.root.0.join("not").join("there yet")] {
            settings::set_plans_dir(&m.config, &m.old).unwrap();
            assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);
            assert_eq!(m.in_use(), new);
            assert_eq!(contents(&m.old), before, "the old folder keeps its files");
            for (path, bytes) in &before {
                let copy = new.join(path.strip_prefix(&m.old).unwrap());
                assert_eq!(&fs::read(copy).unwrap(), bytes);
            }
        }
    }

    #[test]
    fn a_copy_keeps_the_tax_figures_already_there() {
        let m = Move::new("move-tax-figures");
        let new = m.root.0.join("New");
        fs::create_dir_all(&new).unwrap();
        fs::write(tax_figures::path(&new), "theirs").unwrap();

        assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);
        assert_eq!(fs::read(tax_figures::path(&new)).unwrap(), b"theirs");
    }

    #[test]
    fn a_copy_that_fails_partway_stays_with_the_old_folder() {
        let m = Move::new("move-partway");
        // Named like a plan but a folder, so reading it fails after
        // base-plan.yaml has been copied.
        let stuck = storage::plans_dir(&m.old).join("stuck.yaml");
        fs::create_dir_all(&stuck).unwrap();
        let before = contents(&m.old);
        let new = m.root.0.join("New");

        m.to(&new).unwrap_err();
        assert_eq!(m.in_use(), m.old);
        assert_eq!(contents(&m.old), before);
        assert!(contents(&new).is_empty(), "no partial set left behind");

        // So trying again copies everything rather than opening that set.
        fs::remove_dir(&stuck).unwrap();
        assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);
        assert_eq!(contents(&new).len(), contents(&m.old).len());
    }

    /// Writes a snapshot and a pre-refresh copy of the household holding
    /// `base-plan` in `base`, as `name`.
    fn keep(base: &Path, name: &str) {
        let household = storage::household_path(base, "base-plan");
        for kind in [".history", ".refreshes"] {
            let dir = storage::plans_dir(base).join(kind).join("base-plan");
            fs::create_dir_all(&dir).unwrap();
            fs::copy(&household, dir.join(format!("{name}.yaml"))).unwrap();
        }
    }

    #[test]
    fn a_copy_brings_the_snapshots_and_refresh_copies() {
        let m = Move::new("move-history");
        storage::snapshot_plan(&m.old, "base-plan").unwrap();
        keep(&m.old, "2026-01");
        let listed = storage::list_snapshots(&m.old, "base-plan").unwrap();
        let before = contents(&m.old);
        let new = m.root.0.join("New");

        assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);

        assert_eq!(storage::list_snapshots(&new, "base-plan").unwrap(), listed);
        for timestamp in &listed {
            storage::restore_snapshot(&new, "base-plan", timestamp).unwrap();
        }
        assert_eq!(contents(&m.old), before);
        for (path, bytes) in before
            .iter()
            .filter(|(p, _)| p.components().any(|c| c.as_os_str() == ".refreshes"))
        {
            let copy = new.join(path.strip_prefix(&m.old).unwrap());
            assert_eq!(&fs::read(copy).unwrap(), bytes);
        }
    }

    /// A folder that was emptied of plans can still keep the history of a
    /// household that had the same id. It is not this household's.
    #[test]
    fn a_copy_never_takes_on_the_history_already_there() {
        for we_have_history in [true, false] {
            let m = Move::new("move-history-clash");
            if we_have_history {
                keep(&m.old, "ours");
            }
            let new = m.root.0.join("New");
            storage::create_plan(&new, engine::presets::seed_plan()).unwrap();
            keep(&new, "theirs");
            fs::remove_file(storage::household_path(&new, "base-plan")).unwrap();
            let theirs = contents(&new);

            assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);

            let expected: &[&str] = if we_have_history { &["ours"] } else { &[] };
            assert_eq!(
                storage::list_snapshots(&new, "base-plan").unwrap(),
                expected
            );
            // Kept, under another name.
            let after = contents(&new);
            for bytes in theirs.values() {
                assert!(after.values().any(|b| b == bytes));
            }
        }
    }

    #[test]
    fn a_copy_that_fails_in_the_history_leaves_the_folder_as_it_was() {
        let m = Move::new("move-history-partway");
        keep(&m.old, "ours");
        // Reading a folder fails, after what sorts before it is copied.
        fs::create_dir_all(
            storage::plans_dir(&m.old)
                .join(".refreshes")
                .join("base-plan")
                .join("stuck.yaml"),
        )
        .unwrap();

        // A folder with nothing in it, and one keeping a deleted household's
        // history under the same id.
        let empty = m.root.0.join("Empty");
        fs::create_dir_all(&empty).unwrap();
        let used = m.root.0.join("Used");
        storage::create_plan(&used, engine::presets::seed_plan()).unwrap();
        keep(&used, "theirs");
        fs::remove_file(storage::household_path(&used, "base-plan")).unwrap();

        for new in [empty, used] {
            let before = tree(&new);
            m.to(&new).unwrap_err();
            assert_eq!(tree(&new), before);
            assert_eq!(m.in_use(), m.old);
        }
    }

    // ---- backups (#300) ----

    /// An app that has opened nothing: its default folder is not there yet.
    fn empty_app(tag: &str) -> Move {
        let root = TempDir::new(tag);
        let (config, old) = (root.0.join("config"), root.0.join("Default"));
        Move { root, config, old }
    }

    /// The backup "Export all plans…" writes of the folder in `from`, after
    /// an edit, so that it has a snapshot to bring.
    fn backup_of(from: &Move) -> PathBuf {
        storage::snapshot_plan(&from.old, "base-plan").unwrap();
        tax_figures::save(&from.old, &TaxFigures::tax_year_2026()).unwrap();
        let drive = from.root.0.join("Drive");
        fs::create_dir_all(&drive).unwrap();
        storage::export_plans(&from.old, &drive).unwrap()
    }

    /// Choosing `backup` opens what was exported from `from`, and changes
    /// nothing in either.
    fn assert_restores(app: &Move, from: &Move, backup: &Path) {
        let (exported, backed_up) = (contents(&from.old), contents(backup));

        assert_eq!(app.to(backup).unwrap(), StorageChange::OpenedExisting);

        assert_eq!(app.in_use(), backup);
        assert_eq!(contents(backup), backed_up);
        assert_eq!(contents(&from.old), exported);
        let opens = |base: &Path| {
            serde_json::to_value(storage::load_first(base).unwrap().unwrap()).unwrap()
        };
        assert_eq!(opens(backup), opens(&from.old));
        assert_eq!(
            storage::list_snapshots(backup, "base-plan").unwrap(),
            storage::list_snapshots(&from.old, "base-plan").unwrap()
        );
        assert_eq!(
            fs::read(tax_figures::path(backup)).unwrap(),
            fs::read(tax_figures::path(&from.old)).unwrap()
        );
    }

    #[test]
    fn an_empty_app_opens_a_backup() {
        let from = Move::new("backup-empty-from");
        let backup = backup_of(&from);
        let app = empty_app("backup-empty");

        assert_restores(&app, &from, &backup);
        assert!(!app.old.exists());
    }

    #[test]
    fn an_app_with_other_plans_opens_a_backup_and_adds_nothing_to_it() {
        let from = Move::new("backup-other-from");
        let backup = backup_of(&from);
        let app = Move::new("backup-other");
        storage::create_sample_plan(&app.old, YearMonth::new(2026, 1)).unwrap();
        fs::write(tax_figures::path(&app.old), "theirs").unwrap();
        let before = contents(&app.old);

        assert_restores(&app, &from, &backup);
        assert_eq!(contents(&app.old), before);
    }

    /// The backup earlier versions wrote of the folder in `from`: what `plans/`
    /// holds, with the tax figures among it.
    fn earlier_backup_of(from: &Move) -> PathBuf {
        let backup = backup_of(from);
        let flat = from.root.0.join("Renamed by hand");
        fs::rename(storage::plans_dir(&backup), &flat).unwrap();
        fs::rename(tax_figures::path(&backup), tax_figures::path(&flat)).unwrap();
        flat
    }

    /// Choosing `folder` is refused, and nothing anywhere is written.
    fn assert_refused(app: &Move, folder: &Path) -> String {
        let (before, chosen) = (tree(&app.root.0), contents(folder));
        let kept = app.old.exists().then(|| contents(&app.old));
        let in_use = app.in_use();

        let error = app.to(folder).unwrap_err();

        assert_eq!(contents(folder), chosen, "{error}");
        assert_eq!(app.old.exists().then(|| contents(&app.old)), kept);
        assert_eq!(tree(&app.root.0), before);
        assert_eq!(app.in_use(), in_use);
        error
    }

    #[test]
    fn an_earlier_backup_is_refused_with_how_to_restore_it() {
        let from = Move::new("backup-earlier-from");
        let backup = earlier_backup_of(&from);

        for app in [
            empty_app("backup-earlier-empty"),
            Move::new("backup-earlier"),
        ] {
            let error = assert_refused(&app, &backup);
            assert!(error.contains("earlier version"), "{error}");
            assert!(error.contains("rename the copy to “plans”"), "{error}");
            assert!(error.contains("Move tax-figures.yaml"), "{error}");
        }
    }

    #[test]
    fn an_earlier_backup_restored_as_told_opens_with_everything() {
        let from = Move::new("backup-steps-from");
        let backup = earlier_backup_of(&from);
        let app = Move::new("backup-steps");

        // A new folder, the backup copied into it as `plans`, and the tax
        // figures moved up.
        let new = app.root.0.join("Restored");
        for (path, bytes) in contents(&backup) {
            let copy = storage::plans_dir(&new).join(path.strip_prefix(&backup).unwrap());
            fs::create_dir_all(copy.parent().unwrap()).unwrap();
            fs::write(copy, bytes).unwrap();
        }
        fs::rename(
            storage::plans_dir(&new).join(tax_figures::FILE_NAME),
            tax_figures::path(&new),
        )
        .unwrap();

        assert_restores(&app, &from, &new);
    }

    /// An earlier version pointed at its own backup stayed pointed at it, so
    /// choosing it again has to say the same.
    #[test]
    fn an_earlier_backup_already_in_use_is_explained_too() {
        let from = Move::new("backup-in-use-from");
        let backup = earlier_backup_of(&from);
        let app = empty_app("backup-in-use");
        settings::set_plans_dir(&app.config, &backup).unwrap();
        let app = Move {
            old: backup.clone(),
            ..app
        };

        let error = assert_refused(&app, &backup);
        assert!(error.contains("earlier version"), "{error}");
    }

    /// Recognised by what is in it, so with the plan files gone or damaged the
    /// snapshots still say what it is; and backups from before households.
    #[test]
    fn an_earlier_backup_is_known_by_any_plan_it_keeps() {
        let from = Move::new("backup-kinds-from");
        let app = Move::new("backup-kinds");

        let only_history = earlier_backup_of(&from);
        fs::write(only_history.join("base-plan.yaml"), "").unwrap();
        fs::remove_file(tax_figures::path(&only_history)).unwrap();
        let error = assert_refused(&app, &only_history);
        assert!(!error.contains("tax-figures"), "{error}");

        let version_1 = app.root.0.join("Version 1");
        write_v1(&version_1, &v1_scenario("base-plan", "From an old version"));
        let error = assert_refused(&app, &storage::plans_dir(&version_1));
        assert!(error.contains("Choose the folder above it"), "{error}");
    }

    #[test]
    fn the_plans_folder_itself_is_refused_for_the_one_above() {
        let app = Move::new("backup-inner");
        let error = assert_refused(&app, &storage::plans_dir(&app.old));
        assert!(
            error.contains(&format!(
                "Choose the folder above it, {}",
                app.old.display()
            )),
            "{error}"
        );
    }

    /// Choosing `folder` while `path` can't be read is refused, and nothing
    /// is written.
    #[cfg(unix)]
    fn assert_refused_unread(app: &Move, folder: &Path, path: &Path) -> String {
        use std::os::unix::fs::PermissionsExt;
        let before = (contents(&app.root.0), contents(folder), tree(folder));
        let was = fs::metadata(path).unwrap().permissions();
        fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();

        let result = app.to(folder);

        fs::set_permissions(path, was).unwrap();
        let error = result.unwrap_err();
        assert_eq!(
            (contents(&app.root.0), contents(folder), tree(folder)),
            before,
            "{error}"
        );
        assert_eq!(app.in_use(), app.old);
        error
    }

    /// A drive on its way out must not make a backup look like an empty
    /// folder.
    #[cfg(unix)]
    #[test]
    fn a_folder_that_may_be_a_backup_but_cannot_be_read_is_refused() {
        let from = Move::new("backup-unread-from");
        let app = Move::new("backup-unread");
        let backup = earlier_backup_of(&from);
        let history = backup.join(".history");
        let file = backup.join("base-plan.yaml");

        // With the snapshots beside it, and as the only thing to go by.
        let error = assert_refused_unread(&app, &backup, &file);
        assert!(error.contains("base-plan.yaml can't be read"), "{error}");
        let kept = from.root.0.join("kept aside");
        fs::rename(&history, &kept).unwrap();
        let error = assert_refused_unread(&app, &backup, &file);
        assert!(error.contains("base-plan.yaml can't be read"), "{error}");

        // Only snapshots left, and they or their folder can't be read.
        fs::rename(&kept, &history).unwrap();
        fs::remove_file(&file).unwrap();
        let household = history.join("base-plan");
        let snapshot = storage::yaml_files(&household).unwrap().remove(0);
        for path in [&snapshot, &household, &history] {
            assert_refused_unread(&app, &backup, path);
        }
    }

    #[test]
    fn a_folder_of_plans_from_a_newer_version_is_refused() {
        let from = Move::new("backup-newer-from");
        let app = Move::new("backup-newer");
        let backup = earlier_backup_of(&from);
        fs::remove_dir_all(backup.join(".history")).unwrap();
        let file = backup.join("base-plan.yaml");
        let yaml = fs::read_to_string(&file).unwrap();
        fs::write(
            &file,
            yaml.replacen("schema_version: 2", "schema_version: 3", 1),
        )
        .unwrap();

        let error = assert_refused(&app, &backup);

        assert!(error.contains("newer version"), "{error}");
    }

    #[test]
    fn the_refusal_says_how_to_keep_plans_there_instead() {
        let from = Move::new("backup-keep-from");
        let app = Move::new("backup-keep");
        let backup = earlier_backup_of(&from);
        let error = assert_refused(&app, &backup);
        assert!(error.contains("To keep plans here instead"), "{error}");
        assert!(error.contains(".history"), "{error}");

        fs::remove_file(backup.join("base-plan.yaml")).unwrap();
        fs::remove_file(backup.join("base-plan.yaml.bak")).ok();
        fs::remove_dir_all(backup.join(".history")).unwrap();

        assert_eq!(app.to(&backup).unwrap(), StorageChange::Copied);
    }

    /// With no plan file that opens, the plain steps would leave a folder
    /// the app either refuses or copies the current plans into.
    #[test]
    fn an_earlier_backup_with_only_snapshots_to_go_by_says_how_to_use_one() {
        for damaged in [true, false] {
            let from = Move::new("backup-lost-from");
            let app = Move::new("backup-lost");
            let backup = earlier_backup_of(&from);
            let file = backup.join("base-plan.yaml");
            if damaged {
                fs::write(&file, "torn").unwrap();
            } else {
                fs::remove_file(&file).unwrap();
            }

            let error = assert_refused(&app, &backup);
            assert!(error.contains("copy the newest file"), "{error}");

            // As told.
            let new = app.root.0.join("Restored");
            for (path, bytes) in contents(&backup) {
                let copy = storage::plans_dir(&new).join(path.strip_prefix(&backup).unwrap());
                fs::create_dir_all(copy.parent().unwrap()).unwrap();
                fs::write(copy, bytes).unwrap();
            }
            let plans = storage::plans_dir(&new);
            fs::rename(plans.join(tax_figures::FILE_NAME), tax_figures::path(&new)).unwrap();
            let newest = storage::yaml_files(&plans.join(".history/base-plan"))
                .unwrap()
                .pop()
                .unwrap();
            fs::copy(newest, plans.join("base-plan.yaml")).unwrap();

            assert_restores(&app, &from, &new);
        }
    }

    /// An export the app was killed in the middle of, or couldn't clear away:
    /// renamed by hand or not, restoring from it could lose plans.
    #[cfg(unix)]
    #[test]
    fn an_unfinished_backup_is_refused_whatever_it_is_called() {
        let from = Move::new("backup-unfinished-from");
        let stuck = storage::plans_dir(&from.old).join("stuck.yaml");
        std::os::unix::fs::symlink("gone", &stuck).unwrap();
        let drive = from.root.0.join("Drive");
        fs::create_dir_all(&drive).unwrap();
        storage::export_discarding(&from.old, &drive, |_| {}).unwrap_err();
        let left = fs::read_dir(&drive)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(left.to_string_lossy().ends_with(" (unfinished)"));
        let renamed = drive.join("Retirement Planner Backup");

        for app in [
            empty_app("backup-unfinished-empty"),
            Move::new("backup-unfinished"),
        ] {
            let error = assert_refused(&app, &left);
            assert!(error.contains("wasn't finished"), "{error}");
            fs::rename(&left, &renamed).unwrap();
            let error = assert_refused(&app, &renamed);
            assert!(error.contains("wasn't finished"), "{error}");
            fs::rename(&renamed, &left).unwrap();
        }

        // Stopped before a single plan file, it is still not an empty folder.
        let bare = drive.join("Bare");
        fs::create_dir_all(&bare).unwrap();
        fs::write(bare.join(storage::UNFINISHED_MARKER), "").unwrap();
        assert_refused(&Move::new("backup-bare"), &bare);
    }

    #[test]
    fn a_folder_with_other_yaml_files_is_not_taken_for_a_backup() {
        let m = Move::new("backup-other-yaml");
        let new = m.root.0.join("New");
        fs::create_dir_all(new.join(".history").join("x")).unwrap();
        fs::write(new.join("compose.yaml"), "services: {}\n").unwrap();
        fs::write(new.join("notes.yaml"), "schema_version: 1\nname: Notes\n").unwrap();
        fs::write(new.join("later.yaml"), "schema_version: 9\n").unwrap();
        fs::write(new.join("empty.yaml"), "").unwrap();
        fs::write(new.join(".history/x/y.yaml"), "a: 1\n").unwrap();
        fs::write(tax_figures::path(&new), "theirs").unwrap();

        assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);
    }

    /// Every path under `dir`, folders included.
    fn tree(dir: &Path) -> BTreeSet<PathBuf> {
        let mut found = BTreeSet::new();
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                found.extend(tree(&path));
            }
            found.insert(path);
        }
        found
    }

    #[test]
    fn a_setting_that_cannot_be_written_undoes_the_copy() {
        let m = Move::new("move-setting-fails");
        let new = m.root.0.join("New");
        // No settings file, and a folder in the way of writing one.
        let config = m.root.0.join("stuck-config");
        fs::create_dir_all(config.join("settings.json.tmp")).unwrap();

        change_storage_dir(&config, &m.old, &new).unwrap_err();
        assert!(contents(&new).is_empty());
    }

    #[test]
    fn v1_migration_is_a_noop_on_a_fresh_install_and_on_a_migrated_one() {
        let base = TempDir::new("v1-noop");
        assert_eq!(migrate_v1_plans(&base.0, None).unwrap(), 0);

        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        assert_eq!(
            migrate_v1_plans(&base.0, None).unwrap(),
            0,
            "a version-2 household is not a version-1 plan"
        );
        assert_eq!(storage::list_plans(&base.0).unwrap().len(), 1);
    }

    /// The user's own case: scenarios all duplicated from one plan, so they
    /// describe the same people and become one household with one set of
    /// balances.
    #[test]
    fn scenarios_of_one_household_join_into_one_file() {
        let base = TempDir::new("v1-join");
        write_v1(&base.0, &v1_scenario("base-plan", "Base plan"));
        write_v1(
            &base.0,
            &v1_scenario("retire-early", "Retire two years early"),
        );
        write_v1(&base.0, &v1_scenario("claim-at-62", "Claim at 62"));

        assert_eq!(migrate_v1_plans(&base.0, Some("base-plan")).unwrap(), 1);

        let summaries = storage::list_plans(&base.0).unwrap();
        assert_eq!(summaries.len(), 3, "every scenario survived");
        assert!(summaries.iter().all(|s| s.household_name == "My household"));
        // Scenario ids are the old plan ids, so `settings.json`'s
        // active_plan_id still names something.
        let mut ids: Vec<&str> = summaries.iter().map(|s| s.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, ["base-plan", "claim-at-62", "retire-early"]);

        // One file for the household, and the old ones set aside, not gone.
        assert_eq!(
            fs::read_dir(storage::plans_dir(&base.0))
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("yaml"))
                .count(),
            1
        );
        assert_eq!(fs::read_dir(storage::v1_dir(&base.0)).unwrap().count(), 3);
    }

    /// A loaded example household and two of the user's own plans are two
    /// households, not one — and the example keeps saying it is one.
    #[test]
    fn a_sample_plan_stays_a_household_of_its_own() {
        let base = TempDir::new("v1-sample");
        write_v1(&base.0, &v1_scenario("base-plan", "Base plan"));
        write_v1(&base.0, &v1_scenario("retire-early", "Retire early"));
        let mut sample = engine::presets::seed_plan();
        sample.id = "example-household".to_string();
        sample.name = "Example household".to_string();
        sample.sample = true;
        write_v1(&base.0, &sample);

        assert_eq!(migrate_v1_plans(&base.0, Some("base-plan")).unwrap(), 2);

        let summaries = storage::list_plans(&base.0).unwrap();
        assert_eq!(summaries.len(), 3);
        let example = summaries
            .iter()
            .find(|s| s.id == "example-household")
            .expect("the example survived");
        assert_eq!(example.household_name, "Example household");
        assert!(example.sample);
        assert!(summaries
            .iter()
            .filter(|s| s.id != "example-household")
            .all(|s| s.household_name == "My household" && !s.sample));
    }

    /// Plans about different people are different households, however they
    /// were made.
    #[test]
    fn plans_describing_different_people_stay_apart() {
        let base = TempDir::new("v1-different-people");
        write_v1(&base.0, &v1_scenario("mine", "Mine"));
        let mut parents = v1_scenario("parents", "My parents");
        parents.people[0].id = "pat".to_string();
        parents.people[0].name = "Pat".to_string();
        parents.people[0].birth = YearMonth::new(1952, 3);
        parents.people.truncate(1);
        parents.accounts.retain(|a| a.owner == "pat");
        parents.streams.retain(|s| s.owner.is_none());
        parents.social_security.clear();
        write_v1(&base.0, &parents);

        assert_eq!(migrate_v1_plans(&base.0, None).unwrap(), 2);
        let summaries = storage::list_plans(&base.0).unwrap();
        let names: BTreeSet<&str> = summaries
            .iter()
            .map(|s| s.household_name.as_str())
            .collect();
        assert_eq!(
            names,
            BTreeSet::from(["My household", "My household 2"]),
            "two households, each named for the user to rename"
        );
    }

    /// Where copies had drifted, one value is kept and the rest are written
    /// down in a report rather than silently discarded.
    #[test]
    fn a_disagreement_between_copies_is_reported() {
        let base = TempDir::new("v1-report");
        let chosen = v1_scenario("base-plan", "Base plan");
        let mut stale = v1_scenario("retire-early", "Retire two years early");
        stale.accounts[0].balance = 99_000.0;
        write_v1(&base.0, &chosen);
        write_v1(&base.0, &stale);

        migrate_v1_plans(&base.0, Some("base-plan")).unwrap();

        // The active plan's balance is the one that survived, everywhere.
        for summary in storage::list_plans(&base.0).unwrap() {
            let plan = storage::load_plan(&base.0, &summary.id).unwrap();
            assert_eq!(plan.accounts[0].balance, chosen.accounts[0].balance);
        }

        let report = fs::read_dir(storage::plans_dir(&base.0))
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .find(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("migration-"))
            })
            .expect("a report was written");
        let text = fs::read_to_string(report).unwrap();
        assert!(text.contains("Retire two years early"), "{text}");
        assert!(text.contains("dropped 99000.00"), "{text}");
        assert!(
            text.contains(&format!("kept {:.2}", chosen.accounts[0].balance)),
            "{text}"
        );
    }

    /// Nothing to report when the copies agreed, which is the normal case.
    #[test]
    fn no_report_when_every_copy_agreed() {
        let base = TempDir::new("v1-no-report");
        write_v1(&base.0, &v1_scenario("base-plan", "Base plan"));
        write_v1(&base.0, &v1_scenario("retire-early", "Retire early"));

        migrate_v1_plans(&base.0, Some("base-plan")).unwrap();

        assert!(!fs::read_dir(storage::plans_dir(&base.0))
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().starts_with("migration-")));
    }

    /// With no active scenario recorded, the most recently written file is
    /// the one whose balances the household keeps.
    #[test]
    fn without_an_active_scenario_the_newest_file_supplies_the_facts() {
        let base = TempDir::new("v1-newest");
        let mut older = v1_scenario("older", "Older");
        older.accounts[0].balance = 1_000.0;
        write_v1(&base.0, &older);
        std::thread::sleep(std::time::Duration::from_millis(20));
        let mut newer = v1_scenario("newer", "Newer");
        newer.accounts[0].balance = 2_000.0;
        write_v1(&base.0, &newer);

        migrate_v1_plans(&base.0, None).unwrap();

        assert_eq!(
            storage::load_plan(&base.0, "older").unwrap().accounts[0].balance,
            2_000.0
        );
    }

    /// A scenario that had an account the chosen plan does not gets its
    /// stray policy pruned, so every scenario composes.
    #[test]
    fn a_scenario_with_an_extra_account_still_composes() {
        let base = TempDir::new("v1-extra-account");
        write_v1(&base.0, &v1_scenario("base-plan", "Base plan"));
        let mut extra = v1_scenario("with-extra", "With an extra account");
        let mut account = extra.accounts[0].clone();
        account.id = "mystery-account".to_string();
        account.name = "Mystery".to_string();
        extra.accounts.push(account);
        write_v1(&base.0, &extra);

        migrate_v1_plans(&base.0, Some("base-plan")).unwrap();

        let plan = storage::load_plan(&base.0, "with-extra").unwrap();
        assert!(plan.accounts.iter().all(|a| a.id != "mystery-account"));
        assert_eq!(
            plan.accounts.len(),
            storage::load_plan(&base.0, "base-plan")
                .unwrap()
                .accounts
                .len()
        );
    }

    /// The household keeps one type for each account, so a scenario that had
    /// another is settled as it would be after that edit on screen, and the
    /// report says what changed.
    #[test]
    fn a_scenario_whose_account_had_another_type_still_projects() {
        let base = TempDir::new("v1-other-type");
        let id = "alex-401k";
        let mut kept = v1_scenario("base-plan", "Base plan");
        let mut other = v1_scenario("with-match", "With a match");
        for plan in [&mut kept, &mut other] {
            let account = plan.accounts.iter_mut().find(|a| a.id == id).unwrap();
            account.employer_match = Some(engine::model::EmployerMatch {
                nonelective_percent: 0.05,
                tiers: vec![],
                destination: engine::model::MatchDestination::PreTax,
                deposit_into: None,
            });
        }
        let account = kept.accounts.iter_mut().find(|a| a.id == id).unwrap();
        account.plan_type = engine::model::PlanType::Ira;
        account.employer_match = None;
        write_v1(&base.0, &kept);
        write_v1(&base.0, &other);

        migrate_v1_plans(&base.0, Some("base-plan")).unwrap();

        let plan = storage::load_plan(&base.0, "with-match").unwrap();
        assert_eq!(plan.validate(), vec![]);
        let account = plan.accounts.iter().find(|a| a.id == id).unwrap();
        assert_eq!(account.employer_match, None);
        let report = fs::read_dir(storage::plans_dir(&base.0))
            .unwrap()
            .filter_map(|e| Some(e.ok()?.path()))
            .find(|p| p.extension().is_some_and(|e| e == "txt"))
            .unwrap();
        let report = fs::read_to_string(report).unwrap();
        assert!(
            report.contains("no longer has employer contributions"),
            "{report}"
        );
    }

    // ---- open_at_startup: the order of the launch sequence ----

    use std::cell::Cell;

    /// A closure standing in for `legacy_data_dir(..).join("plans")` that
    /// records whether it was asked.
    fn legacy_at<'a>(
        dir: &'a Path,
        asked: &'a Cell<bool>,
    ) -> impl FnOnce() -> Result<PathBuf, String> + 'a {
        move || {
            asked.set(true);
            Ok(dir.to_path_buf())
        }
    }

    fn write_legacy_json(legacy_plans: &Path, plan: &Plan) {
        fs::create_dir_all(legacy_plans).unwrap();
        fs::write(
            legacy_plans.join(format!("{}.json", plan.id)),
            v1_json(plan),
        )
        .unwrap();
    }

    #[test]
    fn startup_on_a_fresh_install_opens_nothing() {
        let base = TempDir::new("startup-fresh");
        let legacy = TempDir::new("startup-fresh-legacy");
        let asked = Cell::new(false);

        let opened = open_at_startup(
            &base.0,
            legacy_at(&legacy.0.join("plans"), &asked),
            None,
            false,
        )
        .unwrap();

        assert!(opened.is_none(), "a fresh install must not invent a plan");
        assert!(asked.get(), "no plans directory yet, so legacy is checked");
        assert!(!storage::plans_dir(&base.0).exists());
    }

    #[test]
    fn startup_migrates_a_legacy_install_and_opens_it() {
        let base = TempDir::new("startup-legacy");
        let legacy = TempDir::new("startup-legacy-old");
        let legacy_plans = legacy.0.join("plans");
        write_legacy_json(&legacy_plans, &engine::presets::seed_plan());
        let asked = Cell::new(false);

        let opened = open_at_startup(&base.0, legacy_at(&legacy_plans, &asked), None, false)
            .unwrap()
            .expect("the legacy plan was carried over");

        // Both migrations ran in one launch: JSON to a v1 file, then v1 to a
        // household, so the plan opens as a version-2 scenario.
        assert_eq!(opened.id, "base-plan");
        assert_eq!(storage::list_plans(&base.0).unwrap().len(), 1);
        // Named after the household in it, like every file the app writes.
        for path in storage::household_file_paths(&base.0).unwrap() {
            let file = storage::load_household_file(&path).unwrap();
            assert_eq!(path, storage::household_path(&base.0, &file.id));
        }
        assert!(
            legacy_plans.join("base-plan.json").exists(),
            "never deleted"
        );
    }

    #[test]
    fn startup_does_not_reimport_legacy_into_an_existing_plans_directory() {
        let base = TempDir::new("startup-existing");
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        let legacy = TempDir::new("startup-existing-old");
        let legacy_plans = legacy.0.join("plans");
        write_legacy_json(&legacy_plans, &v1_scenario("stray", "Stray"));
        let asked = Cell::new(false);

        open_at_startup(&base.0, legacy_at(&legacy_plans, &asked), None, false).unwrap();

        assert!(!asked.get(), "the legacy path is not even resolved");
        let ids: Vec<String> = storage::list_plans(&base.0)
            .unwrap()
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, ["base-plan"]);
    }

    #[test]
    fn startup_only_fails_on_an_unresolvable_legacy_path_when_it_is_needed() {
        let unresolvable = || Err("no app data dir".to_string());

        let existing = TempDir::new("startup-unresolvable-existing");
        storage::create_plan(&existing.0, engine::presets::seed_plan()).unwrap();
        assert!(open_at_startup(&existing.0, unresolvable, None, false).is_ok());

        let fresh = TempDir::new("startup-unresolvable-fresh");
        assert_eq!(
            open_at_startup(&fresh.0, unresolvable, None, false).unwrap_err(),
            "no app data dir"
        );
    }

    #[test]
    fn startup_opens_the_active_scenario() {
        let base = TempDir::new("startup-active");
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        storage::duplicate_plan(&base.0, "base-plan", "Sell the home").unwrap();
        let asked = Cell::new(false);

        let opened = open_at_startup(
            &base.0,
            legacy_at(Path::new("/nonexistent"), &asked),
            Some("sell-the-home"),
            false,
        )
        .unwrap()
        .unwrap();

        assert_eq!(opened.id, "sell-the-home");
    }

    #[test]
    fn startup_falls_back_to_the_first_plan_when_the_active_one_is_gone() {
        let base = TempDir::new("startup-gone");
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        let asked = Cell::new(false);

        let opened = open_at_startup(
            &base.0,
            legacy_at(Path::new("/nonexistent"), &asked),
            Some("deleted-long-ago"),
            false,
        )
        .unwrap()
        .expect("the app still opens");

        assert_eq!(opened.id, "base-plan");
    }

    #[test]
    fn startup_hands_the_active_id_to_the_v1_migration() {
        // Two version-1 scenarios of one household that disagree about a
        // balance. The household keeps the active scenario's, so which one is
        // active when the migration runs decides what the user sees. The
        // active one is the *older* file: with no active id, the migration
        // would pick the other.
        let base = TempDir::new("startup-active-wins");
        let mut active = v1_scenario("retire-early", "Retire early");
        active.accounts[0].balance = 1_000.0;
        write_v1(&base.0, &active);
        std::thread::sleep(std::time::Duration::from_millis(20));
        let mut newer = v1_scenario("base-plan", "Base plan");
        newer.accounts[0].balance = 2_000.0;
        write_v1(&base.0, &newer);
        let asked = Cell::new(false);

        let opened = open_at_startup(
            &base.0,
            legacy_at(Path::new("/nonexistent"), &asked),
            Some("retire-early"),
            false,
        )
        .unwrap()
        .unwrap();

        assert_eq!(opened.id, "retire-early");
        assert_eq!(opened.accounts[0].balance, 1_000.0);
        assert_eq!(
            storage::load_plan(&base.0, "base-plan").unwrap().accounts[0].balance,
            1_000.0,
            "the sibling shares the household's one balance"
        );
    }

    #[test]
    fn startup_tidies_the_plans_directory() {
        let base = TempDir::new("startup-cleanup");
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        let leftover = storage::plans_dir(&base.0).join("old.yaml.deleted");
        fs::write(&leftover, "x").unwrap();
        let asked = Cell::new(false);

        open_at_startup(
            &base.0,
            legacy_at(Path::new("/nonexistent"), &asked),
            None,
            false,
        )
        .unwrap();

        assert!(!leftover.exists(), "relocated into the trash");
    }

    #[test]
    fn startup_opens_a_folder_despite_a_damaged_file() {
        let base = TempDir::new("startup-one-damaged");
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        // First in file order, and the one last open.
        let damaged = storage::plans_dir(&base.0).join("a-damaged.yaml");
        fs::write(&damaged, "id: a-damaged\nscenarios: [").unwrap();

        let opened = open_at_startup(&base.0, || unreachable!(), Some("a-damaged"), true)
            .unwrap()
            .expect("the readable plan opens");

        assert_eq!(opened.id, "base-plan");
        let named = storage::unreadable_files(&base.0).unwrap();
        assert_eq!(named.len(), 1);
        assert_eq!(named[0].file, "a-damaged.yaml");
        assert!(damaged.exists(), "left where it is");
    }

    /// What tells a folder of damaged plans from a first launch: nothing
    /// opens in either, but only this one has files to name.
    #[test]
    fn startup_with_only_a_damaged_file_opens_nothing_and_names_it() {
        let base = TempDir::new("startup-only-damaged");
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        let path = storage::household_path(&base.0, "base-plan");
        fs::write(&path, "torn").unwrap();
        let before = contents(&base.0);

        let opened = open_at_startup(&base.0, || unreachable!(), Some("base-plan"), true).unwrap();

        assert!(opened.is_none());
        assert_eq!(
            storage::unreadable_files(&base.0).unwrap()[0].file,
            "base-plan.yaml"
        );
        assert_eq!(contents(&base.0), before);
    }

    #[test]
    fn startup_never_imports_legacy_plans_once_the_app_has_been_used() {
        let base = TempDir::new("startup-used-before");
        let legacy = TempDir::new("startup-used-before-old");
        let legacy_plans = legacy.0.join("plans");
        write_legacy_json(&legacy_plans, &v1_scenario("ancient", "Ancient"));
        let asked = Cell::new(false);

        let opened =
            open_at_startup(&base.0, legacy_at(&legacy_plans, &asked), None, true).unwrap();

        assert!(opened.is_none());
        assert!(!asked.get());
        assert!(!storage::plans_dir(&base.0).exists());
    }

    #[cfg(unix)]
    #[test]
    fn startup_fails_on_a_folder_it_cannot_look_into() {
        use std::os::unix::fs::PermissionsExt;
        let base = TempDir::new("startup-locked");
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        let plans = storage::plans_dir(&base.0);
        fs::set_permissions(&plans, fs::Permissions::from_mode(0o000)).unwrap();
        // Nothing stops root.
        let locked = fs::read_dir(&plans).is_err();

        let opened = open_at_startup(&base.0, || unreachable!(), None, true);
        fs::set_permissions(&plans, fs::Permissions::from_mode(0o755)).unwrap();

        if locked {
            opened.unwrap_err();
        }
    }

    // ---- a change of folder when the old one is missing (#242) ----

    #[test]
    fn a_missing_folder_can_be_swapped_for_where_the_plans_are_now() {
        let m = Move::new("move-from-missing");
        let new = m.root.0.join("Renamed Plans");
        fs::rename(&m.old, &new).unwrap();
        let figures = engine::model::TaxFigures::built_in();
        tax_figures::save(&new, &figures).unwrap();
        let before = contents(&new);

        assert_eq!(m.to(&new).unwrap(), StorageChange::OpenedExisting);

        assert_eq!(m.in_use(), new);
        assert_eq!(contents(&new), before);
        assert!(!m.old.exists(), "the missing folder is not recreated");
    }

    #[test]
    fn with_the_old_folder_missing_an_empty_one_starts_afresh() {
        let m = Move::new("move-from-missing-to-empty");
        fs::remove_dir_all(&m.old).unwrap();
        let new = m.root.0.join("New");

        assert_eq!(m.to(&new).unwrap(), StorageChange::NothingToCopy);
        assert_eq!(m.in_use(), new);
        assert!(!m.old.exists());
    }

    /// There is no working folder to stay with, and the app can restore the
    /// file from its snapshot once it is there.
    #[test]
    fn with_the_old_folder_missing_a_damaged_one_is_opened() {
        let m = Move::new("move-from-missing-to-damaged");
        storage::snapshot_plan(&m.old, "base-plan").unwrap();
        fs::write(storage::household_path(&m.old, "base-plan"), "torn").unwrap();
        let new = m.root.0.join("Renamed Plans");
        fs::rename(&m.old, &new).unwrap();

        m.to(&new).unwrap();

        assert_eq!(m.in_use(), new);
        assert!(storage::unreadable_files(&new).unwrap()[0]
            .snapshot
            .is_some());
    }

    /// Killed at any point before the plan files, which go last, the folder
    /// still has no plans, so choosing it again copies the history again.
    #[test]
    fn a_copy_cut_short_after_the_history_starts_over() {
        let m = Move::new("move-killed");
        keep(&m.old, "ours");
        let new = m.root.0.join("New");
        // What a killed copy leaves: part of the history and no plans.
        let mut left_behind = Changes::default();
        copy_kept(
            &storage::plans_dir(&m.old).join(storage::KEPT_BY_ID[0]),
            &storage::plans_dir(&new).join(storage::KEPT_BY_ID[0]),
            &BTreeSet::from([OsString::from("base-plan")]),
            &mut left_behind,
        )
        .unwrap();

        assert_eq!(m.to(&new).unwrap(), StorageChange::Copied);

        for (path, bytes) in contents(&m.old) {
            let copy = new.join(path.strip_prefix(&m.old).unwrap());
            assert_eq!(fs::read(copy).unwrap(), bytes, "{}", path.display());
        }
    }

    #[test]
    fn a_copy_writes_the_plan_files_last() {
        let m = Move::new("move-order");
        keep(&m.old, "ours");
        let mut changes = Changes::default();
        copy_storage(&m.old, &m.root.0.join("New"), &mut changes).unwrap();

        let plan = m.root.0.join("New").join("plans").join("base-plan.yaml");
        assert_eq!(changes.files.last(), Some(&plan));
        assert!(changes.files.len() > 2, "the history was copied too");
    }

    /// The folder in use is there, but has nothing to stay with.
    #[test]
    fn a_folder_of_damaged_plans_is_opened_when_the_one_in_use_has_none() {
        for emptied in [true, false] {
            let m = Move::new(&format!("move-none-to-damaged-{emptied}"));
            let ours = storage::household_path(&m.old, "base-plan");
            if emptied {
                fs::remove_file(&ours).unwrap();
            } else {
                fs::write(&ours, "torn").unwrap();
            }
            let new = m.root.0.join("New");
            fs::create_dir_all(storage::plans_dir(&new)).unwrap();
            fs::write(storage::plans_dir(&new).join("theirs.yaml"), "torn").unwrap();
            let before = contents(&new);

            m.to(&new).unwrap();

            assert_eq!(m.in_use(), new);
            assert_eq!(contents(&new), before);
        }
    }

    // ---- which plan opens when two households share a scenario id (#302) ----

    /// Two households, each with the scenario `base-plan`.
    fn sharing_an_id(tag: &str) -> TempDir {
        let base = TempDir::new(tag);
        storage::create_plan(&base.0, engine::presets::seed_plan()).unwrap();
        let original = storage::household_path(&base.0, "base-plan");
        for id in ["parents", "smiths"] {
            let mut file = storage::load_household_file(&original).unwrap();
            file.id = id.to_string();
            storage::save_household_file(&storage::household_path(&base.0, id), &file).unwrap();
        }
        fs::remove_file(&original).unwrap();
        base
    }

    fn opened_with(base: &TempDir, active: &str) -> (String, String) {
        let (household, plan) = find_at_startup(&base.0, || unreachable!(), Some(active), true)
            .unwrap()
            .expect("a plan opens");
        (household, plan.id)
    }

    #[test]
    fn startup_opens_the_household_that_was_open() {
        let base = sharing_an_id("startup-which");
        for household in ["smiths", "parents"] {
            let active = crate::opened::key(household, "base-plan");
            assert_eq!(
                opened_with(&base, &active),
                (household.to_string(), "base-plan".to_string())
            );
        }
    }

    #[test]
    fn startup_with_an_older_versions_settings_opens_what_it_had_open() {
        // One household holds the id: that one, wherever it sorts.
        let base = sharing_an_id("startup-older");
        storage::duplicate_plan(&base.0, "smiths/base-plan", "Sell the home").unwrap();
        assert_eq!(
            opened_with(&base, "sell-the-home"),
            ("smiths".to_string(), "sell-the-home".to_string())
        );
        // Both do: the first, the only one the older version could open.
        assert_eq!(
            opened_with(&base, "base-plan"),
            ("parents".to_string(), "base-plan".to_string())
        );
    }
}
