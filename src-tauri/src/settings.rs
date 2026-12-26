//! App-level settings — distinct from plan data. Stored as a small JSON
//! file (not YAML: this is one internal field, not something the user is
//! meant to hand-edit) in the OS app-config dir, independent of wherever
//! the user has pointed the plans directory. This is what makes the plans
//! directory itself relocatable without a bootstrapping chicken-and-egg
//! problem: the app always knows where to look for this file first.
//!
//! A damaged settings file must not be mistaken for a missing one (#243).
//! Missing is a new install, and gets the defaults. Damaged means the user
//! chose things we can no longer see, the plans folder above all, so the
//! backup stands in; and with neither readable nothing is assumed and
//! nothing is written.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::opened::{bare_key, key, ScenarioRef};

const SETTINGS_FILE: &str = "settings.json";
const BACKUP_FILE: &str = "settings.json.bak";

/// Environment variable that relocates *all* app state — settings and plans
/// alike — under one throwaway root. Set it and the app never reads or
/// writes the real plans directory, which is what makes it safe to run
/// against demo data for screenshots, or to try the app without touching
/// your own finances.
///
/// It has to cover the config dir too, not just the plans dir: settings.json
/// is where a user's chosen plans location is recorded, so redirecting only
/// the plans dir would let a real settings.json point the run straight back
/// at real data.
pub const DATA_ROOT_ENV: &str = "RETIREMENT_DATA_DIR";

/// The data-root override in effect, if any.
pub fn data_root_override() -> Option<PathBuf> {
    data_root_from(std::env::var_os(DATA_ROOT_ENV))
}

/// Split from `data_root_override` so the parsing is testable without
/// mutating process environment, which races under a parallel test runner.
fn data_root_from(raw: Option<std::ffi::OsString>) -> Option<PathBuf> {
    raw.filter(|v| !v.is_empty()).map(PathBuf::from)
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SettingsFile {
    /// Absolute path to the user-chosen plans directory. `None` means "use
    /// the computed default" (Documents/Retirement Planner, or the Linux
    /// fallback).
    plans_dir: Option<PathBuf>,
    /// Id of the scenario shown on launch. `None` means "use whichever plan
    /// `load_plan` falls back to" (the first stored plan, or none at all).
    #[serde(default)]
    active_plan_id: Option<String>,
    /// Id of that scenario's household. `None` in settings saved before #302,
    /// which gave the scenario's id alone. Kept apart from it so that an older
    /// version still finds the scenario by the field it knows.
    #[serde(default)]
    active_household_id: Option<String>,
    /// Monte Carlo paths per run. `None` means `DEFAULT_MONTE_CARLO_PATHS`,
    /// which is also what every settings.json written before this field
    /// existed deserializes to.
    #[serde(default)]
    monte_carlo_paths: Option<u32>,
}

fn settings_path(config_dir: &Path) -> PathBuf {
    config_dir.join(SETTINGS_FILE)
}

fn backup_path(config_dir: &Path) -> PathBuf {
    config_dir.join(BACKUP_FILE)
}

/// One settings file, or `None` when there is none.
fn read_file(path: &Path) -> Result<Option<SettingsFile>, String> {
    match fs::read_to_string(path) {
        Ok(json) => serde_json::from_str(&json)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// The settings in force: the defaults on a new install, and the backup's
/// when settings.json is there but can't be read.
fn read(config_dir: &Path) -> Result<SettingsFile, String> {
    let path = settings_path(config_dir);
    match read_file(&path) {
        Ok(found) => Ok(found.unwrap_or_default()),
        Err(error) => match read_file(&backup_path(config_dir)) {
            Ok(Some(backup)) => Ok(backup),
            _ => Err(format!(
                "The settings file can't be read, and there is no backup that can, so \
                 the app doesn't know which folder your plans are in. Nothing was \
                 changed. Repair {path}, or delete it to start from the default folder, \
                 then reopen the app. ({error})",
                path = path.display()
            )),
        },
    }
}

/// Writes `contents` to a temporary file and renames it over `path`, so a
/// crash leaves the old file or the new one, never part of one.
fn replace(path: &Path, contents: &str) -> Result<(), String> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, contents).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| format!("replacing {}: {e}", path.display()))
}

fn write(config_dir: &Path, settings: &SettingsFile) -> Result<(), String> {
    fs::create_dir_all(config_dir)
        .map_err(|e| format!("creating {}: {e}", config_dir.display()))?;
    let json =
        serde_json::to_string_pretty(settings).map_err(|e| format!("serializing settings: {e}"))?;
    replace(&settings_path(config_dir), &json)?;
    // A second copy of these settings, not of the ones before them: an older
    // one could name a folder the plans have since moved from. The settings
    // are saved by now, so failing here is not an error, but a backup left
    // out of date is removed.
    let backup = backup_path(config_dir);
    if replace(&backup, &json).is_err() {
        let _ = fs::remove_file(&backup);
    }
    Ok(())
}

/// The default plans directory: `<Documents>/Retirement Planner`, or on
/// systems where Documents can't be resolved (e.g. Linux without XDG
/// user-dirs configured), `<home>/RetirementPlanner`.
pub fn default_plans_dir(
    document_dir: Option<PathBuf>,
    home_dir: Option<PathBuf>,
) -> Result<PathBuf, String> {
    if let Some(docs) = document_dir {
        return Ok(docs.join("Retirement Planner"));
    }
    home_dir
        .map(|h| h.join("RetirementPlanner"))
        .ok_or_else(|| "could not resolve a Documents or home directory".to_string())
}

/// The plans directory actually in effect: the user's explicit choice if
/// one has been set, else `default`. An error when the settings can't be
/// read, so no command goes on to work in a folder the user may have left.
///
/// The folder itself may be missing. Anything that reads or writes plans
/// wants `existing_plans_dir`.
pub fn effective_plans_dir(config_dir: &Path, default: &Path) -> Result<PathBuf, String> {
    Ok(read(config_dir)?
        .plans_dir
        .unwrap_or_else(|| default.to_path_buf()))
}

/// `effective_plans_dir`, refused when that folder should be there and isn't
/// (#242). Recreating it would hide that the plans are on a drive that isn't
/// connected, or in a folder that was renamed.
pub fn existing_plans_dir(config_dir: &Path, default: &Path) -> Result<PathBuf, String> {
    let dir = effective_plans_dir(config_dir, default)?;
    if plans_dir_missing(config_dir, &dir)? {
        return Err(format!(
            "The folder your plans are kept in is missing: {}. It may be on a drive that \
             isn't connected, or have been moved or renamed. Nothing was created or changed.",
            dir.display()
        ));
    }
    Ok(dir)
}

/// Whether `dir`, the plans directory in effect, has gone missing. On a first
/// launch it isn't there yet, which is not the same thing.
pub fn plans_dir_missing(config_dir: &Path, dir: &Path) -> Result<bool, String> {
    let gone = matches!(fs::metadata(dir), Err(e) if e.kind() == io::ErrorKind::NotFound);
    Ok(gone && used_before(config_dir)?)
}

/// Whether the app has had plans on this machine: the user chose a folder
/// for them, or has opened one.
pub fn used_before(config_dir: &Path) -> Result<bool, String> {
    let settings = read(config_dir)?;
    Ok(settings.plans_dir.is_some() || settings.active_plan_id.is_some())
}

pub fn set_plans_dir(config_dir: &Path, dir: &Path) -> Result<(), String> {
    let mut settings = read(config_dir)?;
    settings.plans_dir = Some(dir.to_path_buf());
    write(config_dir, &settings)
}

/// The scenario to show on launch, if one has been chosen; `None` defers to
/// `load_plan`'s default (the first stored plan, or none at all). A key, which
/// is the scenario's id alone when that is all the settings hold.
pub fn active_plan_id(config_dir: &Path) -> Option<String> {
    let settings = read(config_dir).ok()?;
    let id = settings.active_plan_id?;
    Some(match settings.active_household_id {
        Some(household) => key(&household, &id),
        None => bare_key(&id),
    })
}

/// Records the scenario `id`, a key, as the one to show on launch.
pub fn set_active_plan_id(config_dir: &Path, id: &str) -> Result<(), String> {
    let mut settings = read(config_dir)?;
    let active = ScenarioRef::from(id);
    settings.active_plan_id = Some(active.id);
    settings.active_household_id = active.household;
    write(config_dir, &settings)
}

/// Monte Carlo paths per run when the user has not chosen. Raised from the
/// 1,000 that was hardcoded in the frontend: at 1,000 the binomial standard
/// error near a 90% success rate is about a full percentage point, so the
/// headline could not honestly be stated to better than a couple of points.
pub const DEFAULT_MONTE_CARLO_PATHS: u32 = 5_000;

/// Hard ceiling, enforced here rather than only in the UI.
///
/// Above `AUTO_RUN_MAX_MONTE_CARLO_PATHS` a run is on demand, reports
/// progress, and can be cancelled (#91), so the ceiling is set by memory and
/// patience rather than by edit latency: the engine keeps one `f64` per path
/// per period for the percentile pass, ~48 MB at this count, and a run takes
/// over a second in release against the seed plan.
pub const MAX_MONTE_CARLO_PATHS: u32 = 100_000;

/// The most paths that still re-run automatically after every edit. Above
/// this an edit marks the last result stale and the user runs when ready.
///
/// A constant rather than a measured budget, deliberately — predictable
/// beats adaptive for a threshold the UI has to explain. 10,000 paths is
/// ~140 ms in release against the seed plan, and a superseded run is
/// cancelled rather than left to finish, so the cost of a burst of edits is
/// one run after the last keystroke. A screen that runs several plans counts
/// the paths of all of them, so at twice the default path count a fresh
/// install stays always-on, comparing two plans included.
pub const AUTO_RUN_MAX_MONTE_CARLO_PATHS: u32 = 10_000;

/// Minimum: below this the success rate is too coarse to mean anything.
pub const MIN_MONTE_CARLO_PATHS: u32 = 100;

/// Paths per Monte Carlo run, resolved — callers never see the `None`, so
/// the default lives here rather than being duplicated in the frontend.
pub fn monte_carlo_paths(config_dir: &Path) -> u32 {
    read(config_dir)
        .ok()
        .and_then(|s| s.monte_carlo_paths)
        .map(clamp_monte_carlo_paths)
        .unwrap_or(DEFAULT_MONTE_CARLO_PATHS)
}

pub fn set_monte_carlo_paths(config_dir: &Path, paths: u32) -> Result<(), String> {
    let mut settings = read(config_dir)?;
    settings.monte_carlo_paths = Some(clamp_monte_carlo_paths(paths));
    write(config_dir, &settings)
}

/// Clamped on the way in *and* on the way out: a settings.json hand-edited to
/// 10,000,000 must not be able to hang the app.
pub fn clamp_monte_carlo_paths(paths: u32) -> u32 {
    paths.clamp(MIN_MONTE_CARLO_PATHS, MAX_MONTE_CARLO_PATHS)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "retirement-settings-test-{tag}-{}",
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

    #[test]
    fn data_root_unset_is_none() {
        assert_eq!(data_root_from(None), None);
    }

    #[test]
    fn data_root_empty_is_none() {
        // An exported-but-empty var means "not set", not "use the cwd".
        assert_eq!(data_root_from(Some(std::ffi::OsString::from(""))), None);
    }

    #[test]
    fn data_root_set_is_used() {
        assert_eq!(
            data_root_from(Some(std::ffi::OsString::from("/tmp/demo"))),
            Some(PathBuf::from("/tmp/demo"))
        );
    }

    #[test]
    fn default_plans_dir_prefers_documents() {
        let docs = PathBuf::from("/Users/test/Documents");
        let home = PathBuf::from("/Users/test");
        assert_eq!(
            default_plans_dir(Some(docs), Some(home)).unwrap(),
            PathBuf::from("/Users/test/Documents/Retirement Planner")
        );
    }

    #[test]
    fn default_plans_dir_falls_back_to_home() {
        let home = PathBuf::from("/home/test");
        assert_eq!(
            default_plans_dir(None, Some(home)).unwrap(),
            PathBuf::from("/home/test/RetirementPlanner")
        );
    }

    #[test]
    fn default_plans_dir_errors_with_neither() {
        assert!(default_plans_dir(None, None).is_err());
    }

    #[test]
    fn effective_dir_falls_back_to_default_when_unset() {
        let config = TempDir::new("unset");
        let default = PathBuf::from("/default/plans");
        assert_eq!(effective_plans_dir(&config.0, &default).unwrap(), default);
    }

    #[test]
    fn set_plans_dir_persists_and_is_read_back() {
        let config = TempDir::new("roundtrip");
        let default = PathBuf::from("/default/plans");
        let chosen = PathBuf::from("/custom/plans");

        set_plans_dir(&config.0, &chosen).unwrap();
        assert_eq!(effective_plans_dir(&config.0, &default).unwrap(), chosen);
    }

    /// Keeps the first half of the file, as a write cut off partway would.
    fn truncate(path: &Path) {
        let json = fs::read_to_string(path).unwrap();
        fs::write(path, &json[..json.len() / 2]).unwrap();
    }

    fn in_use(config: &TempDir) -> Result<PathBuf, String> {
        effective_plans_dir(&config.0, Path::new("/default/plans"))
    }

    #[test]
    fn a_truncated_settings_file_keeps_the_chosen_folder() {
        let config = TempDir::new("truncated");
        // Moved twice, and damaged straight after the second move: the
        // backup has to name the folder the plans are in now, not the one
        // they were in before.
        set_plans_dir(&config.0, Path::new("/first/plans")).unwrap();
        set_plans_dir(&config.0, Path::new("/custom/plans")).unwrap();
        truncate(&settings_path(&config.0));

        assert_eq!(in_use(&config).unwrap(), PathBuf::from("/custom/plans"));
    }

    #[test]
    fn a_save_after_falling_back_keeps_what_the_backup_held() {
        let config = TempDir::new("fallback-save");
        set_plans_dir(&config.0, Path::new("/custom/plans")).unwrap();
        set_active_plan_id(&config.0, "sell-the-home").unwrap();
        // A crash can also leave the file empty.
        fs::write(settings_path(&config.0), "").unwrap();

        set_monte_carlo_paths(&config.0, 10_000).unwrap();

        // Repaired from the backup, which was not overwritten by the damage.
        for path in [settings_path(&config.0), backup_path(&config.0)] {
            let saved = read_file(&path).unwrap().unwrap();
            assert_eq!(saved.plans_dir, Some(PathBuf::from("/custom/plans")));
            assert_eq!(saved.active_plan_id.as_deref(), Some("sell-the-home"));
            assert_eq!(saved.monte_carlo_paths, Some(10_000));
        }
    }

    /// With and without a backup: an install from before there was one has
    /// none until it next saves.
    #[test]
    fn settings_that_cannot_be_read_are_reported_and_left_alone() {
        for backup in [None, Some("{\"plans_dir\": ")] {
            let config = TempDir::new("unreadable");
            fs::write(settings_path(&config.0), "{\"plans_dir\": \"/cus").unwrap();
            if let Some(json) = backup {
                fs::write(backup_path(&config.0), json).unwrap();
            }

            let error = in_use(&config).unwrap_err();
            assert!(error.contains("can't be read"), "{error}");
            assert!(error.contains("settings.json"), "{error}");

            assert!(set_plans_dir(&config.0, Path::new("/other")).is_err());
            assert!(set_active_plan_id(&config.0, "sell-the-home").is_err());
            assert!(set_monte_carlo_paths(&config.0, 10_000).is_err());
            assert_eq!(
                fs::read_to_string(settings_path(&config.0)).unwrap(),
                "{\"plans_dir\": \"/cus"
            );
            assert_eq!(
                fs::read_to_string(backup_path(&config.0)).ok().as_deref(),
                backup
            );
        }
    }

    /// No settings file is a new install, whatever else is in the folder.
    #[test]
    fn a_missing_settings_file_is_a_new_install() {
        let config = TempDir::new("missing");
        let never_made = config.0.join("config");
        let default = PathBuf::from("/default/plans");
        assert_eq!(effective_plans_dir(&never_made, &default).unwrap(), default);

        // Deleting settings.json to start over is not undone by the backup.
        set_plans_dir(&config.0, Path::new("/custom/plans")).unwrap();
        fs::remove_file(settings_path(&config.0)).unwrap();
        assert_eq!(in_use(&config).unwrap(), default);
    }

    #[test]
    fn a_save_leaves_the_file_and_its_backup_and_nothing_else() {
        let config = TempDir::new("files");
        set_active_plan_id(&config.0, "sell-the-home").unwrap();
        set_active_plan_id(&config.0, "base-plan").unwrap();

        let mut names: Vec<String> = fs::read_dir(&config.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, [SETTINGS_FILE, BACKUP_FILE]);
    }

    #[test]
    fn active_plan_id_unset_by_default() {
        let config = TempDir::new("active-unset");
        assert_eq!(active_plan_id(&config.0), None);
    }

    #[test]
    fn set_active_plan_id_persists_and_is_read_back() {
        let config = TempDir::new("active-roundtrip");
        set_active_plan_id(&config.0, "sell-the-home").unwrap();
        assert_eq!(active_plan_id(&config.0), Some("sell-the-home".to_string()));
    }

    #[test]
    fn set_plans_dir_preserves_active_plan_id() {
        let config = TempDir::new("independent-fields");
        set_active_plan_id(&config.0, "sell-the-home").unwrap();
        set_plans_dir(&config.0, &PathBuf::from("/custom/plans")).unwrap();
        assert_eq!(active_plan_id(&config.0), Some("sell-the-home".to_string()));
    }

    #[test]
    fn monte_carlo_paths_defaults_when_unset() {
        let config = TempDir::new("mc-unset");
        assert_eq!(monte_carlo_paths(&config.0), DEFAULT_MONTE_CARLO_PATHS);
    }

    #[test]
    fn set_monte_carlo_paths_persists_and_is_read_back() {
        let config = TempDir::new("mc-roundtrip");
        set_monte_carlo_paths(&config.0, 10_000).unwrap();
        assert_eq!(monte_carlo_paths(&config.0), 10_000);
    }

    #[test]
    fn monte_carlo_paths_are_clamped_to_the_supported_range() {
        let config = TempDir::new("mc-clamp");
        set_monte_carlo_paths(&config.0, 10_000_000).unwrap();
        assert_eq!(monte_carlo_paths(&config.0), MAX_MONTE_CARLO_PATHS);

        set_monte_carlo_paths(&config.0, 0).unwrap();
        assert_eq!(monte_carlo_paths(&config.0), MIN_MONTE_CARLO_PATHS);
    }

    #[test]
    fn set_monte_carlo_paths_preserves_the_other_settings() {
        let config = TempDir::new("mc-independent");
        let chosen = PathBuf::from("/custom/plans");
        set_plans_dir(&config.0, &chosen).unwrap();
        set_active_plan_id(&config.0, "sell-the-home").unwrap();
        set_monte_carlo_paths(&config.0, 10_000).unwrap();

        assert_eq!(
            effective_plans_dir(&config.0, &PathBuf::from("/default")).unwrap(),
            chosen
        );
        assert_eq!(active_plan_id(&config.0), Some("sell-the-home".to_string()));
    }

    #[test]
    fn set_plans_dir_preserves_monte_carlo_paths() {
        let config = TempDir::new("mc-independent-2");
        set_monte_carlo_paths(&config.0, 10_000).unwrap();
        set_plans_dir(&config.0, &PathBuf::from("/custom/plans")).unwrap();
        assert_eq!(monte_carlo_paths(&config.0), 10_000);
    }

    #[test]
    fn set_active_plan_id_preserves_plans_dir() {
        let config = TempDir::new("independent-fields-2");
        let chosen = PathBuf::from("/custom/plans");
        set_plans_dir(&config.0, &chosen).unwrap();
        set_active_plan_id(&config.0, "sell-the-home").unwrap();
        assert_eq!(
            effective_plans_dir(&config.0, &PathBuf::from("/default")).unwrap(),
            chosen
        );
    }

    /// #242: a first launch, a chosen folder that has gone, and a default
    /// one that has, told apart.
    #[test]
    fn a_folder_is_missing_only_once_the_app_has_been_used() {
        let config = TempDir::new("missing-folder");
        let default = config.0.join("Documents").join("Retirement Planner");
        let ask = || existing_plans_dir(&config.0, &default);

        assert_eq!(ask().unwrap(), default, "a first launch");
        assert!(!used_before(&config.0).unwrap());

        set_active_plan_id(&config.0, "base-plan").unwrap();
        assert!(ask().unwrap_err().contains("Retirement Planner"));

        let chosen = config.0.join("Drive").join("Plans");
        set_plans_dir(&config.0, &chosen).unwrap();
        let error = ask().unwrap_err();
        assert!(error.contains(&chosen.display().to_string()), "{error}");
        assert!(plans_dir_missing(&config.0, &chosen).unwrap());
        assert!(!config.0.join("Drive").exists(), "asking creates nothing");

        fs::create_dir_all(&chosen).unwrap();
        assert_eq!(ask().unwrap(), chosen);
        assert!(!plans_dir_missing(&config.0, &chosen).unwrap());
    }

    #[test]
    fn the_active_plan_is_remembered_with_its_household() {
        let config = TempDir::new("active-household");
        set_active_plan_id(&config.0, "smiths/base-plan").unwrap();
        assert_eq!(
            active_plan_id(&config.0).as_deref(),
            Some("smiths/base-plan")
        );

        // An older version reads the field it knows, and finds an id there.
        let saved = read(&config.0).unwrap();
        assert_eq!(saved.active_plan_id.as_deref(), Some("base-plan"));
        assert_eq!(saved.active_household_id.as_deref(), Some("smiths"));
    }

    #[test]
    fn settings_from_an_older_version_give_the_scenario_alone() {
        let config = TempDir::new("active-older");
        fs::create_dir_all(&config.0).unwrap();
        let older =
            r#"{ "plans_dir": null, "active_plan_id": "base-plan", "monte_carlo_paths": null }"#;
        fs::write(settings_path(&config.0), older).unwrap();
        assert_eq!(active_plan_id(&config.0).as_deref(), Some("base-plan"));
    }
}
