//! An upgrade does not change a saved plan's projection (CLAUDE.md, #282).
//!
//! `fixtures/demo/released/<tag>.yaml` is the demo household exactly as that
//! release committed it, copied byte for byte from
//! `git show <tag>:fixtures/demo/demo-household.yaml`. Beside each,
//! `<tag>.csv` pins what every scenario in it projects to today: year-end net
//! worth in whole nominal dollars, one column per scenario. The files are
//! loaded the way the app loads them at launch, so a wrong `serde` default or
//! migration moves a pinned number.
//!
//! **The `.yaml` files are never regenerated or edited.** `demo_fixtures.rs`
//! writes today's schema, which spells out every field; these keep lacking the
//! fields their release did not have, and that is what they test. If one stops
//! loading, the loader is what broke. They are the invented demo household, so
//! the privacy rule is met.
//!
//! The pins are updated by their own command, which writes only the `.csv`
//! files:
//!
//! ```text
//! UPDATE_RELEASED_PINS=1 cargo test -p retirement released_files
//! ```
//!
//! Use it only when an engine change is *meant* to move what old plans project:
//! a fix for a real error, decided as one. The CSV diff then says which plans
//! moved, and the PR body and release notes say by how much. A failure caused
//! by a new field's default, or by a migration, is the bug this test is for —
//! fix the default, not the pins. A speed-up or refactor must move nothing.
//!
//! A release whose demo file differs from the newest one here adds its copy: a
//! line in `RELEASED`, the `.yaml` from the tag, then the command above.

use std::fs;
use std::path::{Path, PathBuf};

use engine::model::TaxFigures;

use crate::{migrate, storage};

struct Released {
    /// The first release with this file, and its name here.
    tag: &'static str,
    /// Every release that committed this file.
    releases: &'static str,
    scenarios: usize,
}

const fn released(tag: &'static str, releases: &'static str, scenarios: usize) -> Released {
    Released {
        tag,
        releases,
        scenarios,
    }
}

const RELEASED: &[Released] = &[
    released("v0.6", "v0.6", 4),
    released("v0.7", "v0.7", 5),
    released("v0.8", "v0.8 and v0.9", 5),
    released("v1.0", "v1.0", 6),
    released("v1.1", "v1.1", 6),
    released("v1.2", "v1.2", 6),
    released("v1.3", "v1.3", 6),
    released("v1.4", "v1.4 to v1.6", 7),
    released("v1.7", "v1.7", 7),
];

/// How far a figure may sit from its whole-dollar pin. Rounding accounts for
/// half a dollar; the rest is far more than the last-bit differences between
/// macOS and Linux (see `same_row` in `demo_fixtures.rs`).
const TOLERANCE: f64 = 1.0;

fn released_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/demo/released")
}

/// A throwaway storage root, removed when the test ends.
struct TempBase(PathBuf);

impl TempBase {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "retirement-released-test-{tag}-{}",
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

/// Opens a released file as the app would — startup, then each scenario by id
/// — and returns the pin table it projects to.
fn project(released: &Released) -> String {
    let tag = released.tag;
    let base = TempBase::new(tag);
    let path = storage::household_path(&base.0, "demo-household");
    fs::create_dir_all(storage::plans_dir(&base.0)).unwrap();
    fs::copy(released_dir().join(format!("{tag}.yaml")), &path)
        .unwrap_or_else(|e| panic!("copying {tag}.yaml: {e}"));

    // `list_plans` skips a file that does not parse, so ask for the reason
    // here first.
    storage::load_household_file(&path)
        .unwrap_or_else(|e| panic!("the {tag} file no longer opens: {e}"));
    migrate::open_at_startup(
        &base.0,
        || unreachable!("the plans folder exists"),
        None,
        true,
    )
    .unwrap_or_else(|e| panic!("startup fails on the {tag} file: {e}"));

    let summaries = storage::list_plans(&base.0).expect("listing plans");
    assert_eq!(
        summaries.len(),
        released.scenarios,
        "the {tag} file ({}) lost or gained a scenario",
        released.releases
    );

    let figures = TaxFigures::tax_year_2026();
    let columns: Vec<(String, Vec<(i32, f64)>)> = summaries
        .into_iter()
        .map(|summary| {
            let plan = storage::load_plan(&base.0, &summary.id)
                .unwrap_or_else(|e| panic!("{tag} {}: {e}", summary.id));
            assert_eq!(plan.validate(), vec![], "{tag} {}", summary.id);
            let net_worth = engine::run_deterministic(&plan, &figures)
                .snapshots
                .iter()
                .map(|s| (s.period_start.year, s.net_worth))
                .collect();
            (summary.id, net_worth)
        })
        .collect();

    let mut years: Vec<i32> = columns
        .iter()
        .flat_map(|(_, rows)| rows.iter().map(|(year, _)| *year))
        .collect();
    years.sort_unstable();
    years.dedup();

    let mut table = String::from("year");
    for (id, _) in &columns {
        table.push(',');
        table.push_str(id);
    }
    table.push('\n');
    for year in years {
        table.push_str(&year.to_string());
        for (_, rows) in &columns {
            table.push(',');
            if let Some((_, net_worth)) = rows.iter().find(|(y, _)| *y == year) {
                // `+ 0.0` so a figure just under zero is not written "-0".
                table.push_str(&format!("{:.0}", net_worth.round() + 0.0));
            }
        }
        table.push('\n');
    }
    table
}

/// Where two pin tables disagree, one line per scenario that moved; empty when
/// they agree.
fn differences(actual: &str, pinned: &str) -> Vec<String> {
    let rows = |table: &str| -> Vec<Vec<String>> {
        table
            .lines()
            .map(|line| line.split(',').map(str::to_string).collect())
            .collect()
    };
    let (actual, pinned) = (rows(actual), rows(pinned));
    let shape = |table: &[Vec<String>]| -> (Vec<String>, Vec<(String, usize)>) {
        (
            table.first().cloned().unwrap_or_default(),
            table
                .iter()
                .map(|row| (row[0].clone(), row.len()))
                .collect(),
        )
    };
    if shape(&actual) != shape(&pinned) {
        return vec!["the scenarios or years differ from the pinned table".to_string()];
    }

    let agrees = |a: &str, p: &str| match (a.parse::<f64>(), p.parse::<f64>()) {
        (Ok(a), Ok(p)) => (a - p).abs() <= TOLERANCE,
        _ => a == p,
    };
    let last = actual.len() - 1;
    (1..actual[0].len())
        .filter_map(|column| {
            let row = (1..=last).find(|&r| !agrees(&actual[r][column], &pinned[r][column]))?;
            Some(format!(
                "{}: first moves in {} ({} pinned, {} now); final year {} pinned, {} now",
                actual[0][column],
                actual[row][0],
                pinned[row][column],
                actual[row][column],
                pinned[last][column],
                actual[last][column],
            ))
        })
        .collect()
}

#[test]
fn released_files_project_as_pinned() {
    let update = std::env::var("UPDATE_RELEASED_PINS").is_ok();
    let mut moved = Vec::new();
    for released in RELEASED {
        let actual = project(released);
        let path = released_dir().join(format!("{}.csv", released.tag));
        if update {
            fs::write(&path, &actual).expect("writing pins");
            continue;
        }
        let pinned = fs::read_to_string(&path).unwrap_or_else(|e| {
            panic!(
                "pins {} missing ({e}) — generate with \
                 UPDATE_RELEASED_PINS=1 cargo test -p retirement released_files",
                path.display()
            )
        });
        moved.extend(
            differences(&actual, &pinned)
                .into_iter()
                .map(|line| format!("  {} ({}) {line}", released.tag, released.releases)),
        );
    }
    assert!(
        moved.is_empty(),
        "saved plans from older releases now project differently:\n{}\n\
         A new field's default or a migration must not do this. If an engine \
         change is meant to, see the comment at the top of released_files.rs.",
        moved.join("\n")
    );
}

/// A file added to the folder and left out of `RELEASED` would test nothing.
#[test]
fn every_released_file_is_listed() {
    let mut found: Vec<String> = fs::read_dir(released_dir())
        .expect("released fixtures present")
        .map(|entry| entry.expect("readable entry").path())
        .filter(|path| path.extension().is_some_and(|e| e == "yaml"))
        .filter_map(|path| Path::file_stem(&path)?.to_str().map(str::to_string))
        .collect();
    found.sort();
    let listed: Vec<&str> = RELEASED.iter().map(|r| r.tag).collect();
    assert_eq!(found, listed);
}

/// No file from before v1.0 states `rule_of_55`, and the pins cannot see a
/// wrong default: nobody in those files retires between 55 and 59½. So check
/// what they load as.
#[test]
fn files_from_before_the_rule_of_55_elect_nothing() {
    for tag in ["v0.6", "v0.7", "v0.8"] {
        let path = released_dir().join(format!("{tag}.yaml"));
        assert!(
            !fs::read_to_string(&path).unwrap().contains("rule_of_55"),
            "{tag} states the field, so this would prove nothing"
        );
        let file = storage::load_household_file(&path).unwrap();
        for scenario in &file.scenarios {
            let plan = engine::model::compose(&file.household(), scenario).unwrap();
            assert!(
                plan.accounts.iter().all(|a| !a.rule_of_55),
                "{tag} {}: an account elects the Rule of 55",
                scenario.id
            );
        }
    }
}
