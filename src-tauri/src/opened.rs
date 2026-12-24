//! Which scenario a command is about, and which file its plan came from
//! (#302).
//!
//! A scenario's id is only unique within its household. The app never gives
//! one out twice, but ids come from names ("Base plan" is `base-plan`), so
//! plan files from two computers in one folder can easily share them. A
//! scenario is therefore identified by its household's id and its own
//! together. The household's is unique among the files in use, since only one
//! file per household is (`storage::sort_households`).
//!
//! The frontend holds the two as one string, the [`key`], and treats it as
//! opaque: it is the `id` of every `Plan` and `PlanSummary` a command sends,
//! and what comes back as the `id` of every command. Files, snapshots and
//! `settings.json` never hold a key, only the ids themselves.
//!
//! Even both ids don't say that the file under them is still the one the plan
//! was opened from: a sync service can put another in its place while the app
//! is open. [`Session`] remembers the file, and a change is refused when it
//! would land in a different one.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};

use engine::model::{HouseholdFile, HouseholdId, Plan, PlanId, YearMonth};

use crate::storage;

const SEPARATOR: char = '/';

/// The one string the frontend knows a scenario by. Every pair of ids has its
/// own: a separator within an id, which only a hand-edited file can have, is
/// escaped.
pub fn key(household: &str, scenario: &str) -> String {
    format!("{}{SEPARATOR}{}", escaped(household), escaped(scenario))
}

/// The key of a scenario whose household isn't known: its id alone, which is
/// what settings saved before #302 hold.
pub fn bare_key(scenario: &str) -> String {
    escaped(scenario)
}

fn escaped(id: &str) -> String {
    id.replace('%', "%25").replace(SEPARATOR, "%2F")
}

fn unescaped(id: &str) -> String {
    id.replace("%2F", "/").replace("%25", "%")
}

/// The scenario a command is about, read from the key it was given.
#[derive(Clone)]
pub struct ScenarioRef<'a> {
    /// `None` when only the scenario's id is known. That finds a scenario as
    /// long as one household holds the id; see `storage::find`.
    pub household: Option<HouseholdId>,
    pub id: PlanId,
    /// Where the file the plan came from is looked up. `None` leaves that
    /// unchecked.
    pub session: Option<&'a Session>,
}

impl ScenarioRef<'_> {
    /// `plan`, a scenario of the same household, as the frontend is to know it.
    pub fn keyed(&self, mut plan: Plan) -> Plan {
        plan.id = match &self.household {
            Some(household) => key(household, &plan.id),
            None => bare_key(&plan.id),
        };
        plan
    }
}

impl From<&str> for ScenarioRef<'_> {
    fn from(key: &str) -> Self {
        let (household, id) = match key.split_once(SEPARATOR) {
            Some((household, id)) => (Some(unescaped(household)), id),
            None => (None, key),
        };
        ScenarioRef {
            household,
            id: unescaped(id),
            session: None,
        }
    }
}

impl From<&String> for ScenarioRef<'_> {
    fn from(key: &String) -> Self {
        key.as_str().into()
    }
}

impl<'a> From<&ScenarioRef<'a>> for ScenarioRef<'a> {
    fn from(at: &ScenarioRef<'a>) -> Self {
        at.clone()
    }
}

/// Who a household file is about: whether it is the example, and each
/// person's id and birth month. The same measure `migrate::group_key` takes
/// of whether two plans are of one household, since two that share their ids
/// can differ in nothing else that says so.
type People = (bool, BTreeSet<(String, YearMonth)>);

fn people(file: &HouseholdFile) -> People {
    let who = file.people.iter().map(|p| (p.id.clone(), p.birth));
    (file.sample, who.collect())
}

/// A household file as the app last read or wrote it.
#[derive(Clone)]
struct Seen {
    /// Its name within the plans folder.
    file: String,
    people: People,
    contents: Option<Vec<u8>>,
}

impl Seen {
    fn at(path: &Path, file: &HouseholdFile) -> Self {
        Seen {
            file: storage::name_of(path),
            people: people(file),
            contents: fs::read(path).ok(),
        }
    }
}

#[derive(Default)]
struct Files {
    /// Each household as it was last read for the frontend, or written.
    latest: BTreeMap<HouseholdId, Seen>,
    /// The open plan's household, as it was when the plan was opened or as
    /// the app last wrote it. Apart from `latest`, because a screen also
    /// loads the household's other scenarios, and that must not make a file
    /// that has taken the first one's place look like the one that was opened.
    open: Option<(HouseholdId, Seen)>,
}

/// Which file each plan the frontend holds was read from, since launch or the
/// last change of folder.
#[derive(Default)]
pub struct Session(Mutex<Files>);

impl Session {
    fn files(&self) -> MutexGuard<'_, Files> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The scenario `key` names, to be checked against this session.
    pub fn at(&self, key: &str) -> ScenarioRef<'_> {
        ScenarioRef {
            session: Some(self),
            ..key.into()
        }
    }

    /// A scenario was read from `path` for the frontend.
    pub(crate) fn read(&self, path: &Path, file: &HouseholdFile) {
        let seen = Seen::at(path, file);
        self.files().latest.insert(file.id.clone(), seen);
    }

    /// The plan last read from `household` is the one open now.
    pub fn opened(&self, household: &str) {
        let mut files = self.files();
        let seen = files.latest.get(household).cloned();
        files.open = seen.map(|seen| (household.to_string(), seen));
    }

    /// The app has just written `file` to `path`.
    pub(crate) fn wrote(&self, path: &Path, file: &HouseholdFile) {
        let seen = Seen::at(path, file);
        let mut files = self.files();
        if let Some((_, open)) = files.open.as_mut().filter(|(id, _)| *id == file.id) {
            *open = seen.clone();
        }
        files.latest.insert(file.id.clone(), seen);
    }

    /// Forgets every file, as at launch.
    pub fn start_over(&self) {
        *self.files() = Files::default();
    }

    fn seen(&self, household: &str) -> Option<Seen> {
        let files = self.files();
        match &files.open {
            Some((id, seen)) if id == household => Some(seen.clone()),
            _ => files.latest.get(household).cloned(),
        }
    }

    /// The name of the file `household` was read from.
    pub(crate) fn file_of(&self, household: &str) -> Option<String> {
        self.seen(household).map(|seen| seen.file)
    }

    /// Whether the file at `path` says something else than when the app last
    /// read or wrote `household`.
    pub(crate) fn changed_outside(&self, household: &str, path: &Path) -> bool {
        self.seen(household)
            .is_some_and(|seen| seen.contents != fs::read(path).ok())
    }

    /// Why `file`, read from `path`, may not be changed: it isn't the one the
    /// frontend's plan came from. `present` names the files in the folder.
    ///
    /// A file that was only renamed is still the same one. An edit made to it
    /// outside the app doesn't make it another, unless it is about other
    /// people by now.
    pub(crate) fn refuse(
        &self,
        path: &Path,
        file: &HouseholdFile,
        present: &[String],
    ) -> Option<String> {
        let seen = self.seen(&file.id)?;
        let found = storage::name_of(path);
        let was = &seen.file;
        if found != *was {
            if present.contains(was) {
                return Some(format!(
                    "The plan was opened from “{was}”, but the app now uses “{found}” in the \
                     plans folder, which holds the same household. Nothing was changed in \
                     either. Move the one you don't need out of the folder and try again."
                ));
            }
            if seen.contents != fs::read(path).ok() {
                return Some(format!(
                    "The plan was opened from “{was}”, which is no longer in the plans folder. \
                     “{found}” holds the same household but isn't the same file, so nothing was \
                     changed in it. Put “{was}” back and try again, or quit and reopen the app \
                     to use “{found}”."
                ));
            }
        } else if seen.people != people(file) {
            return Some(format!(
                "“{found}” in the plans folder has been replaced since the plan was opened: it is \
                 about other people now. Nothing was changed in it. Put the earlier file back \
                 and try again, or quit and reopen the app to use the new one."
            ));
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(key: &str) -> (Option<String>, String) {
        let at = ScenarioRef::from(key);
        (at.household, at.id)
    }

    #[test]
    fn a_key_gives_back_both_ids() {
        for (household, scenario) in [
            ("my-household", "base-plan"),
            ("a/b", "c"),
            ("a", "b/c"),
            ("a%2Fb", "c%"),
            ("", "c"),
        ] {
            assert_eq!(
                ids(&key(household, scenario)),
                (Some(household.to_string()), scenario.to_string())
            );
        }
        assert_ne!(key("a/b", "c"), key("a", "b/c"));
    }

    #[test]
    fn an_id_alone_names_no_household() {
        for scenario in ["base-plan", "a/b", "50%"] {
            assert_eq!(ids(&bare_key(scenario)), (None, scenario.to_string()));
        }
    }
}
