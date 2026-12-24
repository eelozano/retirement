//! The user's yearly tax figures: `tax-figures.yaml` at the root of the
//! storage folder, beside `plans/` rather than in it — every `.yaml` in
//! `plans/` is read as a household, and this file is not one.
//!
//! One file for every plan, because tax law does not vary by household. The
//! app writes it with the engine's built-in figures the first time it is
//! missing and never overwrites it after that, so a release that ships newer
//! built-ins does not move a user's numbers; deleting the file is how they
//! take the new ones. It is read on every projection — it is a few hundred
//! bytes — so an edit applies at the next recalculation without a restart.
//!
//! A file that cannot be used never stops a projection. The built-in figures
//! stand in and the reason is carried back to the settings window, which is
//! the one place the user is told.

use std::fs;
use std::path::{Path, PathBuf};

use engine::model::TaxFigures;

pub const FILE_NAME: &str = "tax-figures.yaml";

pub fn path(base: &Path) -> PathBuf {
    base.join(FILE_NAME)
}

/// The figures in force, and why they are the built-in ones when the file
/// could not be used.
pub struct Loaded {
    pub figures: TaxFigures,
    pub error: Option<String>,
}

/// Reads `tax-figures.yaml`, writing it from the built-in figures first if
/// it does not exist.
pub fn load(base: &Path) -> Loaded {
    let path = path(base);
    if !path.exists() {
        let figures = TaxFigures::built_in();
        let error = write(&path, &figures).err();
        return Loaded { figures, error };
    }
    match read(&path) {
        Ok(figures) => Loaded {
            figures,
            error: None,
        },
        Err(error) => Loaded {
            figures: TaxFigures::built_in(),
            error: Some(error),
        },
    }
}

/// Whether `base` has figures of its own that `load` would use.
pub fn usable(base: &Path) -> bool {
    read(&path(base)).is_ok()
}

fn read(path: &Path) -> Result<TaxFigures, String> {
    let yaml = fs::read_to_string(path).map_err(|e| format!("reading {}: {e}", path.display()))?;
    let figures: TaxFigures =
        serde_yaml_ng::from_str(&yaml).map_err(|e| format!("{FILE_NAME}: {e}"))?;
    let problems = figures.validate();
    if problems.is_empty() {
        Ok(figures)
    } else {
        Err(format!("{FILE_NAME}: {}", problems.join("; ")))
    }
}

/// Replaces `tax-figures.yaml` with `figures`, from the in-app editor.
/// Refuses figures `load` would reject, so a save can never leave the file
/// in the fallback state; the previous file is kept as `.yaml.bak`.
pub fn save(base: &Path, figures: &TaxFigures) -> Result<(), String> {
    let problems = figures.validate();
    if !problems.is_empty() {
        return Err(problems.join("; "));
    }
    write(&path(base), figures)
}

/// Written the way `storage::write_household` writes a plan: to a temporary
/// file renamed into place, with the file it replaces copied aside first.
fn write(path: &Path, figures: &TaxFigures) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("creating {}: {e}", dir.display()))?;
    }
    let yaml =
        serde_yaml_ng::to_string(figures).map_err(|e| format!("serializing tax figures: {e}"))?;
    let tmp = path.with_extension("yaml.tmp");
    fs::write(&tmp, format!("{}{yaml}", header()))
        .map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    if path.exists() {
        let bak = path.with_extension("yaml.bak");
        fs::copy(path, &bak).map_err(|e| format!("backing up {}: {e}", path.display()))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("replacing {}: {e}", path.display()))
}

/// What the file says about itself — the only documentation a person
/// editing it by hand is guaranteed to see.
fn header() -> String {
    let year = TaxFigures::built_in().tax_year;
    format!(
        "\
# Tax figures: the numbers that change every tax year.
#
# Every plan is projected with these. Each figure is indexed forward from
# tax_year at the plan's inflation rate, so this only needs updating when
# the IRS publishes a new year. The app reads it on every recalculation.
#
#   tax_year             The year every figure below is for.
#   federal              Standard deduction (and the additional amount for each
#                        filer aged 65 or older) and income-tax brackets,
#                        published each October or November (an IRS Revenue
#                        Procedure on inflation adjustments). up_to is the top
#                        of a bracket
#                        (null means no top, and only the last may be null);
#                        rate is a fraction, so 0.22 is 22%. Capital-gains
#                        brackets are shaped the same way.
#   contribution_limits  401(k)/403(b) (employer_plan), 457(b), IRA, SEP,
#                        SIMPLE and their catch-ups, published each October or
#                        November (an IRS Notice on cost-of-living
#                        adjustments). The HSA limits (hsa for self-only
#                        coverage, hsa_family for family) are published each
#                        spring.
#
# Fixed in the app rather than here: the Social Security taxability
# thresholds, the HSA $1,000 age-55 catch-up, and the RMD ages and table.
#
# The same figures can be edited under Settings > Tax figures, which
# rewrites this file (keeping the previous one as tax-figures.yaml.bak) and
# does not keep comments of your own. If this file can't be read, the app
# uses its built-in {year} figures and says why under Settings. Delete the
# file to go back to the built-in figures.

"
    )
}

/// Carries the file along with the plans, into a new storage folder or an
/// export. Never overwrites one already at the destination, which may be the
/// user's own. Returns whether it wrote a file.
pub fn copy(from_base: &Path, to_base: &Path) -> Result<bool, String> {
    let from = path(from_base);
    let to = path(to_base);
    if !from.exists() || to.exists() {
        return Ok(false);
    }
    fs::create_dir_all(to_base).map_err(|e| format!("creating {}: {e}", to_base.display()))?;
    crate::storage::copy_new(&from, &to)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempBase(PathBuf);

    impl TempBase {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "retirement-tax-figures-test-{tag}-{}",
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

    #[test]
    fn a_missing_file_is_written_with_the_built_in_figures() {
        let base = TempBase::new("missing");
        let loaded = load(&base.0);
        assert_eq!(loaded.figures, TaxFigures::built_in());
        assert!(loaded.error.is_none());

        let written = fs::read_to_string(path(&base.0)).unwrap();
        assert!(written.starts_with("# Tax figures"), "header first");
        assert_eq!(read(&path(&base.0)).unwrap(), TaxFigures::built_in());
    }

    #[test]
    fn an_edited_file_is_used_and_never_overwritten() {
        let base = TempBase::new("edited");
        // A 2026 file, so the line edited below is there whatever year the
        // built-in figures have moved on to.
        save(&base.0, &TaxFigures::tax_year_2026()).unwrap();
        let file = path(&base.0);
        let edited = fs::read_to_string(&file)
            .unwrap()
            .replace("single: 16100.0", "single: 17000.0");
        fs::write(&file, &edited).unwrap();

        let loaded = load(&base.0);
        assert!(loaded.error.is_none(), "{:?}", loaded.error);
        assert_eq!(loaded.figures.federal.standard_deduction.single, 17_000.0);
        assert_eq!(fs::read_to_string(&file).unwrap(), edited);
    }

    /// A file written before the age-65 additional deduction existed has no
    /// such figure. It must still load — a file that failed to parse would
    /// drop *every* figure to the built-in ones, silently discarding whatever
    /// the user had edited — and take the 2026 amount, the year the field
    /// arrived, not whatever year the built-in figures have reached since.
    #[test]
    fn a_file_from_before_the_additional_deduction_still_loads() {
        let base = TempBase::new("pre-65");
        save(&base.0, &TaxFigures::tax_year_2026()).unwrap();
        let file = path(&base.0);
        let written = fs::read_to_string(&file).unwrap();
        let mut lines = written.lines().peekable();
        let mut old = Vec::new();
        while let Some(line) = lines.next() {
            if line
                .trim_start()
                .starts_with("additional_standard_deduction_65:")
            {
                // Its two children go with it.
                lines.next();
                lines.next();
                continue;
            }
            old.push(line);
        }
        let old = old.join("\n").replace("single: 16100.0", "single: 17000.0");
        assert!(!old.contains("additional_standard_deduction_65"));
        fs::write(&file, &old).unwrap();

        let loaded = load(&base.0);
        assert!(loaded.error.is_none(), "{:?}", loaded.error);
        assert_eq!(loaded.figures.federal.standard_deduction.single, 17_000.0);
        assert_eq!(
            loaded.figures.federal.additional_standard_deduction_65,
            TaxFigures::tax_year_2026()
                .federal
                .additional_standard_deduction_65
        );
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            old,
            "left as the user had it"
        );
    }

    #[test]
    fn a_broken_file_falls_back_to_built_in_and_says_why() {
        let base = TempBase::new("broken");
        fs::write(path(&base.0), "tax_year: [not a year").unwrap();
        let loaded = load(&base.0);
        assert_eq!(loaded.figures, TaxFigures::built_in());
        assert!(loaded.error.unwrap().starts_with(FILE_NAME));
    }

    #[test]
    fn an_invalid_file_falls_back_and_names_the_problem() {
        let base = TempBase::new("invalid");
        let mut figures = TaxFigures::built_in();
        figures.contribution_limits.ira = -5.0;
        write(&path(&base.0), &figures).unwrap();

        let loaded = load(&base.0);
        assert_eq!(loaded.figures, TaxFigures::built_in());
        assert!(loaded.error.unwrap().contains("contribution_limits.ira"));
    }

    /// The file sits beside `plans/`, so the household scan never sees it.
    #[test]
    fn the_file_is_never_listed_as_a_plan() {
        let base = TempBase::new("not-a-plan");
        load(&base.0);
        assert!(path(&base.0).exists());
        assert!(crate::storage::list_plans(&base.0).unwrap().is_empty());
    }

    #[test]
    fn a_saved_file_reads_back_with_its_header() {
        let base = TempBase::new("save");
        let mut figures = TaxFigures::built_in();
        figures.tax_year = 2027;
        figures.contribution_limits.hsa = 4_500.0;
        save(&base.0, &figures).unwrap();

        let loaded = load(&base.0);
        assert!(loaded.error.is_none(), "{:?}", loaded.error);
        assert_eq!(loaded.figures, figures);
        assert!(fs::read_to_string(path(&base.0))
            .unwrap()
            .starts_with("# Tax figures"));
    }

    #[test]
    fn save_refuses_invalid_figures_and_leaves_the_file_alone() {
        let base = TempBase::new("save-invalid");
        load(&base.0);
        let before = fs::read_to_string(path(&base.0)).unwrap();

        let mut figures = TaxFigures::built_in();
        figures.contribution_limits.ira = -5.0;
        let error = save(&base.0, &figures).unwrap_err();
        assert!(error.contains("contribution_limits.ira"), "{error}");
        assert_eq!(fs::read_to_string(path(&base.0)).unwrap(), before);
    }

    #[test]
    fn save_keeps_the_previous_file() {
        let base = TempBase::new("save-bak");
        fs::write(path(&base.0), "# mine\ntax_year: [broken").unwrap();
        save(&base.0, &TaxFigures::built_in()).unwrap();
        assert_eq!(
            fs::read_to_string(path(&base.0).with_extension("yaml.bak")).unwrap(),
            "# mine\ntax_year: [broken"
        );
        assert!(!path(&base.0).with_extension("yaml.tmp").exists());
    }

    #[test]
    fn copy_carries_the_file_but_never_overwrites() {
        let from = TempBase::new("copy-from");
        let to = TempBase::new("copy-to");
        load(&from.0);
        assert!(copy(&from.0, &to.0).unwrap());
        assert_eq!(
            fs::read_to_string(path(&from.0)).unwrap(),
            fs::read_to_string(path(&to.0)).unwrap()
        );

        fs::write(path(&to.0), "theirs").unwrap();
        assert!(!copy(&from.0, &to.0).unwrap());
        assert_eq!(fs::read_to_string(path(&to.0)).unwrap(), "theirs");
    }
}
