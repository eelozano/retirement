//! YAML persistence for households and the scenarios branched from them,
//! chosen over JSON so a file is readable and hand-editable outside the app.
//! PRIVACY: everything here writes only to the local plans directory;
//! nothing leaves the machine.
//!
//! One file per **household** (#109), not per scenario: `plans/<household
//! id>.yaml` holds the household's facts — people, accounts, balances as
//! dated observations, the month they are as of — plus every scenario, each
//! carrying only the policy that varies. The rest of the app still speaks
//! `Plan`: every function here composes one on the way out and decomposes
//! it on the way in, so a balance is written down once however many
//! scenarios a household keeps.
//!
//! The app names each file after the household in it, but a file can be
//! renamed or duplicated outside the app. One file per household is in use —
//! see `claim_on` — and everything that changes a household writes back to
//! the file it was read from, never to a second one (#241).
//!
//! A scenario is found by its household's id and its own together, since two
//! households can hold the same scenario id (#302). `ScenarioRef` is the two,
//! and `opened.rs` says how the rest of the app names them.
//!
//! Functions take an explicit base directory so they are unit-testable
//! without a Tauri runtime; commands.rs resolves the real, user-configurable
//! base path (see settings.rs).

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use engine::model::{
    compose, decompose, empty_household, AccountsBefore, Household, HouseholdFile, HouseholdId,
    Plan, PlanId, Scenario, YearMonth, SCHEMA_VERSION,
};
use ts_rs::TS;

use crate::account_changes::{settle_stored, AccountEffects};
use crate::opened::ScenarioRef;
use crate::tax_figures;

/// One file per household — every scenario the household keeps lives inside
/// it, keyed by the household's stable `id` (not its editable `name`) so
/// renaming never moves the file.
pub fn plans_dir(base: &Path) -> PathBuf {
    base.join("plans")
}

pub(crate) fn household_path(base: &Path, id: &str) -> PathBuf {
    plans_dir(base).join(format!("{id}.yaml"))
}

const HISTORY: &str = ".history";
const REFRESHES: &str = ".refreshes";

/// The folders under `plans/` that keep files for a household in a folder
/// named by its id. A change of storage folder brings them along, and an id
/// with a folder in either is never given out again (#244).
pub(crate) const KEPT_BY_ID: [&str; 2] = [HISTORY, REFRESHES];

/// Per-household bounded snapshot history:
/// `plans/.history/<household id>/<timestamp>.yaml`. A snapshot is the whole
/// file, so a restore brings back the balances and every scenario together.
fn history_dir(base: &Path, household_id: &str) -> PathBuf {
    plans_dir(base).join(HISTORY).join(household_id)
}

/// Where `refresh` keeps the household as it stood before each refresh:
/// `plans/.refreshes/<household id>/`.
pub(crate) fn refreshes_dir(base: &Path, household_id: &str) -> PathBuf {
    plans_dir(base).join(REFRESHES).join(household_id)
}

/// Where deleted households and legacy `.yaml.deleted` files are relocated
/// to, instead of lingering in the plans directory forever.
fn trash_dir(base: &Path) -> PathBuf {
    plans_dir(base).join(".trash")
}

/// Where version-1 (one-plan-per-file) documents are set aside by the
/// household migration. Never deleted — see `migrate::migrate_v1_plans`.
pub fn v1_dir(base: &Path) -> PathBuf {
    plans_dir(base).join(".v1")
}

const MAX_SNAPSHOTS_PER_HOUSEHOLD: usize = 20;

/// Filesystem-safe, lexically sortable UTC timestamp, e.g.
/// `2026-09-01T14-23-45-123Z`. Millisecond resolution keeps rapid, automatic
/// calls (a pre-restore snapshot immediately followed by another) from
/// colliding on the same filename.
pub(crate) fn iso_stamp_now() -> String {
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}-{:02}-{:02}-{:03}Z",
        now.year(),
        now.month() as u8,
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond()
    )
}

/// Filesystem-safe slug from a name ("Base plan" → "base-plan"). Used
/// for household file names and for person ids.
pub(crate) fn slugify(name: &str) -> String {
    let slug: String = name
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if slug.is_empty() {
        "plan".to_string()
    } else {
        slug
    }
}

/// Ids for the people of a new household, one per name, in order.
///
/// The same shape as a person id the seed plan uses ("alex"), so a
/// hand-edited plan file stays readable. A name falls back to its position —
/// `person-1` for the first — when an earlier person already has its slug, or
/// when it has no usable letters and slugs to the placeholder `plan`.
pub(crate) fn person_ids(names: &[&str]) -> Vec<String> {
    let mut taken = BTreeSet::new();
    names
        .iter()
        .enumerate()
        .map(|(i, name)| {
            let mut id = slugify(name);
            if id == "plan" || !taken.insert(id.clone()) {
                id = format!("person-{}", i + 1);
                taken.insert(id.clone());
            }
            id
        })
        .collect()
}

/// Every id already spoken for: household ids (which are file names) and
/// scenario ids. One namespace, although a scenario is identified by both:
/// settings saved before #302 name one by its own id alone, and a file is
/// easier to follow by hand when no id in it means two things.
///
/// History outlives its household, so its folder names are spoken for too:
/// a new household given a deleted one's id would list that one's snapshots,
/// and restoring one would replace it. Going by the folder name holds when
/// the household's file is gone or can't be read.
pub(crate) fn taken_ids(base: &Path) -> BTreeSet<String> {
    let mut taken = BTreeSet::new();
    for path in household_file_paths(base).unwrap_or_default() {
        if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
            taken.insert(stem.to_string());
            // The default macOS disk ignores case, so a new household's file
            // would replace a renamed one that differs only in that.
            taken.insert(stem.to_lowercase());
        }
        match load_household_file(&path) {
            Ok(file) => {
                taken.insert(file.id);
                taken.extend(file.scenarios.into_iter().map(|s| s.id));
            }
            Err(_) => taken.extend(ids_in_damaged(&path)),
        }
    }
    for kind in KEPT_BY_ID {
        let Ok(entries) = fs::read_dir(plans_dir(base).join(kind)) else {
            continue;
        };
        for name in entries.filter_map(|e| e.ok()).map(|e| e.file_name()) {
            taken.insert(name.to_string_lossy().to_lowercase());
        }
    }
    taken
}

/// What a file that can't be read still says its ids are, so that none is
/// given out again: once repaired, the file would be passed over for the new
/// household's (#242). Goes by lines, since the YAML doesn't parse, and takes
/// the ids of people and accounts too, which costs nothing.
fn ids_in_damaged(path: &Path) -> Vec<String> {
    let bytes = fs::read(path).unwrap_or_default();
    String::from_utf8_lossy(&bytes)
        .lines()
        .filter_map(|line| line.trim_start_matches([' ', '-']).strip_prefix("id:"))
        .map(|id| id.trim().trim_matches(['"', '\'']).to_string())
        .filter(|id| !id.is_empty())
        .collect()
}

/// A fresh id derived from a name: the plain slug if nothing has claimed it,
/// else the slug disambiguated with a timestamp. Keeping the slug as the
/// common case is deliberate — household files are meant to stay
/// human-readable and hand-editable outside the app.
pub fn generate_id(base: &Path, name: &str) -> String {
    fresh_id(&taken_ids(base), name)
}

/// `generate_id` against an explicit set, for callers minting several ids
/// before any of them is on disk (the household migration mints one per
/// group). The `-2` tail is a belt-and-braces third step: two calls in the
/// same nanosecond would otherwise agree.
pub(crate) fn fresh_id(taken: &BTreeSet<String>, name: &str) -> String {
    let slug = slugify(name);
    if !taken.contains(&slug) {
        return slug;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let stamped = format!("{slug}-{nanos}");
    if !taken.contains(&stamped) {
        return stamped;
    }
    (2..)
        .map(|n| format!("{stamped}-{n}"))
        .find(|id| !taken.contains(id))
        .expect("an unused id")
}

/// Tries `serde_yaml_ng` directly first — its normal output, and what every
/// file on disk was written and read with before this workaround existed.
///
/// A household can nest one enum inside another (a drawdown phase's start
/// is a `PhaseStart::Boundary` holding a `StreamBoundary`, itself non-unit
/// for anything but plan start/end), and `serde_yaml_ng` — like the
/// `serde_yaml` it forked from — cannot serialize that directly
/// ("serializing nested enums in YAML is not supported yet"). Only then do
/// these fall back to going through a `serde_json::Value`: flattening the
/// tagging before YAML ever sees an enum sidesteps the limitation, at the
/// cost of that one document switching from `!Tag value` to `Tag: value`
/// for every enum in it — still valid YAML, just not what a household
/// without the problem field would normally look like on disk, so the
/// fallback is worth keeping rare. `from_yaml` is the mirror on the way in:
/// a file only the fallback could have written needs the fallback to read
/// back, since direct parsing hits the same limitation nested enums hit on
/// the way out.
fn to_yaml<T: serde::Serialize>(value: &T) -> Result<String, String> {
    if let Ok(direct) = serde_yaml_ng::to_string(value) {
        return Ok(direct);
    }
    let json = serde_json::to_value(value).map_err(|e| e.to_string())?;
    serde_yaml_ng::to_string(&json).map_err(|e| e.to_string())
}

/// See `to_yaml`. Tried directly first so a legacy file that uses YAML's
/// native `!Tag value` spelling of an enum (pre-#129 asset classes) still
/// parses — a `Value` round trip would turn that into a literal `"!Tag"`
/// key and fail to match the variant it names.
fn from_yaml<T: serde::de::DeserializeOwned>(yaml: &str) -> Result<T, String> {
    if let Ok(direct) = serde_yaml_ng::from_str(yaml) {
        return Ok(direct);
    }
    let value: serde_yaml_ng::Value = serde_yaml_ng::from_str(yaml).map_err(|e| e.to_string())?;
    let json = serde_json::to_value(&value).map_err(|e| e.to_string())?;
    serde_json::from_value(json).map_err(|e| e.to_string())
}

/// Atomic write: a temp file, the previous version kept as `.bak`, then a
/// rename into place so a crash never leaves a torn file.
///
/// `path` is `household_path` for a new household, and otherwise the file the
/// household was read from, which need not be named after it.
pub fn save_household_file(path: &Path, file: &HouseholdFile) -> Result<(), String> {
    if file.schema_version != SCHEMA_VERSION {
        return Err(format!(
            "household schema version {} does not match supported version {}",
            file.schema_version, SCHEMA_VERSION
        ));
    }
    if file.id.trim().is_empty() {
        return Err("household is missing an id".to_string());
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    }

    let tmp = write_beside(path, file)?;
    if path.exists() {
        let bak = path.with_extension("yaml.bak");
        fs::copy(path, &bak).map_err(|e| format!("backing up {}: {e}", path.display()))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("replacing {}: {e}", path.display()))?;
    Ok(())
}

/// Writes `file` to the temporary name for `path`, ready to be renamed over
/// it, and returns that name.
fn write_beside(path: &Path, file: &HouseholdFile) -> Result<PathBuf, String> {
    let yaml = to_yaml(file).map_err(|e| format!("serializing household: {e}"))?;
    let tmp = path.with_extension("yaml.tmp");
    fs::write(&tmp, &yaml).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    Ok(tmp)
}

pub fn load_household_file(path: &Path) -> Result<HouseholdFile, String> {
    parse_household_file(path).map_err(|e| format!("reading {}: {}", path.display(), e.reason))
}

/// What keeps a household file from opening. Only `Damaged` is a reason to
/// put a snapshot in its place: the others say nothing against what is in
/// the file, which may be newer than any snapshot (#242).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Problem {
    /// It was read, and what is in it makes no household.
    Damaged,
    /// It was saved by a version of the app that this one is older than.
    NewerVersion,
    /// It couldn't be read at all, such as for want of permission.
    NoAccess,
}

/// A household file that doesn't open, with a reason that leaves out which
/// file it is about, for a screen that has named it.
pub(crate) struct Unopened {
    pub(crate) problem: Problem,
    pub(crate) reason: String,
}

impl Unopened {
    fn damaged(reason: impl ToString) -> Self {
        Unopened {
            problem: Problem::Damaged,
            reason: reason.to_string(),
        }
    }
}

pub(crate) fn parse_household_file(path: &Path) -> Result<HouseholdFile, Unopened> {
    let bytes = fs::read(path).map_err(|e| Unopened {
        problem: Problem::NoAccess,
        reason: e.to_string(),
    })?;
    let yaml = String::from_utf8(bytes).map_err(|_| Unopened::damaged("it isn't text"))?;
    if yaml.trim().is_empty() {
        return Err(Unopened::damaged("the file is empty"));
    }
    let reason = match from_yaml::<HouseholdFile>(&yaml) {
        Ok(file) if file.schema_version == SCHEMA_VERSION => return Ok(file),
        Ok(file) => format!(
            "it has schema version {}, and this app reads {SCHEMA_VERSION}",
            file.schema_version
        ),
        Err(reason) => reason,
    };
    // A newer version's file need not make sense here, so its number is
    // looked for however the rest was read.
    if schema_version_in(&yaml).is_some_and(|v| v > u64::from(SCHEMA_VERSION)) {
        return Err(Unopened {
            problem: Problem::NewerVersion,
            reason: "it was saved by a newer version of the app".to_string(),
        });
    }
    Err(Unopened::damaged(reason))
}

/// The schema version a household file gives, going by its line when the YAML
/// as a whole doesn't parse.
fn schema_version_in(yaml: &str) -> Option<u64> {
    match serde_yaml_ng::from_str::<serde_yaml_ng::Value>(yaml) {
        Ok(value) => value.get("schema_version")?.as_u64(),
        Err(_) => top_level(yaml, "schema_version:")?.parse().ok(),
    }
}

/// What follows `key` on its own line at the outermost level of `yaml`. A last
/// line without an end may have been cut short, so it doesn't count.
fn top_level<'a>(yaml: &'a str, key: &str) -> Option<&'a str> {
    yaml.split_inclusive('\n')
        .filter(|line| line.ends_with('\n'))
        .find_map(|line| line.strip_prefix(key))
        .map(|value| value.trim().trim_matches(['"', '\'']))
        .filter(|value| !value.is_empty())
}

/// A household file with at least one scenario that opens. Without one there
/// is nothing in it to show, so it counts as damaged.
fn read_usable(path: &Path) -> Result<HouseholdFile, Unopened> {
    let file = parse_household_file(path)?;
    match first_plan(&file) {
        Some(Ok(_)) => Ok(file),
        Some(Err(reason)) => Err(Unopened::damaged(reason)),
        None => Err(Unopened::damaged("it holds no scenarios")),
    }
}

/// The first scenario of `file` that opens, or why none does. `None` when it
/// holds no scenarios.
fn first_plan(file: &HouseholdFile) -> Option<Result<Plan, String>> {
    let mut why = None;
    for scenario in &file.scenarios {
        match compose_scenario(file, &scenario.id) {
            Ok(plan) => return Some(Ok(plan)),
            Err(reason) => why = why.or(Some(Err(reason))),
        }
    }
    why
}

pub(crate) fn household_file_paths(base: &Path) -> Result<Vec<PathBuf>, String> {
    yaml_files(&plans_dir(base))
}

/// The `.yaml` files directly in `dir`, in name order; none when there is no
/// such folder. A folder that is there but can't be looked into is an error,
/// not an empty one.
///
/// Leaves out `._name.yaml`, which macOS writes beside `name.yaml` on drives
/// that can't hold a file's extra attributes. It is never a household.
pub(crate) fn yaml_files(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("reading {}: {e}", dir.display())),
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("yaml"))
        .filter(|p| !name_of(p).starts_with("._"))
        .collect();
    paths.sort();
    Ok(paths)
}

/// A household file the app reads past, because another file holds the same
/// household. Both are names within the plans directory.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, TS)]
#[ts(export)]
pub struct IgnoredFile {
    pub file: String,
    /// The file in use instead.
    pub used: String,
    pub household_id: HouseholdId,
    /// It says something else than the file in use and was written later, so
    /// it may be the one with the latest balances. Happens when a file was
    /// renamed and a sync brings an old `<id>.yaml` back.
    pub newer: bool,
}

/// A household file the app can't open, for it to name on screen (#242).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, TS)]
#[ts(export)]
pub struct UnreadableFile {
    /// Its name within the plans directory.
    pub file: String,
    pub problem: Problem,
    pub reason: String,
    /// The file in use that holds the same household, if there is one: the
    /// app has opened that one instead.
    pub used: Option<String>,
    /// What it was called when the app named it, when it says itself that it
    /// has been renamed since and that name is free.
    pub old_name: Option<String>,
    /// The newest snapshot that `restore_unreadable` can put in its place.
    pub snapshot: Option<String>,
}

/// Which of several files holding household `id` is in use: the greatest of
/// these. The file named after the household wins, being the only name the
/// app gives. With none, the one written last; and among copies of the same
/// moment, which is what Finder's "Duplicate" makes, the shortest name.
fn claim_on(path: &Path, id: &str) -> (bool, bool, SystemTime, Reverse<usize>, Reverse<PathBuf>) {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let modified = fs::metadata(path)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH);
    (
        stem == id,
        stem.eq_ignore_ascii_case(id),
        modified,
        Reverse(stem.len()),
        Reverse(path.to_path_buf()),
    )
}

/// The household files in use, in file order.
type InUse = Vec<(PathBuf, HouseholdFile)>;

/// What the plans directory holds.
struct Sorted {
    in_use: InUse,
    ignored: Vec<IgnoredFile>,
    /// Each file that can't be opened, and why.
    unreadable: Vec<(PathBuf, Unopened)>,
}

pub(crate) fn name_of(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

/// Whether `file` says something else than `used` and was written after it.
fn is_newer(file: &Path, used: &Path) -> bool {
    let written = |path: &Path| fs::metadata(path).and_then(|m| m.modified()).ok();
    written(file) > written(used) && fs::read(file).ok() != fs::read(used).ok()
}

/// Sorts the household files on disk into the one in use for each household,
/// the others holding the same one, and those that can't be read. One bad
/// file never fails the whole read.
fn sort_households(base: &Path) -> Result<Sorted, String> {
    let mut readable: InUse = Vec::new();
    let mut unreadable = Vec::new();
    for path in household_file_paths(base)? {
        match read_usable(&path) {
            Ok(file) => readable.push((path, file)),
            Err(why) => unreadable.push((path, why)),
        }
    }

    let mut chosen: BTreeMap<HouseholdId, PathBuf> = BTreeMap::new();
    for (path, file) in &readable {
        let better = chosen
            .get(&file.id)
            .is_none_or(|best| claim_on(path, &file.id) > claim_on(best, &file.id));
        if better {
            chosen.insert(file.id.clone(), path.clone());
        }
    }

    let mut in_use = Vec::new();
    let mut ignored = Vec::new();
    for (path, file) in readable {
        let used = &chosen[&file.id];
        if *used == path {
            in_use.push((path, file));
        } else {
            ignored.push(IgnoredFile {
                file: name_of(&path),
                used: name_of(used),
                household_id: file.id,
                newer: is_newer(&path, used),
            });
        }
    }
    Ok(Sorted {
        in_use,
        ignored,
        unreadable,
    })
}

/// Every household on disk, each once, with the file it was read from.
fn households(base: &Path) -> Result<InUse, String> {
    Ok(sort_households(base)?.in_use)
}

/// The household files that are on disk but not in use, for the app to name
/// on screen.
pub fn ignored_files(base: &Path) -> Result<Vec<IgnoredFile>, String> {
    Ok(sort_households(base)?.ignored)
}

/// The household files that can't be opened, for the app to name on screen.
pub fn unreadable_files(base: &Path) -> Result<Vec<UnreadableFile>, String> {
    let Sorted {
        in_use, unreadable, ..
    } = sort_households(base)?;
    let named = |(path, why): (PathBuf, Unopened)| {
        let renamed_from = renamed_from(&path);
        let id = renamed_from.clone().unwrap_or_else(|| stem_of(&path));
        let used = file_holding(&in_use, &id);
        // A history that can't be looked into is one with nothing to offer:
        // it is no reason not to name the file.
        let snapshot = refuse_restore(&path, &why, &in_use).is_none().then(|| {
            snapshot_stamps(base, &id)
                .unwrap_or_default()
                .into_iter()
                .find(|stamp| usable_snapshot(base, &id, stamp).is_ok())
        });
        UnreadableFile {
            file: name_of(&path),
            problem: why.problem,
            reason: why.reason,
            old_name: renamed_from
                .filter(|id| used.is_none() && !household_path(base, id).exists())
                .map(|id| format!("{id}.yaml")),
            used,
            snapshot: snapshot.flatten(),
        }
    };
    Ok(unreadable.into_iter().map(named).collect())
}

/// The household a file says it holds, when that isn't the one it is named
/// after. Read from its own `id:` line, since the rest may not parse.
fn renamed_from(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let id = top_level(&text, "id:")?;
    (!id.eq_ignore_ascii_case(&stem_of(path))).then(|| id.to_string())
}

/// Why no snapshot may be put in place of the file at `path`, which doesn't
/// open because of `why`; `None` when one may.
fn refuse_restore(path: &Path, why: &Unopened, in_use: &InUse) -> Option<String> {
    let file = name_of(path);
    match why.problem {
        Problem::Damaged => {}
        Problem::NewerVersion => {
            return Some(format!(
                "“{file}” was saved by a newer version of the app and isn't damaged. \
                 Update the app to open it."
            ))
        }
        Problem::NoAccess => {
            return Some(format!(
                "“{file}” couldn't be read, which doesn't mean it is damaged: {}.",
                why.reason
            ))
        }
    }
    if let Some(id) = renamed_from(path) {
        return Some(format!(
            "“{file}” says it holds the household “{id}”, so the snapshots under its \
             name are of another one."
        ));
    }
    // Restored under this name, it would be used instead of the copy, and
    // the edits made to that one would drop out of sight.
    let used = file_holding(in_use, &stem_of(path))?;
    Some(format!("“{used}” holds the same household and is in use."))
}

/// The name of the file in use for household `id`.
fn file_holding(in_use: &InUse, id: &str) -> Option<String> {
    in_use
        .iter()
        .find(|(_, file)| file.id.eq_ignore_ascii_case(id))
        .map(|(path, _)| name_of(path))
}

fn usable_snapshot(base: &Path, id: &str, timestamp: &str) -> Result<HouseholdFile, String> {
    let file = read_usable(&history_dir(base, id).join(format!("{timestamp}.yaml")))
        .map_err(|e| format!("The snapshot can't be read: {}", e.reason))?;
    if !file.id.eq_ignore_ascii_case(id) {
        return Err("The snapshot is of another household.".to_string());
    }
    Ok(file)
}

/// Puts the snapshot taken at `timestamp` in place of `file`, a household
/// file that is damaged (#242).
///
/// Snapshots are found by the file's name, which is right for every file the
/// app has named. `refuse_restore` says when that won't do. The damaged file
/// is kept in `.trash`, since a person may still be able to save something
/// from it. So is its `.bak`, which can be newer than any snapshot, and which
/// the next save would replace.
pub fn restore_unreadable(base: &Path, file: &str, timestamp: &str) -> Result<(), String> {
    let Sorted {
        in_use, unreadable, ..
    } = sort_households(base)?;
    let Some((path, why)) = unreadable.into_iter().find(|(p, _)| name_of(p) == file) else {
        return Err(format!(
            "“{file}” can be read again, or is no longer in the plans folder, so nothing \
             was restored."
        ));
    };
    if let Some(refusal) = refuse_restore(&path, &why, &in_use) {
        return Err(format!("{refusal} Nothing was restored."));
    }
    let id = stem_of(&path);
    if !snapshot_stamps(base, &id)?.iter().any(|s| s == timestamp) {
        return Err(format!(
            "There is no snapshot of “{file}” from {timestamp}."
        ));
    }
    let restored = usable_snapshot(base, &id, timestamp)?;

    let tmp = write_beside(&path, &restored)?;
    let swapped = Kept::keep(base, &path, &id).and_then(|kept| {
        fs::rename(&tmp, &path).map_err(|e| {
            kept.undo();
            format!("replacing {}: {e}", path.display())
        })
    });
    if swapped.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    swapped
}

/// A damaged file and its `.bak`, kept in `.trash` before a snapshot takes
/// the file's place.
struct Kept {
    copy: PathBuf,
    /// Where the `.bak` was, and where it is now.
    bak: Option<(PathBuf, PathBuf)>,
}

impl Kept {
    /// The damaged file is copied, and stays where it is until it is replaced
    /// in one step. Without a plan file, however briefly, an app killed there
    /// would next open as on a first launch.
    fn keep(base: &Path, path: &Path, id: &str) -> Result<Kept, String> {
        let copy = trash_path(base, id, "yaml")?;
        copy_new(path, &copy)?;
        let mut kept = Kept { copy, bak: None };
        let bak = path.with_extension("yaml.bak");
        if bak.exists() {
            let moved = trash_path(base, id, "yaml.bak").and_then(|to| {
                fs::rename(&bak, &to).map_err(|e| format!("moving {}: {e}", bak.display()))?;
                Ok(to)
            });
            match moved {
                Ok(to) => kept.bak = Some((bak, to)),
                Err(e) => {
                    kept.undo();
                    return Err(e);
                }
            }
        }
        Ok(kept)
    }

    /// The damaged file is still in its place, so the copy adds nothing.
    fn undo(self) {
        if let Some((was, now)) = self.bak {
            let _ = fs::rename(now, was);
        }
        let _ = fs::remove_file(self.copy);
    }
}

/// A free name in `.trash` for a file of household `id`, which is created if
/// it isn't there.
fn trash_path(base: &Path, id: &str, extension: &str) -> Result<PathBuf, String> {
    let dir = trash_dir(base);
    fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    loop {
        let path = dir.join(format!("{id}-{}.{extension}", iso_stamp_now()));
        if !path.exists() {
            return Ok(path);
        }
        // A stamp is only as fine as a millisecond.
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
}

/// The household holding the scenario `at` names, and the file it was read
/// from; `None` when no household in use holds it.
///
/// Without the household's id, the scenario's alone will do as long as one
/// household holds it. With two there is no telling which is meant, and to
/// guess would be to read or change someone else's plan.
fn find(base: &Path, at: &ScenarioRef) -> Result<Option<(PathBuf, HouseholdFile)>, String> {
    let mut holding: InUse = households(base)?
        .into_iter()
        .filter(|(_, file)| at.household.as_ref().is_none_or(|id| *id == file.id))
        .filter(|(_, file)| file.scenario(&at.id).is_some())
        .collect();
    if holding.len() > 1 {
        let files: Vec<String> = holding
            .iter()
            .map(|(path, _)| format!("“{}”", name_of(path)))
            .collect();
        return Err(format!(
            "More than one household has a scenario with the id “{}”, in {}, so the app can't \
             tell which one is meant. Nothing was changed.",
            at.id,
            files.join(" and ")
        ));
    }
    Ok(holding.pop())
}

/// `find`, for a scenario that is about to change: refused when the file isn't
/// the one the frontend's plan came from (#302). Every change to a household
/// file starts here and ends in `write_back`.
fn find_to_change(
    base: &Path,
    at: &ScenarioRef,
) -> Result<Option<(PathBuf, HouseholdFile)>, String> {
    let Some((path, file)) = find(base, at)? else {
        return Ok(None);
    };
    if let Some(session) = at.session {
        let present: Vec<String> = household_file_paths(base)?
            .iter()
            .map(|p| name_of(p))
            .collect();
        if let Some(why) = session.refuse(&path, &file, &present) {
            return Err(why);
        }
    }
    Ok(Some((path, file)))
}

/// `find_to_change`, where there being no such scenario is an error too.
pub(crate) fn household_of<'a>(
    base: &Path,
    at: impl Into<ScenarioRef<'a>>,
) -> Result<(PathBuf, HouseholdFile), String> {
    let at = at.into();
    find_to_change(base, &at)?.ok_or_else(|| missing(&at))
}

fn missing(at: &ScenarioRef) -> String {
    let opened_from = at
        .session
        .zip(at.household.as_ref())
        .and_then(|(session, household)| session.file_of(household));
    match opened_from {
        Some(file) => format!(
            "“{file}”, which this scenario was read from, is gone from the plans folder, can't \
             be opened, or no longer holds it. Nothing was changed."
        ),
        None => format!("no scenario {:?} in any household", at.id),
    }
}

/// Writes `file` back to where `household_of` found it.
pub(crate) fn write_back(
    at: &ScenarioRef,
    path: &Path,
    file: &HouseholdFile,
) -> Result<(), String> {
    save_household_file(path, file)?;
    if let Some(session) = at.session {
        session.wrote(path, file);
    }
    Ok(())
}

pub(crate) fn compose_scenario(file: &HouseholdFile, id: &str) -> Result<Plan, String> {
    let scenario = file
        .scenario(id)
        .ok_or_else(|| format!("household {:?} has no scenario {id:?}", file.id))?;
    compose(&file.household(), scenario).map_err(|e| e.to_string())
}

/// Identity of one stored scenario, plus the household it belongs to.
pub struct PlanSummary {
    pub id: PlanId,
    pub name: String,
    pub household_id: HouseholdId,
    pub household_name: String,
    /// The household's `sample` flag, so the switcher can label an example
    /// household's scenarios without loading each one.
    pub sample: bool,
    /// The first scenario in its household's file, which the others are
    /// compared with. File order, so no rename changes it (#267).
    pub first: bool,
}

/// Every scenario of every household, households in file order and
/// scenarios alphabetical by name within each.
pub fn list_plans(base: &Path) -> Result<Vec<PlanSummary>, String> {
    let mut summaries = Vec::new();
    for (_, file) in households(base)? {
        let mut group: Vec<PlanSummary> = file
            .scenarios
            .iter()
            .enumerate()
            .map(|(i, s)| PlanSummary {
                id: s.id.clone(),
                name: s.name.clone(),
                household_id: file.id.clone(),
                household_name: file.name.clone(),
                sample: file.sample,
                first: i == 0,
            })
            .collect();
        group.sort_by(|a, b| a.name.cmp(&b.name));
        summaries.append(&mut group);
    }
    Ok(summaries)
}

/// The household holding a scenario — the facts half, for the UI that says
/// how old the balances are (#110).
pub fn load_household<'a>(
    base: &Path,
    at: impl Into<ScenarioRef<'a>>,
) -> Result<Household, String> {
    let at = at.into();
    let (_, file) = find(base, &at)?.ok_or_else(|| missing(&at))?;
    Ok(file.household())
}

/// Loads one scenario as a `Plan`: its household's facts composed with its
/// own policy. Whichever file holds it now is the one it is read from.
pub fn load_plan<'a>(base: &Path, at: impl Into<ScenarioRef<'a>>) -> Result<Plan, String> {
    let at = at.into();
    let (path, file) = find(base, &at)?.ok_or_else(|| missing(&at))?;
    let plan = compose_scenario(&file, &at.id)?;
    if let Some(session) = at.session {
        session.read(&path, &file);
    }
    Ok(plan)
}

/// The first stored scenario that opens, or `None` when there are none.
///
/// `None` is a normal state, not a failure: it is what a fresh install looks
/// like, and what the plans directory looks like again once the user deletes
/// their last scenario. The frontend answers it with the welcome screen,
/// unless `unreadable_files` says there were files that couldn't be opened.
///
/// This used to bootstrap and persist [`engine::presets::seed_plan`] instead
/// of returning `None`, which meant a new user's first screen was a complete
/// projection for an invented household presented as their own (#103). An
/// example household is now something the user asks for by name — see
/// [`create_sample_plan`].
pub fn load_first(base: &Path) -> Result<Option<Plan>, String> {
    Ok(first_stored(base)?.map(|(_, plan)| plan))
}

/// `load_first`, with the id of the household it is in.
pub(crate) fn first_stored(base: &Path) -> Result<Option<(HouseholdId, Plan)>, String> {
    Ok(households(base)?
        .iter()
        .find_map(|(_, file)| Some((file.id.clone(), first_plan(file)?.ok()?))))
}

/// The scenario `settings.json` says was open last, with the id of its
/// household. `None` when it is gone or doesn't open.
///
/// Settings saved before #302 give the scenario's id alone. When several
/// households hold it the first is the one, because it is the only one that
/// version could open.
pub(crate) fn last_open(base: &Path, at: &ScenarioRef) -> Option<(HouseholdId, Plan)> {
    let (_, file) = households(base).ok()?.into_iter().find(|(_, file)| {
        at.household.as_ref().is_none_or(|id| *id == file.id) && file.scenario(&at.id).is_some()
    })?;
    let plan = compose_scenario(&file, &at.id).ok()?;
    Some((file.id, plan))
}

/// Writes an edited plan back into its household.
///
/// The facts go to the household — one copy, shared by every scenario — and
/// the policy to this scenario. Siblings are then filled in: any scenario
/// with no policy for an entity this save has receives a copy of this
/// scenario's, and any policy for an entity this save does *not* have is
/// pruned. So an account opened "at the federal maximum" in one scenario is
/// at the federal maximum everywhere until someone edits it, an account
/// deleted here is gone everywhere, and `compose` stays total without ever
/// inventing a retirement date.
///
/// When an account was added, removed, retyped or re-owned, the settings that
/// depend on it are then brought into line in every scenario, this one
/// included, by `engine::model::settle_accounts`. Returns what that changed.
/// The app has already done the same to the open plan, before projecting it.
///
/// `at` says which scenario of which household this is, whatever `plan.id` is.
pub fn save_plan_at<'a>(
    base: &Path,
    at: impl Into<ScenarioRef<'a>>,
    plan: &Plan,
) -> Result<AccountEffects, String> {
    let at = at.into();
    if plan.schema_version != SCHEMA_VERSION {
        return Err(format!(
            "plan schema version {} does not match supported version {}",
            plan.schema_version, SCHEMA_VERSION
        ));
    }
    if at.id.trim().is_empty() {
        return Err("plan is missing an id".to_string());
    }
    let (path, mut file) = household_of(base, &at)?;
    let stored = file.household();
    let before = AccountsBefore::from(&stored);
    let (household, mut scenario) = decompose(plan, &stored);
    scenario.id = at.id.clone();
    let mut effects = AccountEffects::default();
    let settled = settle_stored(&mut scenario, &household, &before)?;
    effects.add(&scenario.name, settled);

    for sibling in &mut file.scenarios {
        if sibling.id == scenario.id {
            continue;
        }
        fill_in(sibling, &scenario);
        let settled = settle_stored(sibling, &household, &before)?;
        effects.add(&sibling.name, settled);
    }
    let slot = file
        .scenarios
        .iter_mut()
        .find(|s| s.id == scenario.id)
        .expect("household_of found this scenario");
    *slot = scenario;

    write_back(&at, &path, &HouseholdFile::new(household, file.scenarios))?;
    Ok(effects)
}

/// `save_plan_at`, for a plan whose own id is enough to go by.
#[cfg(test)]
pub fn save_plan(base: &Path, plan: &Plan) -> Result<AccountEffects, String> {
    save_plan_at(base, &plan.id, plan)
}

/// Brings `sibling` into line with the household `saved` just described:
/// entities it has no opinion about are copied from `saved`, and entities
/// that no longer exist are dropped. Settings elsewhere in it that depend on
/// an account are `settle_stored`'s, which comes after.
pub(crate) fn fill_in(sibling: &mut Scenario, saved: &Scenario) {
    sibling.people.retain(|id, _| saved.people.contains_key(id));
    sibling
        .accounts
        .retain(|id, _| saved.accounts.contains_key(id));
    sibling
        .social_security
        .retain(|id, _| saved.social_security.contains_key(id));
    for (id, policy) in &saved.people {
        sibling.people.entry(id.clone()).or_insert(policy.clone());
    }
    for (id, policy) in &saved.accounts {
        sibling.accounts.entry(id.clone()).or_insert(policy.clone());
    }
    for (id, policy) in &saved.social_security {
        sibling
            .social_security
            .entry(id.clone())
            .or_insert(policy.clone());
    }
}

/// Builds a brand-new plan for `people` — no accounts, no income, no
/// spending. `start` is the plan's first simulated month, which the caller
/// resolves from the clock.
///
/// Returned unsaved, so the caller validates before anything is written:
/// `people` comes from the frontend, and a plan the engine would reject must
/// not reach the plans directory.
pub fn new_plan(
    name: &str,
    start: engine::model::YearMonth,
    people: Vec<engine::model::Person>,
) -> Plan {
    engine::presets::new_plan(name, start, people)
}

/// Writes a validated plan as a new household with this one scenario in it.
///
/// The household takes the plan's own name, and its own id: a household
/// created from scratch has exactly one scenario, so there is one name
/// anyone has supplied and no reason for the file to be called something
/// else. Both are editable later (#111), and every scenario branched from
/// here gets its own id.
pub fn create_plan(base: &Path, plan: Plan) -> Result<Plan, String> {
    store_new_household(base, plan)
}

/// Writes a copy of the invented example household
/// ([`engine::presets::seed_plan`]), for a user who asked to load an example
/// to look around.
///
/// The stored household keeps `sample: true`, so the UI labels it as an
/// example for as long as it exists and it is never mistaken for the user's
/// own numbers. No validation step: this plan is a compile-time constant of
/// the engine's, and `seed_plan_is_valid` already pins it.
///
/// `as_of` is the month the (invented) balances are dated, resolved from the
/// clock by the caller. `seed_plan` hard-codes January 2026 because the
/// golden file pins it; shipping that date would give anyone loading the
/// example in a later year a household whose balances are already in the
/// past (#106).
pub fn create_sample_plan(base: &Path, as_of: YearMonth) -> Result<Plan, String> {
    let mut plan = engine::presets::seed_plan();
    plan.sim_config.start = as_of;
    // Renamed on the way out rather than in `seed_plan` itself, which is the
    // engine's test fixture and whose name the golden tests pin. The name
    // matters because it is what the scenario switcher and an exported
    // report show, where the `sample` badge does not reach.
    plan.name = SAMPLE_PLAN_NAME.to_string();
    plan.sample = true;
    store_new_household(base, plan)
}

/// What a loaded example household — and its first scenario — are called on
/// disk and in the switcher.
pub const SAMPLE_PLAN_NAME: &str = "Example household";

/// Wraps `plan` in a new household under a fresh id and writes it. The
/// household and its one scenario share that id: nothing has branched yet,
/// and a file named after something other than the household it holds would
/// only be harder to find by hand.
///
/// Validation is the caller's job and must happen *before* this: once it
/// returns, the household is on disk.
fn store_new_household(base: &Path, mut plan: Plan) -> Result<Plan, String> {
    let id = generate_id(base, &plan.name);
    plan.id = id.clone();
    plan.schema_version = SCHEMA_VERSION;

    let skeleton = empty_household(id, plan.name.clone(), plan.sim_config.start);
    let (household, scenario) = decompose(&plan, &skeleton);
    let path = household_path(base, &plan.id);
    save_household_file(&path, &HouseholdFile::new(household, vec![scenario]))?;
    Ok(plan)
}

/// Branches a scenario: the same household facts, a copy of this scenario's
/// policy, a new name and a fresh id. No balances are copied, because there
/// were never two copies of them to begin with.
///
/// With `changes`, the scenario's plan with other settings, the copy takes its
/// policy from that instead. It is one write: a copy written first and changed
/// after is left behind unchanged when the change fails (#248). Only the
/// policy is taken. The household's facts stay as they are on file, and the
/// plan's own id and name are ignored. Validating it is the caller's job.
pub fn duplicate_plan_with<'a>(
    base: &Path,
    at: impl Into<ScenarioRef<'a>>,
    new_name: &str,
    changes: Option<&Plan>,
) -> Result<Plan, String> {
    let at = at.into();
    let (path, mut file) = household_of(base, &at)?;
    let household = file.household();
    let mut copy = match changes {
        Some(plan) => decompose(plan, &household).1,
        None => file
            .scenario(&at.id)
            .ok_or_else(|| format!("no scenario {:?}", at.id))?
            .clone(),
    };
    copy.id = generate_id(base, new_name);
    copy.name = new_name.to_string();
    let plan = compose(&household, &copy).map_err(|e| e.to_string())?;
    file.scenarios.push(copy);
    write_back(&at, &path, &file)?;
    Ok(plan)
}

/// `duplicate_plan_with`, for a copy with nothing changed.
#[cfg(test)]
pub fn duplicate_plan<'a>(
    base: &Path,
    at: impl Into<ScenarioRef<'a>>,
    new_name: &str,
) -> Result<Plan, String> {
    duplicate_plan_with(base, at, new_name, None)
}

/// Removes a scenario, after snapshotting the household — every time, not
/// once a session like the pre-edit snapshot. A scenario cut out of the file
/// survives only in the `.bak`, which the next save but one overwrites
/// (#240). A snapshot that can't be taken stops the delete.
///
/// When it was the household's last, the whole file moves into `.trash`
/// rather than being unlinked — the same never-actually-delete posture as the
/// storage-relocation migration in `migrate.rs`, but landing outside the
/// plans directory so deleted households don't linger among the live ones.
pub fn delete_plan<'a>(base: &Path, at: impl Into<ScenarioRef<'a>>) -> Result<(), String> {
    let at = at.into();
    let Some((path, mut file)) = find_to_change(base, &at)? else {
        return Ok(());
    };
    snapshot_file(base, &path, &file.id)?;
    // Only the first: a file edited by hand can give two scenarios one id, and
    // the first is the one that opens.
    if let Some(i) = file.scenarios.iter().position(|s| s.id == at.id) {
        file.scenarios.remove(i);
    }
    if !file.scenarios.is_empty() {
        return write_back(&at, &path, &file);
    }

    let dest = trash_path(base, &file.id, "yaml")?;
    fs::rename(&path, &dest).map_err(|e| format!("removing {}: {e}", path.display()))
}

/// Copies a household's current on-disk file into its bounded snapshot
/// history, timestamped to now, then prunes down to
/// `MAX_SNAPSHOTS_PER_HOUSEHOLD`, oldest first. `path` is the file household
/// `household_id` was read from.
pub(crate) fn snapshot_file(base: &Path, path: &Path, household_id: &str) -> Result<(), String> {
    let dir = history_dir(base, household_id);
    fs::create_dir_all(&dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    // A stamp is only as fine as a millisecond: wait one out rather than
    // replace the snapshot that has it.
    let mut dest = dir.join(format!("{}.yaml", iso_stamp_now()));
    while dest.exists() {
        std::thread::sleep(std::time::Duration::from_millis(1));
        dest = dir.join(format!("{}.yaml", iso_stamp_now()));
    }
    fs::copy(path, &dest).map_err(|e| format!("snapshotting {}: {e}", path.display()))?;
    prune_history(&dir, &dest)
}

/// `snapshot_file` for the household holding a scenario; a no-op if there is
/// none on disk.
#[cfg(test)]
pub fn snapshot_plan(base: &Path, scenario_id: &str) -> Result<(), String> {
    match find_to_change(base, &scenario_id.into())? {
        Some((path, file)) => snapshot_file(base, &path, &file.id),
        None => Ok(()),
    }
}

/// Removes the oldest snapshots past the cap, by name. `taken`, the one just
/// written, counts towards the cap but is never removed, whatever its name
/// sorts after.
fn prune_history(dir: &Path, taken: &Path) -> Result<(), String> {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| format!("reading {}: {e}", dir.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("yaml") && p != taken)
        .collect();
    entries.sort();
    while entries.len() >= MAX_SNAPSHOTS_PER_HOUSEHOLD {
        let oldest = entries.remove(0);
        fs::remove_file(&oldest).map_err(|e| format!("pruning {}: {e}", oldest.display()))?;
    }
    Ok(())
}

/// The snapshot timestamps of the household holding a scenario, newest first.
pub fn list_snapshots<'a>(
    base: &Path,
    at: impl Into<ScenarioRef<'a>>,
) -> Result<Vec<String>, String> {
    match find(base, &at.into()) {
        Ok(Some((_, file))) => snapshot_stamps(base, &file.id),
        _ => Ok(Vec::new()),
    }
}

/// The stem of each `<timestamp>.yaml` file in a household's history folder,
/// newest first.
fn snapshot_stamps(base: &Path, household_id: &str) -> Result<Vec<String>, String> {
    let files = yaml_files(&history_dir(base, household_id))?;
    Ok(files.iter().rev().map(|p| stem_of(p)).collect())
}

/// Restores a **household** to how it looked at `timestamp` — its balances
/// and every one of its scenarios together, since that is what one file
/// holds. Snapshots the current state first, into the same bounded history,
/// so restoring is itself undoable.
///
/// Returns the scenario the caller was on, or the restored household's first
/// if that scenario did not exist yet at `timestamp`.
pub fn restore_snapshot<'a>(
    base: &Path,
    at: impl Into<ScenarioRef<'a>>,
    timestamp: &str,
) -> Result<Plan, String> {
    let at = at.into();
    let (path, current) = household_of(base, &at)?;
    let snapshot_path = history_dir(base, &current.id).join(format!("{timestamp}.yaml"));
    let restored = load_household_file(&snapshot_path)?;
    snapshot_file(base, &path, &current.id)?;
    write_back(&at, &path, &restored)?;

    let id = match restored.scenario(&at.id) {
        Some(_) => at.id,
        None => restored
            .scenarios
            .first()
            .map(|s| s.id.clone())
            .ok_or_else(|| "snapshot holds no scenarios".to_string())?,
    };
    compose_scenario(&restored, &id)
}

/// Copies `from` to `to`, failing if anything is already there: the check and
/// the create are one step, so an existing file is never opened for writing.
/// A copy that fails partway is removed rather than left looking complete.
pub(crate) fn copy_new(from: &Path, to: &Path) -> Result<(), String> {
    let failed = |e: std::io::Error| format!("copying {} to {}: {e}", from.display(), to.display());
    let mut source = fs::File::open(from).map_err(failed)?;
    let mut dest = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(to)
        .map_err(failed)?;
    if let Err(e) = std::io::copy(&mut source, &mut dest) {
        drop(dest);
        let _ = fs::remove_file(to);
        return Err(failed(e));
    }
    // When it was last written goes with it, where the disk allows: that is
    // what decides between two files holding one household (`claim_on`).
    if let Ok(modified) = source.metadata().and_then(|m| m.modified()) {
        let _ = dest.set_modified(modified);
    }
    Ok(())
}

fn copy_dir_recursive(from: &Path, to: &Path) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| format!("creating {}: {e}", to.display()))?;
    for entry in fs::read_dir(from).map_err(|e| format!("reading {}: {e}", from.display()))? {
        let path = entry.map_err(|e| e.to_string())?.path();
        let dest = to.join(path.file_name().unwrap_or_default());
        if path.is_dir() {
            copy_dir_recursive(&path, &dest)?;
        } else {
            fs::copy(&path, &dest).map_err(|e| format!("copying {}: {e}", path.display()))?;
        }
    }
    Ok(())
}

/// Writes a timestamped copy of the whole plans directory (snapshot history
/// and trash included) and the tax figures into `dest_parent`. This is the
/// off-machine backup story: point it at an external drive or a sync folder,
/// by explicit user action — the app never syncs anything on its own. Returns
/// the created folder's path.
///
/// The folder is laid out as a storage folder, `plans/` with the tax figures
/// beside it, so that choosing it under "Change location…" opens it (#300).
///
/// It has the backup's name only once everything is in it. Until then it is
/// "… (unfinished)" and holds `UNFINISHED_MARKER`, which is what it keeps if
/// the app is killed or the drive goes. An export that fails removes it.
pub fn export_plans(base: &Path, dest_parent: &Path) -> Result<PathBuf, String> {
    export_discarding(base, dest_parent, discard_unfinished)
}

/// In a backup from before the first file is copied until the last one is.
/// Folders get renamed, so `change_storage_dir` goes by this and not by the
/// folder's name.
pub(crate) const UNFINISHED_MARKER: &str = "UNFINISHED BACKUP.txt";

const UNFINISHED_NOTE: &str = "This backup was not finished, so plans or their history may be \
missing from it.\nExport again rather than restoring from this folder.\n";

/// `export_plans`, with what removes a failed export left to the caller, for
/// a test to stand in one that can't.
pub(crate) fn export_discarding(
    base: &Path,
    dest_parent: &Path,
    discard: impl FnOnce(&Path),
) -> Result<PathBuf, String> {
    let name = format!("Retirement Planner Backup {}", iso_stamp_now());
    let dest = dest_parent.join(&name);
    let unfinished = dest_parent.join(format!("{name} (unfinished)"));
    // Not `create_dir_all`: only a folder made here may be removed.
    fs::create_dir(&unfinished).map_err(|e| format!("creating {}: {e}", unfinished.display()))?;

    let marker = unfinished.join(UNFINISHED_MARKER);
    let mark = || {
        fs::write(&marker, UNFINISHED_NOTE)
            .map_err(|e| format!("writing {}: {e}", marker.display()))
    };
    let written = mark()
        .and_then(|()| copy_dir_recursive(&plans_dir(base), &plans_dir(&unfinished)))
        .and_then(|()| tax_figures::copy(base, &unfinished))
        .and_then(|_| {
            fs::remove_file(&marker).map_err(|e| format!("removing {}: {e}", marker.display()))
        })
        .and_then(|()| {
            fs::rename(&unfinished, &dest)
                .map_err(|e| format!("renaming {}: {e}", unfinished.display()))
        });
    let Err(e) = written else {
        return Ok(dest);
    };

    // Back again, in case it was the renaming that failed.
    let _ = mark();
    discard(&unfinished);
    // A drive that has gone takes the folder out of sight, not off the drive.
    let removed = dest_parent.exists()
        && matches!(fs::symlink_metadata(&unfinished), Err(e) if e.kind() == ErrorKind::NotFound);
    Err(if removed {
        format!("The backup wasn't finished, and nothing was left behind: {e}")
    } else {
        format!(
            "The backup wasn't finished: {e}. Don't restore from what is left of it, in {}.",
            unfinished.display()
        )
    })
}

/// Removes an export that stopped partway, as far as that can be done. The
/// marker goes last, so whatever stays is still refused.
fn discard_unfinished(dir: &Path) {
    let gone = |removed: std::io::Result<()>| match removed {
        Ok(()) => true,
        Err(e) => e.kind() == ErrorKind::NotFound,
    };
    if gone(fs::remove_dir_all(plans_dir(dir))) && gone(fs::remove_file(tax_figures::path(dir))) {
        let _ = fs::remove_dir_all(dir);
    }
}

/// One-shot-per-launch tidy of the plans directory: relocates any leftover
/// `<id>.yaml.deleted` files (from the pre-#19 `delete_plan`) into `.trash`,
/// along with `.bak` files whose `.yaml` no longer exists. Those used to be
/// deleted, but one may be all that is left of a plan, and the folder may be
/// one the user has only just picked (#242). Safe to call on every startup —
/// a no-op once the directory is already tidy.
pub fn cleanup(base: &Path) -> Result<(), String> {
    let dir = plans_dir(base);
    if !dir.exists() {
        return Ok(());
    }
    let entries: Vec<PathBuf> = fs::read_dir(&dir)
        .map_err(|e| format!("reading {}: {e}", dir.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .collect();

    for path in &entries {
        if path.extension().and_then(|e| e.to_str()) != Some("deleted") {
            continue;
        }
        // "<id>.yaml.deleted" -> file_stem "<id>.yaml" -> strip ".yaml" -> id.
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("plan.yaml");
        let id = stem.strip_suffix(".yaml").unwrap_or(stem);
        let dest = trash_path(base, id, "yaml")?;
        fs::rename(path, &dest).map_err(|e| format!("moving {}: {e}", path.display()))?;
    }

    for path in &entries {
        if path.extension().and_then(|e| e.to_str()) != Some("bak") {
            continue;
        }
        let yaml = path.with_extension("");
        if !yaml.exists() {
            // Tidying is no reason to keep the app from opening: one that
            // can't be moved stays where it is.
            if let Ok(dest) = trash_path(base, &stem_of(&yaml), "yaml.bak") {
                let _ = fs::rename(path, &dest);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use engine::model::{
        ContributionRule, DrawdownPhase, DrawdownPolicy, PhaseRule, PhaseStart, StreamBoundary,
        YearMonth,
    };

    use super::*;
    use crate::opened::{key, Session};

    struct TempBase(PathBuf);

    impl TempBase {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "retirement-storage-test-{tag}-{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            TempBase(dir)
        }
    }

    impl Drop for TempBase {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Puts the example household on disk and returns the plan for its one
    /// scenario — what `load_or_bootstrap` used to do implicitly, before a
    /// fresh install stopped inventing one (#103). Tests below use it only
    /// to have *a* household to act on.
    fn seed(base: &Path) -> Plan {
        create_plan(base, engine::presets::seed_plan()).unwrap()
    }

    fn account<'a>(plan: &'a Plan, id: &str) -> &'a engine::model::Account {
        plan.accounts
            .iter()
            .find(|a| a.id == id)
            .expect("the seed plan has this account")
    }

    #[test]
    fn a_fresh_install_has_no_plan() {
        let base = TempBase::new("fresh");
        assert!(
            load_first(&base.0).unwrap().is_none(),
            "a fresh install must not invent a household (#103)"
        );
        assert!(list_plans(&base.0).unwrap().is_empty());
        // And reading it did not create one as a side effect.
        assert!(!plans_dir(&base.0).exists());
    }

    #[test]
    fn load_first_roundtrips_a_stored_plan() {
        let base = TempBase::new("roundtrip");
        let plan = seed(&base.0);
        let loaded = load_first(&base.0).unwrap().expect("a plan is stored");
        assert_eq!(loaded.name, "Base plan");
        assert_eq!(loaded.id, "base-plan");
        let summaries = list_plans(&base.0).unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].id, "base-plan");
        assert_eq!(summaries[0].name, "Base plan");
        assert_eq!(summaries[0].household_id, "base-plan");
        assert_eq!(summaries[0].household_name, "Base plan");

        let mut edited = plan.clone();
        // Deliberately not a default: a value the seeded plan already holds
        // would let this pass against a file that was never written.
        edited.assumptions.inflation = 0.035;
        save_plan(&base.0, &edited).unwrap();

        let reloaded = load_first(&base.0).unwrap().expect("a plan is stored");
        assert_eq!(reloaded.assumptions.inflation, 0.035);
        // Previous version preserved as .bak.
        assert!(plans_dir(&base.0).join("base-plan.yaml.bak").exists());
    }

    /// A phase starting on a calendar date, not plan start or someone's
    /// 59½, nests one enum inside another: `PhaseStart::Boundary` holding a
    /// non-unit `StreamBoundary::Date`. `serde_yaml_ng` cannot serialize
    /// that directly — see `to_yaml`'s doc comment — so this pins the
    /// workaround against the shape that broke it.
    #[test]
    fn a_phase_starting_on_a_date_saves_and_reloads() {
        let base = TempBase::new("nested-enum-boundary");
        let mut plan = seed(&base.0);
        plan.assumptions.drawdown = DrawdownPolicy::Phased(vec![
            DrawdownPhase {
                id: "first".to_string(),
                name: "First".to_string(),
                start: PhaseStart::Boundary(StreamBoundary::PlanStart),
                rule: PhaseRule::Stack,
                stack: vec![],
            },
            DrawdownPhase {
                id: "second".to_string(),
                name: "Second".to_string(),
                start: PhaseStart::Boundary(StreamBoundary::Date(YearMonth::new(2041, 1))),
                rule: PhaseRule::Stack,
                stack: vec![],
            },
        ]);
        save_plan(&base.0, &plan).unwrap();

        let reloaded = load_plan(&base.0, &plan.id).unwrap();
        assert_eq!(reloaded.assumptions.drawdown, plan.assumptions.drawdown);
    }

    /// A MAGI-target phase is a struct variant in a phase, not an enum in
    /// an enum, so it saves the ordinary way — `!MagiTarget` on disk, no
    /// fallback — and reloads as it was.
    #[test]
    fn a_magi_target_phase_saves_directly_and_reloads() {
        let base = TempBase::new("magi-target-phase");
        let mut plan = seed(&base.0);
        plan.assumptions.drawdown = DrawdownPolicy::Phased(vec![DrawdownPhase {
            id: "aca".to_string(),
            name: "Keep MAGI down".to_string(),
            start: PhaseStart::Boundary(StreamBoundary::PlanStart),
            rule: PhaseRule::MagiTarget { target: 80_000.0 },
            stack: vec![],
        }]);
        save_plan(&base.0, &plan).unwrap();

        let paths = household_file_paths(&base.0).unwrap();
        let written = fs::read_to_string(&paths[0]).unwrap();
        assert!(written.contains("rule: !MagiTarget"), "{written}");
        let reloaded = load_plan(&base.0, &plan.id).unwrap();
        assert_eq!(reloaded.assumptions.drawdown, plan.assumptions.drawdown);
    }

    /// The point of the whole split: seven accounts and four scenarios are
    /// seven balances, not twenty-eight, and correcting one corrects it
    /// everywhere.
    #[test]
    fn a_balance_is_written_once_and_shared_by_every_scenario() {
        let base = TempBase::new("shared-balances");
        let plan = seed(&base.0);
        duplicate_plan(&base.0, &plan.id, "Retire early").unwrap();
        duplicate_plan(&base.0, &plan.id, "Claim at 62").unwrap();
        assert_eq!(
            household_file_paths(&base.0).unwrap().len(),
            1,
            "three scenarios of one household are one file"
        );

        let mut edited = plan.clone();
        edited
            .accounts
            .iter_mut()
            .find(|a| a.id == "alex-401k")
            .unwrap()
            .balance = 411_000.0;
        save_plan(&base.0, &edited).unwrap();

        for summary in list_plans(&base.0).unwrap() {
            let sibling = load_plan(&base.0, &summary.id).unwrap();
            assert_eq!(
                account(&sibling, "alex-401k").balance,
                411_000.0,
                "scenario {:?} still carries a stale copy",
                summary.id
            );
        }
    }

    /// Policy is the half that does vary: editing a retirement date in one
    /// scenario must not reach the others.
    #[test]
    fn policy_stays_in_the_scenario_that_changed_it() {
        let base = TempBase::new("policy-isolated");
        let plan = seed(&base.0);
        let branch = duplicate_plan(&base.0, &plan.id, "Retire early").unwrap();

        let mut edited = branch.clone();
        edited.people[0].retirement = YearMonth::new(2035, 4);
        save_plan(&base.0, &edited).unwrap();

        assert_eq!(
            load_plan(&base.0, &branch.id).unwrap().people[0].retirement,
            YearMonth::new(2035, 4)
        );
        assert_eq!(
            load_plan(&base.0, &plan.id).unwrap().people[0].retirement,
            plan.people[0].retirement,
            "the base scenario kept its own retirement date"
        );
    }

    /// A new account opened in one scenario is a household fact, so it
    /// appears in the siblings — and, having no policy of its own there
    /// yet, at the policy it was opened with rather than at some default
    /// nobody chose.
    #[test]
    fn a_new_account_fills_in_across_siblings_with_the_policy_it_was_opened_at() {
        let base = TempBase::new("fill-in");
        let plan = seed(&base.0);
        let sibling = duplicate_plan(&base.0, &plan.id, "Retire early").unwrap();

        let mut edited = plan.clone();
        let mut opened = account(&plan, "jordan-roth").clone();
        opened.id = "alex-roth-ira".to_string();
        opened.name = "Alex Roth IRA".to_string();
        opened.balance = 4_000.0;
        opened.contributions[0].rule = ContributionRule::FederalMaximum;
        edited.accounts.push(opened);
        save_plan(&base.0, &edited).unwrap();

        let reloaded = load_plan(&base.0, &sibling.id).unwrap();
        let filled = account(&reloaded, "alex-roth-ira");
        assert_eq!(filled.balance, 4_000.0);
        assert_eq!(
            filled.contributions[0].rule,
            ContributionRule::FederalMaximum
        );
    }

    /// The other half of fill-in: an account deleted in one scenario is
    /// pruned from every sibling's policy, so `compose` never has to skip
    /// an entity it has no facts for.
    #[test]
    fn a_deleted_account_is_pruned_from_every_sibling() {
        let base = TempBase::new("prune");
        let plan = seed(&base.0);
        let sibling = duplicate_plan(&base.0, &plan.id, "Retire early").unwrap();

        let mut edited = plan.clone();
        edited.accounts.retain(|a| a.id != "jordan-roth");
        save_plan(&base.0, &edited).unwrap();

        let reloaded = load_plan(&base.0, &sibling.id).unwrap();
        assert!(reloaded.accounts.iter().all(|a| a.id != "jordan-roth"));

        let (_, file) = household_of(&base.0, &sibling.id).unwrap();
        for scenario in &file.scenarios {
            assert!(
                !scenario.accounts.contains_key("jordan-roth"),
                "scenario {:?} kept policy for an account that no longer exists",
                scenario.id
            );
        }
    }

    /// A sibling whose employer formula named the deleted account as where
    /// its money goes is left on the automatic rule, not pointing at an
    /// account that no longer exists (#175).
    #[test]
    fn a_deleted_deposit_account_is_forgotten_by_every_sibling() {
        let base = TempBase::new("prune-deposit");
        let mut plan = seed(&base.0);
        let mut employer_contract = account(&plan, "alex-401k").clone();
        employer_contract.id = "alex-employer".to_string();
        employer_contract.name = "Alex employer contract".to_string();
        plan.accounts.push(employer_contract);
        plan.accounts
            .iter_mut()
            .find(|a| a.id == "alex-401k")
            .unwrap()
            .employer_match = Some(engine::model::EmployerMatch {
            nonelective_percent: 0.05,
            tiers: vec![],
            destination: engine::model::MatchDestination::PreTax,
            deposit_into: Some("alex-employer".to_string()),
        });
        save_plan(&base.0, &plan).unwrap();
        let sibling = duplicate_plan(&base.0, &plan.id, "Retire early").unwrap();

        // The editor clears the reference in the scenario it deletes from.
        let mut edited = plan.clone();
        edited.accounts.retain(|a| a.id != "alex-employer");
        let employer = edited
            .accounts
            .iter_mut()
            .find(|a| a.id == "alex-401k")
            .unwrap();
        employer.employer_match.as_mut().unwrap().deposit_into = None;
        save_plan(&base.0, &edited).unwrap();

        let reloaded = load_plan(&base.0, &sibling.id).unwrap();
        let employer = account(&reloaded, "alex-401k")
            .employer_match
            .as_ref()
            .expect("the formula itself survives");
        assert_eq!(employer.deposit_into, None);
        assert_eq!(reloaded.validate(), vec![]);
    }

    /// The as-of month is one date for the household, so a scenario cannot
    /// hold its own.
    #[test]
    fn every_scenario_starts_on_the_households_as_of_month() {
        let base = TempBase::new("as-of");
        let plan = seed(&base.0);
        let sibling = duplicate_plan(&base.0, &plan.id, "Retire early").unwrap();

        let mut edited = plan.clone();
        edited.sim_config.start = YearMonth::new(2027, 9);
        save_plan(&base.0, &edited).unwrap();

        assert_eq!(
            load_plan(&base.0, &sibling.id).unwrap().sim_config.start,
            YearMonth::new(2027, 9)
        );
        assert_eq!(
            load_household(&base.0, &sibling.id).unwrap().as_of,
            YearMonth::new(2027, 9)
        );
    }

    #[test]
    fn balances_are_stored_as_dated_observations() {
        let base = TempBase::new("observations");
        let plan = seed(&base.0);
        let household = load_household(&base.0, &plan.id).unwrap();
        let stored = household
            .accounts
            .iter()
            .find(|a| a.id == "alex-401k")
            .unwrap();
        assert_eq!(stored.observations.len(), 1);
        assert_eq!(stored.current().unwrap().as_of, plan.sim_config.start);
        assert_eq!(
            stored.current().unwrap().balance,
            account(&plan, "alex-401k").balance
        );
    }

    #[test]
    fn deleting_the_last_plan_returns_to_having_none() {
        let base = TempBase::new("delete-last");
        seed(&base.0);
        delete_plan(&base.0, "base-plan").unwrap();
        assert!(
            load_first(&base.0).unwrap().is_none(),
            "deleting the last plan leaves none, rather than resurrecting one"
        );
    }

    #[test]
    fn create_plan_writes_a_household_and_nothing_else() {
        let base = TempBase::new("create");
        let people = vec![engine::model::Person {
            id: "sam".to_string(),
            name: "Sam".to_string(),
            birth: YearMonth::new(1990, 4),
            retirement: YearMonth::new(2055, 4),
            life_expectancy_age: 95,
        }];
        let plan = create_plan(
            &base.0,
            new_plan("My plan", YearMonth::new(2026, 1), people),
        )
        .unwrap();

        assert_eq!(plan.id, "my-plan");
        assert!(!plan.sample, "the user's own plan is not an example");
        assert_eq!(plan.people.len(), 1);
        assert!(plan.accounts.is_empty(), "no invented accounts");
        assert!(plan.streams.is_empty(), "no invented income or spending");
        assert!(plan.social_security.is_empty());
        assert!(plan.validate().is_empty(), "and it is savable as-is");

        // Persisted, not just returned.
        assert_eq!(load_plan(&base.0, "my-plan").unwrap().name, "My plan");
        let household = load_household(&base.0, "my-plan").unwrap();
        assert_eq!(household.name, "My plan");
        assert!(!household.sample);
        assert_eq!(household.as_of, YearMonth::new(2026, 1));
    }

    #[test]
    fn new_plan_writes_nothing_so_it_can_be_validated_first() {
        let base = TempBase::new("new-unsaved");
        // A person the engine rejects: retirement before birth. The command
        // layer validates between `new_plan` and `create_plan`, so this must
        // never reach the plans directory — a plan that fails validation
        // would fail to load on every launch after it.
        let people = vec![engine::model::Person {
            id: "sam".to_string(),
            name: "Sam".to_string(),
            birth: YearMonth::new(1990, 4),
            retirement: YearMonth::new(1980, 4),
            life_expectancy_age: 95,
        }];
        let plan = new_plan("Backwards", YearMonth::new(2026, 1), people);

        assert!(
            !plan.validate().is_empty(),
            "the caller has something to reject"
        );
        assert!(list_plans(&base.0).unwrap().is_empty());
        assert!(
            !plans_dir(&base.0).exists(),
            "building a plan touched no files"
        );
    }

    #[test]
    fn create_sample_plan_names_itself_an_example_and_says_so_in_the_file() {
        let base = TempBase::new("sample");
        let as_of = YearMonth::new(2031, 9);
        let plan = create_sample_plan(&base.0, as_of).unwrap();
        assert_eq!(plan.name, SAMPLE_PLAN_NAME);
        assert!(plan.sample);
        // The example is dated from the day it was loaded, not from
        // whichever January `seed_plan` was written against (#106).
        assert_eq!(plan.sim_config.start, as_of);
        // The flag survives the round trip, so the badge outlives this session.
        let reloaded = load_plan(&base.0, &plan.id).unwrap();
        assert!(reloaded.sample);
        assert_eq!(reloaded.name, SAMPLE_PLAN_NAME);
        // It is a fact about the household, and the switcher reads it from
        // the summary rather than loading every scenario.
        assert!(list_plans(&base.0).unwrap()[0].sample);
    }

    /// Two examples loaded in a row are two households, not one file
    /// overwriting the other.
    #[test]
    fn loading_the_example_twice_makes_two_households() {
        let base = TempBase::new("sample-twice");
        let first = create_sample_plan(&base.0, YearMonth::new(2026, 1)).unwrap();
        let second = create_sample_plan(&base.0, YearMonth::new(2026, 1)).unwrap();
        assert_ne!(first.id, second.id);
        assert_eq!(household_file_paths(&base.0).unwrap().len(), 2);
        assert_eq!(list_plans(&base.0).unwrap().len(), 2);
    }

    #[test]
    fn a_scenario_branched_off_the_example_is_still_the_example() {
        let base = TempBase::new("sample-duplicate");
        let sample = create_sample_plan(&base.0, YearMonth::new(2026, 1)).unwrap();
        let copy = duplicate_plan(&base.0, &sample.id, "What if we move").unwrap();
        assert!(
            copy.sample,
            "a copy of invented balances is still invented balances"
        );
    }

    #[test]
    fn rejects_unknown_schema_version() {
        let base = TempBase::new("schema");
        let mut plan = seed(&base.0);
        plan.schema_version = 999;
        assert!(save_plan(&base.0, &plan).is_err());

        let path = household_path(&base.0, "base-plan");
        let mangled = fs::read_to_string(&path)
            .unwrap()
            .replace("schema_version: 2", "schema_version: 999");
        fs::write(&path, mangled).unwrap();
        assert!(load_household_file(&path).is_err());
    }

    /// Rewrites a current household file into the shape a pre-#129 build
    /// wrote it: each per-strategy block replaced by the four-class table it
    /// replaced, at the same indentation.
    ///
    /// Line-based rather than a string match on today's default figures,
    /// because a match on those would stop matching the moment the defaults
    /// move — turning the test below into a no-op that still passes.
    fn to_pre_129(current: &str) -> String {
        const RETURNS: [(&str, &str); 4] = [
            ("UsEquity", "0.08"),
            ("IntlEquity", "0.075"),
            ("GlobalEquity", "0.078"),
            ("UsBonds", "0.04"),
        ];
        const VOLATILITY: [(&str, &str); 4] = [
            ("UsEquity", "0.18"),
            ("IntlEquity", "0.2"),
            ("GlobalEquity", "0.17"),
            ("UsBonds", "0.06"),
        ];

        let mut out = String::new();
        let mut dropping = false;
        for line in current.lines() {
            let body = line.trim_start();
            let indent = &line[..line.len() - body.len()];
            let legacy = match body.split(':').next() {
                Some("strategy_returns") => Some(("asset_returns", RETURNS)),
                Some("strategy_volatility") => Some(("asset_volatility", VOLATILITY)),
                _ => None,
            };
            if let Some((key, table)) = legacy {
                out.push_str(&format!("{indent}{key}:\n"));
                for (class, rate) in table {
                    out.push_str(&format!("{indent}  {class}: {rate}\n"));
                }
                dropping = true;
                continue;
            }
            // The three rate lines belonging to the block just replaced.
            if dropping {
                if matches!(
                    body.split(':').next(),
                    Some(
                        "very_aggressive"
                            | "aggressive"
                            | "moderate"
                            | "conservative"
                            | "very_conservative"
                    )
                ) {
                    continue;
                }
                dropping = false;
            }
            out.push_str(line);
            out.push('\n');
        }
        out
    }

    /// Every plan file already on disk predates #129: it carries four
    /// per-asset-class returns and, for a savings account, a `Cash`
    /// allocation — neither of which the schema still has. They must load
    /// anyway, because the version bump was deliberately avoided:
    /// `load_household_file` is also the reader for `.history/` snapshots and
    /// `.refreshes/`, so bumping would have made every one of those
    /// unreadable rather than just needing a migration pass.
    #[test]
    fn a_pre_129_household_file_loads_with_blended_strategy_returns() {
        let base = TempBase::new("legacy-asset-classes");
        seed(&base.0);

        let path = household_path(&base.0, "base-plan");
        let current = fs::read_to_string(&path).unwrap();
        let legacy = to_pre_129(&current).replace("allocation: Moderate", "allocation: !Cash 0.02");
        assert!(
            legacy.contains("asset_returns:")
                && !legacy.contains("strategy_returns:")
                && legacy.contains("!Cash"),
            "the rewrite matched nothing — this test would prove nothing"
        );
        fs::write(&path, legacy).unwrap();

        let plan = load_first(&base.0)
            .expect("a pre-#129 file still parses")
            .expect("a plan is stored");

        // Each strategy loads as the weighted average `grow` computed from
        // those four classes every period, so the deterministic projection
        // does not move: 0.6(8%) + 0.3(7.5%) + 0.1(4%), and so on.
        let close = |actual: f64, expected: f64| {
            assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
        };
        close(plan.assumptions.strategy_returns.aggressive, 0.0745);
        close(plan.assumptions.strategy_returns.moderate, 0.06675);
        close(plan.assumptions.strategy_returns.conservative, 0.059);

        // Volatility is deliberately not carried forward — blending the old
        // table would reproduce the too-narrow fan #129 exists to correct.
        assert_eq!(
            plan.assumptions.strategy_volatility,
            engine::presets::default_strategy_volatility()
        );

        // And the legacy `Cash` rate survives as a fixed rate, unchanged.
        assert!(
            plan.accounts
                .iter()
                .any(|a| a.allocation == engine::model::AllocationRef::FixedRate(0.02)),
            "expected a migrated fixed rate, got {:?}",
            plan.accounts
                .iter()
                .map(|a| a.allocation)
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn rejects_plan_without_id() {
        let base = TempBase::new("no-id");
        let mut plan = seed(&base.0);
        plan.id = String::new();
        assert!(save_plan(&base.0, &plan).is_err());
    }

    /// Saving a plan whose scenario is not in any household is an error
    /// rather than a silently created file: the id came from somewhere, and
    /// writing a second copy of the household under it is how balances
    /// diverged in the first place.
    #[test]
    fn rejects_a_plan_belonging_to_no_household() {
        let base = TempBase::new("orphan");
        let mut plan = seed(&base.0);
        plan.id = "not-a-scenario".to_string();
        assert!(save_plan(&base.0, &plan).is_err());
    }

    #[test]
    fn slugify_sanitizes_names() {
        assert_eq!(slugify("Base plan"), "base-plan");
        assert_eq!(slugify("  Retire Early!! (v2)  "), "retire-early-v2");
        assert_eq!(slugify("///"), "plan");
    }

    #[test]
    fn person_ids_are_the_slug_of_each_name() {
        assert_eq!(person_ids(&["Alex"]), ["alex"]);
        assert_eq!(person_ids(&["Alex", "Jordan Lee"]), ["alex", "jordan-lee"]);
    }

    #[test]
    fn person_ids_fall_back_to_position_for_a_repeated_name() {
        // The second Alex is the second person, so `person-2`; the first
        // keeps the readable slug.
        assert_eq!(person_ids(&["Alex", "Alex"]), ["alex", "person-2"]);
        // The slug is compared, not the name: these are the same one.
        assert_eq!(person_ids(&["Alex", "ALEX!"]), ["alex", "person-2"]);
        assert_eq!(
            person_ids(&["Sam", "Alex", "Sam", "Alex"]),
            ["sam", "alex", "person-3", "person-4"]
        );
    }

    #[test]
    fn person_ids_fall_back_to_position_for_a_name_with_no_letters() {
        // `slugify` gives such a name the placeholder "plan", which would be
        // a poor id for a person.
        assert_eq!(person_ids(&["???"]), ["person-1"]);
        assert_eq!(
            person_ids(&["Alex", "!!!", "   "]),
            ["alex", "person-2", "person-3"]
        );
    }

    #[test]
    fn duplicate_plan_gets_new_id_and_name_inside_the_same_household() {
        let base = TempBase::new("duplicate");
        seed(&base.0);

        let copy = duplicate_plan(&base.0, "base-plan", "Sell the home").unwrap();
        assert_eq!(copy.name, "Sell the home");
        assert_eq!(copy.id, "sell-the-home");
        assert_ne!(copy.id, "base-plan");

        // Original scenario is untouched.
        let original = load_plan(&base.0, "base-plan").unwrap();
        assert_eq!(original.name, "Base plan");

        let summaries = list_plans(&base.0).unwrap();
        assert_eq!(summaries.len(), 2);
        assert!(summaries.iter().all(|s| s.household_id == "base-plan"));
        assert_eq!(
            household_file_paths(&base.0).unwrap().len(),
            1,
            "branching a scenario writes no second file"
        );
    }

    #[test]
    fn duplicate_plan_disambiguates_colliding_slug() {
        let base = TempBase::new("duplicate-collision");
        seed(&base.0);

        // Duplicating under a name that slugifies to an existing id must not
        // collide with (and overwrite) that scenario.
        let copy = duplicate_plan(&base.0, "base-plan", "Base plan").unwrap();
        assert_ne!(copy.id, "base-plan");
        assert!(copy.id.starts_with("base-plan-"));

        let original = load_plan(&base.0, "base-plan").unwrap();
        assert_eq!(original.name, "Base plan");
    }

    #[test]
    fn a_duplicate_with_changes_takes_the_policy_and_leaves_the_rest() {
        let base = TempBase::new("duplicate-changes");
        seed(&base.0);
        let path = household_path(&base.0, "base-plan");
        let before = load_household_file(&path).unwrap();
        let original = load_plan(&base.0, "base-plan").unwrap();

        let mut changes = original.clone();
        changes.assumptions.inflation = 0.05;
        // A fact about the household, which a new scenario has no say in.
        changes.accounts[0].balance += 1_000.0;
        let copy = duplicate_plan_with(&base.0, "base-plan", "Hotter", Some(&changes)).unwrap();

        assert_eq!((copy.id.as_str(), copy.name.as_str()), ("hotter", "Hotter"));
        assert_eq!(copy.assumptions.inflation, 0.05);
        assert_eq!(copy.accounts[0].balance, original.accounts[0].balance);
        assert_eq!(
            format!("{:?}", load_plan(&base.0, "hotter").unwrap()),
            format!("{copy:?}")
        );
        let mut after = load_household_file(&path).unwrap();
        after.scenarios.pop();
        assert_eq!(format!("{after:?}"), format!("{before:?}"));
    }

    #[test]
    fn a_duplicate_that_cannot_be_written_as_asked_writes_nothing() {
        let base = TempBase::new("duplicate-refused");
        seed(&base.0);
        let path = household_path(&base.0, "base-plan");
        let before = fs::read(&path).unwrap();

        // Says nothing about one of the household's accounts.
        let mut changes = load_plan(&base.0, "base-plan").unwrap();
        changes.accounts.remove(0);
        duplicate_plan_with(&base.0, "base-plan", "Refused", Some(&changes)).unwrap_err();

        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn deleting_one_of_several_scenarios_keeps_the_household() {
        let base = TempBase::new("delete-one");
        seed(&base.0);
        let copy = duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();

        delete_plan(&base.0, &copy.id).unwrap();

        let summaries = list_plans(&base.0).unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].id, "base-plan");
        assert!(household_path(&base.0, "base-plan").exists());
        assert!(!trash_dir(&base.0).exists(), "nothing was thrown away");
    }

    #[test]
    fn deleting_the_last_scenario_moves_the_household_to_trash() {
        let base = TempBase::new("delete");
        seed(&base.0);

        delete_plan(&base.0, "base-plan").unwrap();
        assert!(list_plans(&base.0).unwrap().is_empty());
        assert!(!household_path(&base.0, "base-plan").exists());
        // It landed in .trash instead, timestamp-suffixed.
        let trash: Vec<_> = fs::read_dir(trash_dir(&base.0)).unwrap().collect();
        assert_eq!(trash.len(), 1);
        let name = trash[0].as_ref().unwrap().file_name();
        assert!(name.to_str().unwrap().starts_with("base-plan-"));

        // Deleting an already-gone scenario is a no-op, not an error.
        delete_plan(&base.0, "base-plan").unwrap();
    }

    /// The pre-edit snapshot is once per session, so a scenario branched
    /// after it is in no snapshot at all until the delete takes its own, and
    /// the `.bak` the delete leaves is gone two saves later (#240).
    #[test]
    fn a_deleted_scenario_is_restored_from_its_snapshot_after_two_edits() {
        let base = TempBase::new("delete-restore");
        let mut plan = seed(&base.0);
        snapshot_plan(&base.0, "base-plan").unwrap();
        let branch = duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();

        delete_plan(&base.0, &branch.id).unwrap();
        for inflation in [0.031, 0.032] {
            plan.assumptions.inflation = inflation;
            save_plan(&base.0, &plan).unwrap();
        }
        assert!(load_plan(&base.0, &branch.id).is_err(), "it is gone");

        let newest = list_snapshots(&base.0, "base-plan").unwrap().remove(0);
        restore_snapshot(&base.0, "base-plan", &newest).unwrap();
        let restored = load_plan(&base.0, &branch.id).unwrap();
        assert_eq!(restored.name, "Retire early");
        assert_eq!(
            serde_json::to_value(&restored).unwrap(),
            serde_json::to_value(&branch).unwrap()
        );
    }

    /// Pruning goes by name, and a clock that was set back, or a snapshot
    /// synced from a machine that runs ahead, leaves names that sort after
    /// the one being taken.
    #[test]
    fn the_snapshot_a_delete_takes_survives_pruning() {
        let base = TempBase::new("delete-prune");
        seed(&base.0);
        let branch = duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();
        let dir = history_dir(&base.0, "base-plan");
        fs::create_dir_all(&dir).unwrap();
        for n in 0..MAX_SNAPSHOTS_PER_HOUSEHOLD {
            fs::write(dir.join(format!("9999-01-01T00-00-00-{n:03}Z.yaml")), "").unwrap();
        }

        delete_plan(&base.0, &branch.id).unwrap();

        let stamps = list_snapshots(&base.0, "base-plan").unwrap();
        assert_eq!(stamps.len(), MAX_SNAPSHOTS_PER_HOUSEHOLD);
        let taken = stamps.last().unwrap();
        assert!(!taken.starts_with("9999"), "the new one was pruned");
        let snapshot = load_household_file(&dir.join(format!("{taken}.yaml"))).unwrap();
        assert!(snapshot.scenario(&branch.id).is_some());
    }

    /// Gives the example household a snapshot, then a new one the same name.
    /// What it must not get is the first one's id, and with it the history.
    fn assert_the_id_is_not_given_again(base: &Path) {
        let next = create_plan(base, engine::presets::seed_plan()).unwrap();
        assert_ne!(next.id, "base-plan");
        assert!(list_snapshots(base, &next.id).unwrap().is_empty());
    }

    #[test]
    fn a_new_household_never_takes_a_deleted_ones_history() {
        let base = TempBase::new("reused-id");
        seed(&base.0);
        delete_plan(&base.0, "base-plan").unwrap();

        assert_the_id_is_not_given_again(&base.0);
    }

    /// The file that owned the history is no help: it can't be read, and is
    /// no longer named for its id.
    #[test]
    fn history_holds_its_id_when_the_household_cannot_be_read() {
        let base = TempBase::new("reused-id-unreadable");
        seed(&base.0);
        snapshot_plan(&base.0, "base-plan").unwrap();
        fs::write(plans_dir(&base.0).join("Our plan.yaml"), "not a household").unwrap();
        fs::remove_file(household_path(&base.0, "base-plan")).unwrap();

        assert_the_id_is_not_given_again(&base.0);
    }

    /// Copies kept before a refresh hold an id too, whatever case the folder
    /// is in.
    #[test]
    fn refresh_copies_hold_their_id() {
        let base = TempBase::new("reused-id-refreshes");
        fs::create_dir_all(plans_dir(&base.0).join(".refreshes").join("Base-Plan")).unwrap();

        assert_the_id_is_not_given_again(&base.0);
    }

    #[test]
    fn snapshot_plan_is_noop_without_an_existing_file() {
        let base = TempBase::new("snapshot-noop");
        snapshot_plan(&base.0, "nonexistent").unwrap();
        assert!(list_snapshots(&base.0, "nonexistent").unwrap().is_empty());
    }

    #[test]
    fn snapshot_plan_captures_current_file_and_lists_newest_first() {
        let base = TempBase::new("snapshot-list");
        seed(&base.0);

        snapshot_plan(&base.0, "base-plan").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        snapshot_plan(&base.0, "base-plan").unwrap();

        let stamps = list_snapshots(&base.0, "base-plan").unwrap();
        assert_eq!(stamps.len(), 2);
        // Newest first.
        assert!(stamps[0] > stamps[1]);
    }

    /// One history per household, so a snapshot taken from one scenario is
    /// listed from its siblings too — which is what makes "restore brings
    /// back every scenario" legible rather than surprising.
    #[test]
    fn snapshots_are_per_household_not_per_scenario() {
        let base = TempBase::new("snapshot-household");
        seed(&base.0);
        let copy = duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();

        snapshot_plan(&base.0, "base-plan").unwrap();
        assert_eq!(list_snapshots(&base.0, &copy.id).unwrap().len(), 1);
    }

    #[test]
    fn snapshot_plan_prunes_beyond_the_cap() {
        let base = TempBase::new("snapshot-prune");
        seed(&base.0);

        for _ in 0..(MAX_SNAPSHOTS_PER_HOUSEHOLD + 5) {
            snapshot_plan(&base.0, "base-plan").unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
        }

        assert_eq!(
            list_snapshots(&base.0, "base-plan").unwrap().len(),
            MAX_SNAPSHOTS_PER_HOUSEHOLD
        );
    }

    #[test]
    fn restore_snapshot_brings_back_prior_content_and_is_itself_undoable() {
        let base = TempBase::new("restore");
        let original = seed(&base.0);

        // Snapshot the original state, then edit and save.
        snapshot_plan(&base.0, "base-plan").unwrap();
        let stamps = list_snapshots(&base.0, "base-plan").unwrap();
        assert_eq!(stamps.len(), 1);

        let mut edited = original.clone();
        edited.assumptions.inflation = 0.09;
        save_plan(&base.0, &edited).unwrap();

        let restored = restore_snapshot(&base.0, "base-plan", &stamps[0]).unwrap();
        assert_eq!(
            restored.assumptions.inflation,
            original.assumptions.inflation
        );

        let reloaded = load_plan(&base.0, "base-plan").unwrap();
        assert_eq!(
            reloaded.assumptions.inflation,
            original.assumptions.inflation
        );

        // Restoring snapshotted the pre-restore (edited) state first, so
        // restoring is itself undoable.
        let stamps_after = list_snapshots(&base.0, "base-plan").unwrap();
        assert_eq!(stamps_after.len(), 2);
        let undo = restore_snapshot(&base.0, "base-plan", &stamps_after[0]).unwrap();
        assert_eq!(undo.assumptions.inflation, 0.09);
    }

    /// A restore is whole-household: the balances *and* every scenario come
    /// back as they were, so a scenario branched after the snapshot is gone
    /// again. The Storage settings copy says so.
    #[test]
    fn restore_snapshot_brings_back_every_scenario_of_the_household() {
        let base = TempBase::new("restore-household");
        seed(&base.0);
        snapshot_plan(&base.0, "base-plan").unwrap();
        let branched = duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();
        assert_eq!(list_plans(&base.0).unwrap().len(), 2);

        let stamps = list_snapshots(&base.0, "base-plan").unwrap();
        let restored = restore_snapshot(&base.0, &branched.id, &stamps[0]).unwrap();

        assert_eq!(list_plans(&base.0).unwrap().len(), 1);
        assert_eq!(
            restored.id, "base-plan",
            "the scenario we were on did not exist yet, so the first one opens"
        );
    }

    /// Sets `alex-401k`'s balance and saves.
    fn save_balance(base: &Path, plan: &Plan, balance: f64) {
        let mut edited = plan.clone();
        edited
            .accounts
            .iter_mut()
            .find(|a| a.id == "alex-401k")
            .unwrap()
            .balance = balance;
        save_plan(base, &edited).unwrap();
    }

    /// Finder's "Duplicate" names a copy so that it sorts before the original.
    /// The app read the copy and saved to the original, so one save put the
    /// copy's old balance over a newer one (#241).
    #[test]
    fn an_older_copy_beside_the_original_is_neither_read_nor_written() {
        let base = TempBase::new("finder-copy");
        let plan = seed(&base.0);
        let copy = plans_dir(&base.0).join("base-plan copy.yaml");
        fs::copy(household_path(&base.0, "base-plan"), &copy).unwrap();
        let copied = fs::read(&copy).unwrap();

        save_balance(&base.0, &plan, 411_000.0);
        let mut reloaded = load_plan(&base.0, "base-plan").unwrap();
        assert_eq!(account(&reloaded, "alex-401k").balance, 411_000.0);

        reloaded.assumptions.inflation = 0.035;
        save_plan(&base.0, &reloaded).unwrap();
        let reloaded = load_plan(&base.0, "base-plan").unwrap();
        assert_eq!(reloaded.assumptions.inflation, 0.035);
        assert_eq!(account(&reloaded, "alex-401k").balance, 411_000.0);
        assert_eq!(list_plans(&base.0).unwrap().len(), 1);
        assert_eq!(fs::read(&copy).unwrap(), copied, "the copy was written to");
    }

    fn file_names(base: &Path) -> Vec<String> {
        household_file_paths(base)
            .unwrap()
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect()
    }

    fn ignored(base: &Path) -> Vec<(String, String)> {
        ignored_files(base)
            .unwrap()
            .into_iter()
            .map(|i| (i.file, i.used))
            .collect()
    }

    fn written_at(path: &Path, seconds: u64) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(seconds))
            .unwrap();
    }

    #[test]
    fn a_stray_copy_is_named_with_the_file_used_instead() {
        let base = TempBase::new("named-copy");
        seed(&base.0);
        for copy in ["base-plan copy.yaml", "base-plan 2.yaml"] {
            let copy = plans_dir(&base.0).join(copy);
            fs::copy(household_path(&base.0, "base-plan"), &copy).unwrap();
            // Edited since, by hand: still not the one in use.
            written_at(&copy, 4_000_000_000);
        }

        assert_eq!(
            ignored_files(&base.0).unwrap(),
            ["base-plan 2.yaml", "base-plan copy.yaml"].map(|file| IgnoredFile {
                file: file.to_string(),
                used: "base-plan.yaml".to_string(),
                household_id: "base-plan".to_string(),
                newer: false,
            })
        );
    }

    #[test]
    fn a_folder_without_stray_copies_ignores_nothing() {
        let base = TempBase::new("no-strays");
        seed(&base.0);
        duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();
        create_sample_plan(&base.0, YearMonth::new(2026, 1)).unwrap();
        snapshot_plan(&base.0, "base-plan").unwrap();

        assert!(ignored(&base.0).is_empty());
        let households: Vec<_> = list_plans(&base.0)
            .unwrap()
            .into_iter()
            .map(|s| s.household_id)
            .collect();
        assert_eq!(households, ["base-plan", "base-plan", "example-household"]);
    }

    /// The only file holding a household opens whatever it is called, and
    /// every operation that changes it changes that file: writing
    /// `<id>.yaml` beside it would make the second copy this is all about.
    #[test]
    fn a_renamed_file_that_is_the_only_one_is_used_and_written_back_to() {
        let base = TempBase::new("renamed");
        let plan = seed(&base.0);
        let renamed = plans_dir(&base.0).join("Our plan.yaml");
        fs::rename(household_path(&base.0, "base-plan"), &renamed).unwrap();

        save_balance(&base.0, &plan, 411_000.0);
        let branch = duplicate_plan(&base.0, "base-plan", "Retire early").unwrap();
        snapshot_plan(&base.0, "base-plan").unwrap();
        let before = list_snapshots(&base.0, "base-plan").unwrap().remove(0);
        delete_plan(&base.0, &branch.id).unwrap();
        restore_snapshot(&base.0, "base-plan", &before).unwrap();

        assert_eq!(file_names(&base.0), ["Our plan.yaml"]);
        assert!(ignored(&base.0).is_empty());
        let reloaded = load_plan(&base.0, &branch.id).unwrap();
        assert_eq!(account(&reloaded, "alex-401k").balance, 411_000.0);

        delete_plan(&base.0, &branch.id).unwrap();
        delete_plan(&base.0, "base-plan").unwrap();
        assert!(file_names(&base.0).is_empty());
        assert!(list_plans(&base.0).unwrap().is_empty());
        assert_eq!(fs::read_dir(trash_dir(&base.0)).unwrap().count(), 1);
    }

    #[test]
    fn of_two_renamed_files_the_last_written_is_used() {
        let base = TempBase::new("two-renamed");
        let plan = seed(&base.0);
        let original = plans_dir(&base.0).join("Our plan.yaml");
        fs::rename(household_path(&base.0, "base-plan"), &original).unwrap();
        let copy = plans_dir(&base.0).join("Our plan copy.yaml");
        fs::copy(&original, &copy).unwrap();

        // Finder's copy keeps the time: the shorter name is the original.
        written_at(&original, 1_000_000);
        written_at(&copy, 1_000_000);
        assert_eq!(
            ignored(&base.0),
            [("Our plan copy.yaml".into(), "Our plan.yaml".into())]
        );

        // And it stays the one in use once it is saved.
        save_balance(&base.0, &plan, 411_000.0);
        let reloaded = load_plan(&base.0, "base-plan").unwrap();
        assert_eq!(account(&reloaded, "alex-401k").balance, 411_000.0);
        assert_eq!(
            ignored(&base.0),
            [("Our plan copy.yaml".into(), "Our plan.yaml".into())]
        );
        assert_eq!(file_names(&base.0).len(), 2);

        written_at(&copy, 4_000_000_000);
        assert_eq!(
            ignored(&base.0),
            [("Our plan.yaml".into(), "Our plan copy.yaml".into())]
        );
    }

    /// On a disk that ignores case, `base-plan.yaml` and `Base-Plan.yaml` are
    /// one file, so a new household must not take that name.
    #[test]
    fn a_new_household_does_not_replace_a_renamed_file() {
        let base = TempBase::new("case");
        seed(&base.0);
        let renamed = plans_dir(&base.0).join("Base-Plan.yaml");
        fs::rename(household_path(&base.0, "base-plan"), &renamed).unwrap();
        let text = fs::read_to_string(&renamed)
            .unwrap()
            .replace("base-plan", "another");
        fs::write(&renamed, &text).unwrap();

        let created = seed(&base.0);

        assert_ne!(created.id, "base-plan");
        assert_eq!(fs::read_to_string(&renamed).unwrap(), text);
    }

    /// The other side of `claim_on`: every file the app writes is named after
    /// the household in it. The committed demo household, which `pnpm demo`
    /// copies in as it is, has to be as well. The migrations have their own
    /// test in `migrate.rs`.
    #[test]
    fn the_demo_household_is_named_after_its_file() {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/demo/demo-household.yaml");
        assert_eq!(load_household_file(&path).unwrap().id, "demo-household");
    }

    #[test]
    fn copy_new_never_touches_an_existing_file() {
        let base = TempBase::new("copy-new");
        let (from, to) = (base.0.join("from.yaml"), base.0.join("to.yaml"));
        fs::write(&from, "ours").unwrap();
        copy_new(&from, &to).unwrap();
        assert_eq!(fs::read_to_string(&to).unwrap(), "ours");

        fs::write(&to, "theirs").unwrap();
        assert!(copy_new(&from, &to).is_err());
        assert_eq!(fs::read_to_string(&to).unwrap(), "theirs");
        assert!(copy_new(&from, &from).is_err(), "nor itself");
        assert_eq!(fs::read_to_string(&from).unwrap(), "ours");
    }

    #[test]
    fn cleanup_moves_legacy_deleted_files_into_trash() {
        let base = TempBase::new("cleanup-deleted");
        let dir = plans_dir(&base.0);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("old-plan.yaml.deleted"), "id: old-plan\n").unwrap();

        cleanup(&base.0).unwrap();

        assert!(!dir.join("old-plan.yaml.deleted").exists());
        let trash: Vec<_> = fs::read_dir(trash_dir(&base.0)).unwrap().collect();
        assert_eq!(trash.len(), 1);
        let name = trash[0].as_ref().unwrap().file_name();
        assert!(name.to_str().unwrap().starts_with("old-plan-"));
    }

    #[test]
    fn cleanup_moves_bak_files_whose_yaml_is_gone_into_trash() {
        let base = TempBase::new("cleanup-bak");
        let dir = plans_dir(&base.0);
        fs::create_dir_all(&dir).unwrap();
        // Orphan: a .bak with no corresponding .yaml.
        fs::write(dir.join("gone.yaml.bak"), "id: gone\n").unwrap();
        // Live: a .bak whose .yaml still exists must survive.
        fs::write(dir.join("kept.yaml"), "id: kept\n").unwrap();
        fs::write(dir.join("kept.yaml.bak"), "id: kept\n").unwrap();

        cleanup(&base.0).unwrap();

        assert!(!dir.join("gone.yaml.bak").exists());
        assert!(dir.join("kept.yaml.bak").exists());
        // It may be all that is left of that plan (#242).
        let kept = trashed(&base.0);
        assert_eq!(kept.len(), 1);
        assert!(kept[0].0.starts_with("gone-") && kept[0].0.ends_with(".yaml.bak"));
        assert_eq!(kept[0].1, "id: gone\n");
    }

    #[test]
    fn export_plans_copies_the_whole_directory_timestamped() {
        let base = TempBase::new("export-source");
        seed(&base.0);
        snapshot_plan(&base.0, "base-plan").unwrap();

        let dest_parent = TempBase::new("export-dest");
        let dest = export_plans(&base.0, &dest_parent.0).unwrap();

        assert!(dest.starts_with(&dest_parent.0));
        assert!(plans_dir(&dest).join("base-plan.yaml").exists());
        assert!(plans_dir(&dest)
            .join(".history")
            .join("base-plan")
            .read_dir()
            .unwrap()
            .next()
            .is_some());
    }

    /// Part of a backup under the usual name would be restored from as if it
    /// were all of it (#300).
    #[cfg(unix)]
    #[test]
    fn an_export_that_fails_partway_leaves_nothing_behind() {
        let base = TempBase::new("export-partway-source");
        seed(&base.0);
        // A link to nowhere can't be copied.
        std::os::unix::fs::symlink("gone", plans_dir(&base.0).join("stuck.yaml")).unwrap();
        let drive = TempBase::new("export-partway-dest");

        let error = export_plans(&base.0, &drive.0).unwrap_err();

        assert!(error.contains("wasn't finished"), "{error}");
        assert_eq!(fs::read_dir(&drive.0).unwrap().count(), 0, "{error}");
    }

    #[test]
    fn a_finished_export_carries_no_warning() {
        let base = TempBase::new("export-finished-source");
        seed(&base.0);
        let drive = TempBase::new("export-finished-dest");

        let dest = export_plans(&base.0, &drive.0).unwrap();

        assert!(!dest.join(UNFINISHED_MARKER).exists());
        assert!(!dest.to_string_lossy().contains("unfinished"));
        assert_eq!(fs::read_dir(&drive.0).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn what_cannot_be_removed_of_a_failed_export_stays_marked() {
        use std::os::unix::fs::PermissionsExt;
        let drive = TempBase::new("export-stuck-dest");
        let left = drive.0.join("Backup (unfinished)");
        let held = plans_dir(&left).join(".history");
        fs::create_dir_all(&held).unwrap();
        fs::write(held.join("a.yaml"), "a").unwrap();
        fs::write(left.join(UNFINISHED_MARKER), UNFINISHED_NOTE).unwrap();
        // Nothing can be taken out of a folder that can't be written to.
        let was = fs::metadata(&held).unwrap().permissions();
        fs::set_permissions(&held, fs::Permissions::from_mode(0o500)).unwrap();

        discard_unfinished(&left);

        fs::set_permissions(&held, was).unwrap();
        assert!(held.join("a.yaml").exists());
        assert!(left.join(UNFINISHED_MARKER).exists());
    }

    // ---- files that can't be read (#242) ----

    /// The files in `.trash`, by name, with what is in them.
    fn trashed(base: &Path) -> Vec<(String, String)> {
        let mut found: Vec<(String, String)> = fs::read_dir(trash_dir(base))
            .into_iter()
            .flatten()
            .map(|e| e.unwrap().path())
            .map(|p| (name_of(&p), fs::read_to_string(&p).unwrap()))
            .collect();
        found.sort();
        found
    }

    const TORN: &str = "id: base-plan\nname: Our plan\nscenarios:\n- id: base-plan\n  name: [";

    /// The example household with one snapshot, edited since, then damaged.
    /// Returns the file and the snapshot's stamp.
    fn damaged(base: &Path) -> (PathBuf, String) {
        let mut plan = seed(base);
        snapshot_plan(base, &plan.id).unwrap();
        plan.name = "Edited since".to_string();
        save_plan(base, &plan).unwrap();
        plan.name = "Edited twice".to_string();
        save_plan(base, &plan).unwrap();
        let path = household_path(base, "base-plan");
        let stamp = list_snapshots(base, "base-plan").unwrap().remove(0);
        fs::write(&path, TORN).unwrap();
        (path, stamp)
    }

    #[test]
    fn one_damaged_file_among_several_is_named_and_the_rest_open() {
        let base = TempBase::new("unreadable-one");
        let (_, stamp) = damaged(&base.0);
        create_sample_plan(&base.0, YearMonth::new(2026, 1)).unwrap();

        let files = unreadable_files(&base.0).unwrap();

        assert_eq!(files.len(), 1);
        assert_eq!(files[0].file, "base-plan.yaml");
        assert!(!files[0].reason.is_empty());
        assert!(
            !files[0].reason.contains(&*base.0.to_string_lossy()),
            "the screen has named the file already"
        );
        assert_eq!(files[0].used, None);
        assert_eq!(files[0].snapshot, Some(stamp));
        assert_eq!(list_plans(&base.0).unwrap().len(), 1);
        assert!(load_first(&base.0).unwrap().is_some());
    }

    #[test]
    fn a_healthy_folder_has_no_unreadable_files() {
        let base = TempBase::new("unreadable-none");
        assert!(unreadable_files(&base.0).unwrap().is_empty());
        seed(&base.0);
        // What macOS adds beside each file on some external drives.
        fs::write(plans_dir(&base.0).join("._base-plan.yaml"), [0, 5, 22, 7]).unwrap();
        assert!(unreadable_files(&base.0).unwrap().is_empty());
    }

    #[test]
    fn each_way_a_file_can_be_damaged_is_told_apart() {
        let base = TempBase::new("unreadable-reasons");
        let plan = seed(&base.0);
        let good = fs::read_to_string(household_path(&base.0, &plan.id)).unwrap();
        let version = format!("schema_version: {SCHEMA_VERSION}");
        assert!(good.contains(&version));
        let mut no_scenarios = household_of(&base.0, &plan.id).unwrap().1;
        no_scenarios.scenarios.clear();
        // A scenario without a policy for one of its accounts.
        let mut incomplete = household_of(&base.0, &plan.id).unwrap().1;
        incomplete.scenarios[0].accounts.clear();

        for (contents, reason) in [
            (String::new(), "the file is empty"),
            (
                good.replace(&version, "schema_version: 99"),
                "a newer version",
            ),
            (to_yaml(&no_scenarios).unwrap(), "no scenarios"),
            (to_yaml(&incomplete).unwrap(), "account"),
        ] {
            fs::write(household_path(&base.0, &plan.id), contents).unwrap();
            let files = unreadable_files(&base.0).unwrap();
            assert_eq!(files.len(), 1, "{reason}");
            assert!(files[0].reason.contains(reason), "{}", files[0].reason);
            assert!(load_first(&base.0).unwrap().is_none());
        }
    }

    #[test]
    fn a_damaged_household_is_restored_from_its_snapshot() {
        let base = TempBase::new("unreadable-restore");
        let (path, stamp) = damaged(&base.0);
        let bak = path.with_extension("yaml.bak");
        let previous = fs::read_to_string(&bak).unwrap();
        assert!(previous.contains("Edited since"));

        restore_unreadable(&base.0, "base-plan.yaml", &stamp).unwrap();

        assert!(unreadable_files(&base.0).unwrap().is_empty());
        assert_eq!(load_plan(&base.0, "base-plan").unwrap().name, "Base plan");
        // The damaged file and its .bak, newer than the snapshot, are both
        // kept where the next save can't reach them.
        let kept = trashed(&base.0);
        assert_eq!(kept.len(), 2, "{kept:?}");
        assert_eq!(kept[0].1, TORN);
        assert_eq!(kept[1].1, previous);
        // Still the household it was: its history is there to list.
        assert_eq!(list_snapshots(&base.0, "base-plan").unwrap(), [stamp]);
        assert!(!path.with_extension("yaml.tmp").exists());
    }

    #[test]
    fn a_damaged_snapshot_is_passed_over_for_the_one_before() {
        let base = TempBase::new("unreadable-snapshot");
        let (_, stamp) = damaged(&base.0);
        let newest = history_dir(&base.0, "base-plan").join("2999-01-01T00-00-00-000Z.yaml");
        fs::write(&newest, "torn too").unwrap();

        assert_eq!(unreadable_files(&base.0).unwrap()[0].snapshot, Some(stamp));

        let error = restore_unreadable(&base.0, "base-plan.yaml", "2999-01-01T00-00-00-000Z");
        assert!(error.unwrap_err().contains("snapshot can't be read"));
        assert!(trashed(&base.0).is_empty());
    }

    #[test]
    fn a_restore_that_is_refused_moves_nothing() {
        let base = TempBase::new("unreadable-refused");
        let (path, stamp) = damaged(&base.0);

        restore_unreadable(&base.0, "../base-plan.yaml", &stamp).unwrap_err();
        restore_unreadable(&base.0, "base-plan.yaml", "../../base-plan").unwrap_err();
        restore_unreadable(&base.0, "base-plan.yaml", "2001-01-01T00-00-00-000Z").unwrap_err();
        assert_eq!(fs::read_to_string(&path).unwrap(), TORN);

        // Repaired by hand while the screen was open.
        let snapshot = history_dir(&base.0, "base-plan").join(format!("{stamp}.yaml"));
        fs::copy(&snapshot, &path).unwrap();
        let error = restore_unreadable(&base.0, "base-plan.yaml", &stamp).unwrap_err();
        assert!(error.contains("can be read again"), "{error}");
        assert!(trashed(&base.0).is_empty());
    }

    /// A file where `.trash` should be: nothing can be set aside, so nothing
    /// may be replaced.
    #[test]
    fn a_restore_that_cannot_keep_the_damaged_file_changes_nothing() {
        let base = TempBase::new("unreadable-no-trash");
        let (path, stamp) = damaged(&base.0);
        let bak = fs::read(path.with_extension("yaml.bak")).unwrap();
        fs::write(trash_dir(&base.0), "in the way").unwrap();

        restore_unreadable(&base.0, "base-plan.yaml", &stamp).unwrap_err();

        assert_eq!(fs::read_to_string(&path).unwrap(), TORN);
        assert_eq!(fs::read(path.with_extension("yaml.bak")).unwrap(), bak);
        assert!(!path.with_extension("yaml.tmp").exists());
    }

    /// Its name is all there is to go by, so a renamed file is named but its
    /// snapshots aren't found until it has its old name back.
    #[test]
    fn a_renamed_damaged_file_has_no_snapshot_to_offer() {
        let base = TempBase::new("unreadable-renamed");
        let (path, stamp) = damaged(&base.0);
        let renamed = plans_dir(&base.0).join("Our plan.yaml");
        fs::rename(&path, &renamed).unwrap();

        let files = unreadable_files(&base.0).unwrap();
        assert_eq!(
            (files[0].file.as_str(), &files[0].snapshot),
            ("Our plan.yaml", &None)
        );
        restore_unreadable(&base.0, "Our plan.yaml", &stamp).unwrap_err();

        fs::rename(&renamed, &path).unwrap();
        assert_eq!(unreadable_files(&base.0).unwrap()[0].snapshot, Some(stamp));
    }

    /// From checking #292: the copy opens in the original's place, takes the
    /// edits made meanwhile, and keeps them once the original is back.
    #[test]
    fn a_copy_opened_in_place_of_a_damaged_original_is_named_throughout() {
        let base = TempBase::new("unreadable-original");
        let mut plan = seed(&base.0);
        snapshot_plan(&base.0, &plan.id).unwrap();
        let original = household_path(&base.0, "base-plan");
        let copy = plans_dir(&base.0).join("base-plan copy.yaml");
        fs::copy(&original, &copy).unwrap();
        let good = fs::read(&original).unwrap();
        fs::write(&original, TORN).unwrap();

        let files = unreadable_files(&base.0).unwrap();
        assert_eq!(files[0].file, "base-plan.yaml");
        assert_eq!(files[0].used.as_deref(), Some("base-plan copy.yaml"));
        assert_eq!(files[0].snapshot, None);
        // Not by asking for it either: the restored file would be used
        // instead of the copy, edits and all.
        let stamp = list_snapshots(&base.0, "base-plan").unwrap().remove(0);
        let error = restore_unreadable(&base.0, "base-plan.yaml", &stamp).unwrap_err();
        assert!(error.contains("base-plan copy.yaml"), "{error}");

        plan.name = "Edited meanwhile".to_string();
        save_plan(&base.0, &plan).unwrap();
        assert_eq!(fs::read_to_string(&original).unwrap(), TORN);

        // Readable again, as after a sync: with its own, older date.
        fs::write(&original, good).unwrap();
        written_at(&original, 1_000_000);
        assert!(unreadable_files(&base.0).unwrap().is_empty());
        assert_eq!(load_plan(&base.0, "base-plan").unwrap().name, "Base plan");
        let ignored = ignored_files(&base.0).unwrap();
        assert_eq!(ignored[0].file, "base-plan copy.yaml");
        assert!(ignored[0].newer, "it has the edits, and the app says so");
    }

    #[test]
    fn an_unused_file_is_newer_only_if_it_says_something_else() {
        let base = TempBase::new("unused-newer");
        let mut plan = seed(&base.0);
        let path = household_path(&base.0, "base-plan");
        let renamed = plans_dir(&base.0).join("Our plan.yaml");
        fs::copy(&path, &renamed).unwrap();
        written_at(&path, 1_000_000);
        assert!(
            !ignored_files(&base.0).unwrap()[0].newer,
            "the same contents"
        );

        plan.name = "Edited".to_string();
        save_plan(&base.0, &plan).unwrap();
        written_at(&path, 1_000_000);
        assert!(ignored_files(&base.0).unwrap()[0].newer);
        written_at(&path, 4_000_000_000);
        assert!(!ignored_files(&base.0).unwrap()[0].newer);
    }

    /// From checking #294: renamed, damaged, and with no history to hold its
    /// id, the file itself still says what it is.
    #[test]
    fn a_damaged_file_holds_the_ids_it_mentions() {
        let base = TempBase::new("unreadable-ids");
        let (path, _) = damaged(&base.0);
        fs::rename(&path, plans_dir(&base.0).join("Ours.yaml")).unwrap();
        fs::remove_dir_all(history_dir(&base.0, "base-plan")).unwrap();

        assert_ne!(generate_id(&base.0, "Base plan"), "base-plan");
    }

    /// Every file under `base` but the trash, with what is in it.
    fn outside_trash(base: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut found = BTreeMap::new();
        let mut dirs = vec![base.to_path_buf()];
        while let Some(dir) = dirs.pop() {
            for path in fs::read_dir(&dir).unwrap().map(|e| e.unwrap().path()) {
                if path == trash_dir(base) {
                    continue;
                } else if path.is_dir() {
                    dirs.push(path);
                } else {
                    let contents = fs::read(&path).unwrap();
                    found.insert(path, contents);
                }
            }
        }
        found
    }

    /// `base-plan.yaml` is named for `problem`, offers no snapshot though
    /// there is one, and refuses it when asked. Returns the refusal.
    fn assert_not_restorable(base: &Path, problem: Problem, stamp: &str) -> String {
        let files = unreadable_files(base).unwrap();
        assert_eq!(files[0].file, "base-plan.yaml");
        assert_eq!((files[0].problem, &files[0].snapshot), (problem, &None));
        let refusal = restore_unreadable(base, "base-plan.yaml", stamp).unwrap_err();
        assert!(trashed(base).is_empty());
        refusal
    }

    /// Nothing is wrong with it, and it holds what was saved since the
    /// snapshot.
    #[test]
    fn a_file_from_a_newer_version_is_never_restored_over() {
        let base = TempBase::new("newer-version");
        let (path, stamp) = damaged(&base.0);
        let snapshot = history_dir(&base.0, "base-plan").join(format!("{stamp}.yaml"));
        let ours = format!("schema_version: {SCHEMA_VERSION}\n");
        let newer = fs::read_to_string(&snapshot)
            .unwrap()
            .replace(&ours, "schema_version: 99\n");
        assert!(newer.contains("schema_version: 99"));

        for text in [
            newer.clone(),
            // With something this version can't make sense of.
            newer.replace("scenarios:", "branches:"),
            // Or that doesn't parse here at all.
            format!("{newer}\n\t[new syntax\n"),
        ] {
            fs::write(&path, &text).unwrap();
            let refusal = assert_not_restorable(&base.0, Problem::NewerVersion, &stamp);
            assert!(refusal.contains("Update the app"), "{refusal}");
            assert_eq!(fs::read_to_string(&path).unwrap(), text);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_read_is_never_restored_over() {
        use std::os::unix::fs::PermissionsExt;
        let base = TempBase::new("no-access");
        let (path, stamp) = damaged(&base.0);
        let good = history_dir(&base.0, "base-plan").join(format!("{stamp}.yaml"));
        fs::copy(good, &path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
        // Nothing stops root.
        if fs::read(&path).is_err() {
            let refusal = assert_not_restorable(&base.0, Problem::NoAccess, &stamp);
            assert!(refusal.contains("doesn't mean it is damaged"), "{refusal}");
        }
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(unreadable_files(&base.0).unwrap().is_empty());
    }

    /// Any failed read, not only for want of permission.
    #[test]
    fn a_folder_named_like_a_plan_is_not_damaged() {
        let base = TempBase::new("folder-as-file");
        let (path, stamp) = damaged(&base.0);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert_not_restorable(&base.0, Problem::NoAccess, &stamp);
    }

    /// Everything up to the last step of a restore has happened: the damaged
    /// file is still there, so the app still has a file to name.
    #[test]
    fn a_restore_cut_short_leaves_the_damaged_file_in_place() {
        let base = TempBase::new("restore-killed");
        let (path, stamp) = damaged(&base.0);
        let restored = usable_snapshot(&base.0, "base-plan", &stamp).ok().unwrap();
        write_beside(&path, &restored).unwrap();
        Kept::keep(&base.0, &path, "base-plan").unwrap();

        cleanup(&base.0).unwrap();
        let files = unreadable_files(&base.0).unwrap();
        assert_eq!(files[0].file, "base-plan.yaml");
        restore_unreadable(
            &base.0,
            "base-plan.yaml",
            files[0].snapshot.as_ref().unwrap(),
        )
        .unwrap();
        assert_eq!(load_plan(&base.0, "base-plan").unwrap().name, "Base plan");
    }

    #[test]
    fn undoing_what_was_kept_puts_everything_back() {
        let base = TempBase::new("restore-undone");
        let (path, _) = damaged(&base.0);
        let before = outside_trash(&base.0);

        Kept::keep(&base.0, &path, "base-plan").unwrap().undo();

        assert_eq!(outside_trash(&base.0), before);
        assert!(trashed(&base.0).is_empty());
    }

    /// Damaged, and renamed to the id of another household, whose snapshots
    /// are then the ones under its name.
    #[test]
    fn a_file_that_says_it_is_another_household_is_not_restored() {
        let base = TempBase::new("other-household");
        let (path, stamp) = damaged(&base.0);
        for own in ["id: our-plan\n", "id: \"our-plan\"\r\n"] {
            let text = format!("{own}scenarios: [");
            fs::write(&path, &text).unwrap();

            let refusal = assert_not_restorable(&base.0, Problem::Damaged, &stamp);
            assert!(refusal.contains("our-plan"), "{refusal}");
            let old_name = |base| unreadable_files(base).unwrap().remove(0).old_name;
            assert_eq!(old_name(&base.0).as_deref(), Some("our-plan.yaml"));
            assert_eq!(fs::read_to_string(&path).unwrap(), text);
        }

        // Cut off inside the id: it says nothing to go by.
        fs::write(&path, "id: base-pl").unwrap();
        let files = unreadable_files(&base.0).unwrap();
        assert_eq!(
            (&files[0].old_name, &files[0].snapshot),
            (&None, &Some(stamp))
        );
    }

    /// The advice to give a file its old name back would replace the original.
    #[test]
    fn a_damaged_copy_beside_its_original_names_the_original() {
        let base = TempBase::new("damaged-copy");
        seed(&base.0);
        snapshot_plan(&base.0, "base-plan").unwrap();
        fs::write(plans_dir(&base.0).join("base-plan copy.yaml"), TORN).unwrap();

        let files = unreadable_files(&base.0).unwrap();
        assert_eq!(files[0].used.as_deref(), Some("base-plan.yaml"));
        assert_eq!((&files[0].old_name, &files[0].snapshot), (&None, &None));

        // Nor when the file by that name is damaged too.
        fs::write(household_path(&base.0, "base-plan"), TORN).unwrap();
        let files = unreadable_files(&base.0).unwrap();
        assert_eq!(files[0].file, "base-plan copy.yaml");
        assert_eq!((&files[0].old_name, &files[0].snapshot), (&None, &None));
        assert!(files[1].snapshot.is_some());
    }

    #[test]
    fn a_history_that_cannot_be_read_does_not_hide_the_damaged_files() {
        let base = TempBase::new("bad-history");
        let (_, stamp) = damaged(&base.0);
        fs::write(plans_dir(&base.0).join("a.yaml"), "torn").unwrap();
        // A file where the folder should be can't be looked into.
        fs::write(history_dir(&base.0, "a"), "x").unwrap();

        let files = unreadable_files(&base.0).unwrap();

        assert_eq!(
            (files[0].file.as_str(), &files[0].snapshot),
            ("a.yaml", &None)
        );
        assert_eq!(files[1].snapshot, Some(stamp));
    }

    /// The strings the generated `Problem` type lists.
    #[test]
    fn a_problem_is_sent_as_the_frontend_spells_it() {
        use Problem::*;
        assert_eq!(
            serde_json::to_string(&[Damaged, NewerVersion, NoAccess]).unwrap(),
            r#"["damaged","newer_version","no_access"]"#
        );
    }

    #[test]
    fn a_households_first_scenario_is_the_first_in_its_file_whatever_it_is_called() {
        let base = TempBase::new("267-first");
        seed(&base.0);
        duplicate_plan(&base.0, "base-plan", "Claim early").unwrap();
        // The names in the order they are listed, and the one marked first.
        let listed = || {
            let rows = list_plans(&base.0).unwrap();
            let marked: Vec<String> = rows
                .iter()
                .filter(|r| r.first)
                .map(|r| r.name.clone())
                .collect();
            let names: Vec<String> = rows.into_iter().map(|r| r.name).collect();
            (names, marked)
        };
        assert_eq!(listed().1, ["Base plan"]);

        let mut plan = load_plan(&base.0, "base-plan").unwrap();
        plan.name = "Current plan".to_string();
        save_plan(&base.0, &plan).unwrap();
        assert_eq!(listed().1, ["Current plan"]);

        duplicate_plan(&base.0, "base-plan", "A copy").unwrap();
        let (names, marked) = listed();
        assert_eq!(names, ["A copy", "Claim early", "Current plan"]);
        assert_eq!(marked, ["Current plan"]);

        // The next one in the file takes over, not the next by name.
        delete_plan(&base.0, "base-plan").unwrap();
        assert_eq!(listed().1, ["Claim early"]);
    }

    // ---- two households whose scenarios share their ids (#302) ----

    const BROKERAGE: &str = "taxable-brokerage";

    /// Puts an invented household in the folder as if copied from another
    /// computer: named `id`, with the scenarios `base-plan` and `retire-early`
    /// like every other one made here, and told apart by its brokerage balance.
    fn arrive(base: &Path, id: &str, brokerage: f64) -> PathBuf {
        arrive_as(base, id, &format!("{id}.yaml"), brokerage)
    }

    fn arrive_as(base: &Path, id: &str, name: &str, brokerage: f64) -> PathBuf {
        static MADE: AtomicUsize = AtomicUsize::new(0);
        let n = MADE.fetch_add(1, Ordering::Relaxed);
        let elsewhere = TempBase::new(&format!("elsewhere-{n}"));
        let mut plan = seed(&elsewhere.0);
        assert_eq!(plan.id, "base-plan");
        plan.accounts
            .iter_mut()
            .find(|a| a.id == BROKERAGE)
            .unwrap()
            .balance = brokerage;
        save_plan(&elsewhere.0, &plan).unwrap();
        let branched = duplicate_plan(&elsewhere.0, "base-plan", "Retire early").unwrap();
        assert_eq!(branched.id, "retire-early");
        let mut file = load_household_file(&household_path(&elsewhere.0, "base-plan")).unwrap();
        file.id = id.to_string();
        file.name = format!("Household {id}");
        let path = plans_dir(base).join(name);
        save_household_file(&path, &file).unwrap();
        path
    }

    fn brokerage(plan: &Plan) -> f64 {
        account(plan, BROKERAGE).balance
    }

    /// Opens a scenario as the frontend does: loads it, and says it is open.
    fn open(base: &Path, session: &Session, household: &str, scenario: &str) -> Plan {
        let plan = load_plan(base, session.at(&key(household, scenario))).unwrap();
        session.opened(household);
        plan
    }

    fn save(base: &Path, session: &Session, household: &str, plan: &Plan) -> Result<(), String> {
        save_plan_at(base, session.at(&key(household, &plan.id)), plan).map(|_| ())
    }

    #[test]
    fn households_sharing_scenario_ids_each_have_their_own_first() {
        let base = TempBase::new("267-shared-ids");
        let session = Session::default();
        arrive(&base.0, "parents", 777_000.0);
        arrive(&base.0, "smiths", 120_000.0);
        let mut plan = open(&base.0, &session, "smiths", "base-plan");
        plan.name = "Where we are".to_string();
        save(&base.0, &session, "smiths", &plan).unwrap();

        let firsts: Vec<(String, String)> = list_plans(&base.0)
            .unwrap()
            .into_iter()
            .filter(|r| r.first)
            .map(|r| (r.household_id, r.id))
            .collect();
        let expected = [("parents", "base-plan"), ("smiths", "base-plan")];
        assert_eq!(firsts, expected.map(|(h, s)| (h.into(), s.into())));
    }

    #[test]
    fn two_households_sharing_every_scenario_id_are_each_opened_edited_and_deleted() {
        let base = TempBase::new("302-both");
        let session = Session::default();
        let parents = arrive(&base.0, "parents", 777_000.0);
        let smiths = arrive(&base.0, "smiths", 120_000.0);
        let ids: Vec<(HouseholdId, PlanId)> = list_plans(&base.0)
            .unwrap()
            .into_iter()
            .map(|row| (row.household_id, row.id))
            .collect();
        let expected = [
            ("parents", "base-plan"),
            ("parents", "retire-early"),
            ("smiths", "base-plan"),
            ("smiths", "retire-early"),
        ];
        assert_eq!(ids, expected.map(|(h, s)| (h.to_string(), s.to_string())));

        for (household, own, other, held) in [
            ("parents", &parents, &smiths, 777_000.0),
            ("smiths", &smiths, &parents, 120_000.0),
        ] {
            let untouched = fs::read(other).unwrap();

            for scenario in ["base-plan", "retire-early"] {
                let mut plan = open(&base.0, &session, household, scenario);
                assert_eq!((plan.id.as_str(), brokerage(&plan)), (scenario, held));
                let at = session.at(&key(household, scenario));
                assert_eq!(load_household(&base.0, &at).unwrap().id, household);

                plan.assumptions.inflation = 0.041;
                save(&base.0, &session, household, &plan).unwrap();
                let again = open(&base.0, &session, household, scenario);
                assert_eq!(again.assumptions.inflation, 0.041);
            }

            let at = session.at(&key(household, "retire-early"));
            let copy = duplicate_plan(&base.0, &at, "Third").unwrap();
            delete_plan(&base.0, session.at(&key(household, &copy.id))).unwrap();
            delete_plan(&base.0, &at).unwrap();
            let left = load_household_file(own).unwrap();
            assert_eq!(left.id, household);
            assert_eq!(left.scenarios.len(), 1);

            // Its history is its own, and so is what comes back from it.
            let stamps = list_snapshots(&base.0, session.at(&key(household, "base-plan"))).unwrap();
            assert_eq!(stamps.len(), 2);
            let at = session.at(&key(household, "base-plan"));
            let restored = restore_snapshot(&base.0, &at, &stamps[0]).unwrap();
            assert_eq!(brokerage(&restored), held);
            assert_eq!(load_household_file(own).unwrap().scenarios.len(), 2);

            assert_eq!(
                fs::read(other).unwrap(),
                untouched,
                "{household} changed the other"
            );
        }

        // The last scenario takes its own household's file along, no other.
        let untouched = fs::read(&smiths).unwrap();
        for scenario in ["base-plan", "retire-early"] {
            delete_plan(&base.0, session.at(&key("parents", scenario))).unwrap();
        }
        assert!(!parents.exists());
        assert_eq!(fs::read(&smiths).unwrap(), untouched);
    }

    #[test]
    fn a_household_arriving_while_a_plan_is_open_is_never_written_to() {
        let base = TempBase::new("302-arrives");
        let session = Session::default();
        let ours = arrive(&base.0, "smiths", 120_000.0);
        let mut plan = open(&base.0, &session, "smiths", "base-plan");

        // Sorts first, which is what made it the one that was saved into.
        let theirs = arrive(&base.0, "parents", 777_000.0);
        let as_it_came = fs::read(&theirs).unwrap();
        plan.assumptions.inflation = 0.041;
        save(&base.0, &session, "smiths", &plan).unwrap();
        let at = session.at(&key("smiths", "retire-early"));
        duplicate_plan(&base.0, &at, "Another").unwrap();
        delete_plan(&base.0, &at).unwrap();

        assert_eq!(fs::read(&theirs).unwrap(), as_it_came);
        assert!(!theirs.with_extension("yaml.bak").exists());
        let ours = load_household_file(&ours).unwrap();
        assert_eq!(
            ours.scenario("base-plan").unwrap().assumptions.inflation,
            0.041
        );
    }

    #[test]
    fn a_scenario_id_alone_changes_nothing_when_two_households_hold_it() {
        let base = TempBase::new("302-bare");
        let files = [
            arrive(&base.0, "parents", 777_000.0),
            arrive(&base.0, "smiths", 120_000.0),
        ];
        let plan = load_plan(&base.0, &key("smiths", "base-plan")).unwrap();
        let before = files.each_ref().map(|f| fs::read(f).unwrap());

        for refused in [
            load_plan(&base.0, "base-plan").map(|_| ()),
            save_plan(&base.0, &plan).map(|_| ()),
            delete_plan(&base.0, "base-plan"),
            duplicate_plan(&base.0, "base-plan", "Copy").map(|_| ()),
        ] {
            let why = refused.unwrap_err();
            assert!(
                why.contains("parents.yaml") && why.contains("smiths.yaml"),
                "{why}"
            );
        }

        assert_eq!(files.each_ref().map(|f| fs::read(f).unwrap()), before);
    }

    #[test]
    fn a_copy_that_takes_over_from_a_renamed_file_is_not_saved_into() {
        let base = TempBase::new("302-takes-over");
        let session = Session::default();
        let renamed = arrive_as(&base.0, "smiths", "our plan.yaml", 120_000.0);
        let mut plan = open(&base.0, &session, "smiths", "base-plan");

        // The same household id, in the file name the app prefers.
        let original = arrive(&base.0, "smiths", 777_000.0);
        let before = [&renamed, &original].map(|f| fs::read(f).unwrap());
        plan.assumptions.inflation = 0.041;
        // Loading the household's other scenario, as the Scenarios screen
        // does, reads the new file, and doesn't make it the open plan's.
        let at = session.at(&key("smiths", "retire-early"));
        assert_eq!(brokerage(&load_plan(&base.0, &at).unwrap()), 777_000.0);

        for refused in [
            save(&base.0, &session, "smiths", &plan),
            delete_plan(&base.0, &at),
            duplicate_plan(&base.0, &at, "Copy").map(|_| ()),
        ] {
            let why = refused.unwrap_err();
            assert!(
                why.contains("our plan.yaml") && why.contains("smiths.yaml"),
                "{why}"
            );
        }
        assert_eq!([&renamed, &original].map(|f| fs::read(f).unwrap()), before);

        // Moved out of the way, the save goes where it should.
        fs::remove_file(&original).unwrap();
        save(&base.0, &session, "smiths", &plan).unwrap();
        assert_eq!(
            brokerage(&open(&base.0, &session, "smiths", "base-plan")),
            120_000.0
        );
        // Opened again instead, the new file is the plan's own.
        arrive(&base.0, "smiths", 777_000.0);
        let theirs = open(&base.0, &session, "smiths", "base-plan");
        save(&base.0, &session, "smiths", &theirs).unwrap();
    }

    #[test]
    fn a_file_renamed_while_open_is_still_the_plans_own() {
        let base = TempBase::new("302-renamed");
        let session = Session::default();
        let was = arrive(&base.0, "smiths", 120_000.0);
        let mut plan = open(&base.0, &session, "smiths", "base-plan");
        plan.assumptions.inflation = 0.041;
        save(&base.0, &session, "smiths", &plan).unwrap();

        let now = was.with_file_name("our plan.yaml");
        fs::rename(&was, &now).unwrap();
        for inflation in [0.042, 0.043] {
            plan.assumptions.inflation = inflation;
            save(&base.0, &session, "smiths", &plan).unwrap();
        }

        assert!(!was.exists());
        let saved = load_household_file(&now).unwrap();
        assert_eq!(
            saved.scenario("base-plan").unwrap().assumptions.inflation,
            0.043
        );
    }

    #[test]
    fn another_file_in_place_of_a_removed_one_is_not_saved_into() {
        let base = TempBase::new("302-removed");
        let session = Session::default();
        let ours = arrive(&base.0, "smiths", 120_000.0);
        let plan = open(&base.0, &session, "smiths", "base-plan");

        fs::remove_file(&ours).unwrap();
        let why = save(&base.0, &session, "smiths", &plan).unwrap_err();
        assert!(why.contains("“smiths.yaml”"), "{why}");
        assert!(!ours.exists(), "a removed file isn't written again");

        let theirs = arrive_as(&base.0, "smiths", "smiths 2.yaml", 777_000.0);
        let before = fs::read(&theirs).unwrap();
        let why = save(&base.0, &session, "smiths", &plan).unwrap_err();
        assert!(why.contains("“smiths 2.yaml”"), "{why}");
        assert_eq!(fs::read(&theirs).unwrap(), before);
    }

    #[test]
    fn a_file_replaced_by_one_about_other_people_is_not_saved_into() {
        let base = TempBase::new("302-replaced");
        let session = Session::default();
        let path = arrive(&base.0, "smiths", 120_000.0);
        let plan = open(&base.0, &session, "smiths", "base-plan");

        // Both ids and the name are as they were. Only the people tell.
        arrive(&base.0, "smiths", 777_000.0);
        let mut theirs = load_household_file(&path).unwrap();
        theirs.people[0].birth.year -= 20;
        save_household_file(&path, &theirs).unwrap();
        let before = fs::read(&path).unwrap();

        let why = save(&base.0, &session, "smiths", &plan).unwrap_err();
        assert!(why.contains("other people"), "{why}");
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn changing_who_is_in_the_household_does_not_make_it_another() {
        let base = TempBase::new("302-people");
        let session = Session::default();
        arrive(&base.0, "smiths", 120_000.0);
        let mut plan = open(&base.0, &session, "smiths", "base-plan");

        for _ in 0..2 {
            plan.people[0].birth.year -= 1;
            save(&base.0, &session, "smiths", &plan).unwrap();
        }
    }

    #[test]
    fn only_the_first_of_two_scenarios_with_one_id_is_deleted() {
        let base = TempBase::new("302-within");
        let path = arrive(&base.0, "smiths", 120_000.0);
        let mut file = load_household_file(&path).unwrap();
        file.scenarios[1].id = "base-plan".to_string();
        save_household_file(&path, &file).unwrap();

        delete_plan(&base.0, &key("smiths", "base-plan")).unwrap();

        let left = load_household_file(&path).unwrap().scenarios;
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].name, "Retire early");
    }

    #[test]
    fn a_file_never_holds_a_key() {
        let base = TempBase::new("302-no-key");
        let session = Session::default();
        let path = arrive(&base.0, "smiths", 120_000.0);
        let before = fs::read(&path).unwrap();
        let at = session.at(&key("smiths", "base-plan"));

        // As the frontend sends it back.
        let plan = at.keyed(load_plan(&base.0, &at).unwrap());
        assert_eq!(plan.id, "smiths/base-plan");
        save_plan_at(&base.0, &at, &plan).unwrap();

        assert_eq!(
            fs::read(&path).unwrap(),
            before,
            "an untouched plan saves as it was"
        );
    }
}
