//! Tests anchored to publications, not to the engine's own output (#154).
//!
//! Every expected value in this crate is **typed in from a primary source**
//! and cited beside it, or derived on paper in a comment from such values.
//! None is computed by calling the code under test. That is the whole
//! difference from the rest of the suite: a golden file or a test that asks
//! the tax model what the tax should be proves the engine has not changed,
//! not that it was ever right. Two federal tax errors (#142) got through on
//! exactly that.
//!
//! Each tax year's figures are a frozen `TaxFigures::tax_year_YYYY()` with
//! its own `tax_figures_YYYY.rs` and `worked_tax_years_YYYY.rs` here, and
//! `the_built_in_figures_are_the_latest_checked_year` says which one the app
//! ships. A new year is added, never retyped over the old one, and the
//! rest of the suite is written against a named year rather than
//! `built_in()`, so moving the built-ins breaks that one assertion and
//! nothing else. When a new statutory rule lands, its test goes
//! here.
//!
//! Sources, all verified against the documents themselves on 2026-10-03:
//! - IRS Rev. Proc. 2025-32 (2026 brackets, standard deduction, LTCG
//!   breakpoints, additional deduction for the aged)
//! - IRS Notice 2025-67 (2026 retirement plan limits)
//! - IRS Rev. Proc. 2025-19 (2026 HSA limits)
//! - IRS Publication 590-B (2025), Appendix B, Table III (Uniform Lifetime)
//! - IRS Publication 915 (2025), Worksheet 1 (taxable Social Security)
//! - 20 CFR 404.409 (full retirement age), 404.410 (early reduction),
//!   404.313 (delayed retirement credits)
//!
//! Verified against the documents on 2026-12-23:
//! - IRS Publication 525 (2025), "Retirement Plan Contributions" (employer
//!   money into a qualified plan)
//! - IRS Notice 2024-2, Q&A L-2 (designated Roth employer contributions)
//!
//! Verified against the documents on 2026-12-24:
//! - IRS Publication 969 (2025) (who may deduct an HSA contribution)
//! - Instructions for Form 8962 (2025), line 3, and Form 5329, Part I
//!
//! Verified against the documents on 2026-12-25:
//! - IRS Publication 590-B (2025), early distributions, Roth IRA ordering
//!   rules and the required beginning date
//! - IRS Publication 575 (2025), tax on early distributions and designated
//!   Roth accounts
//! - IRS Tax Topic 558 (457(b) plans)
//! - IRS Publication 915 (2026), Worksheet 1, for a single filer
//! - IRC 401(a)(9)(C)(v), and 89 FR 58644 (proposed, the 1959 cohort)
//! - 20 CFR 404.338, 404.410 and 404.313(e)
//! - SSA POMS RS 00615.301, .320 and .706 (widow(er)'s benefits)
//!
//! Verified against the Internal Revenue Bulletin on 2026-12-25:
//! - IRS Rev. Proc. 2026-35 (2027 brackets, standard deduction, LTCG
//!   breakpoints, additional deduction for the aged), IRB 2026-48
//! - IRS Notice 2026-66 (2027 retirement plan limits), IRB 2026-48
//! - IRS Rev. Proc. 2026-24 (2027 HSA limits), IRB 2026-25
//!
//! The state publications behind the state tax presets are listed in
//! `state_tax.rs`.

mod analytic_floor;
mod catch_up_60_63;
mod early_withdrawal;
mod employer_contributions;
mod hsa_deduction;
mod required_beginning_age;
mod social_security;
mod state_tax;
mod survivor;
mod tax_figures_2026;
mod tax_figures_2027;
mod uniform_lifetime;
mod worked_tax_years_2026;
mod worked_tax_years_2027;

/// Equality to the cent, which is as exact as any published figure is.
#[track_caller]
pub fn assert_cents(actual: f64, expected: f64, label: &str) {
    assert!(
        (actual - expected).abs() < 0.005,
        "{label}: expected {expected}, got {actual}"
    );
}
