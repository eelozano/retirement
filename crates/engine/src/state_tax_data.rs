//! Default state income tax brackets, used only to *prefill*
//! `Assumptions::state_tax` when a plan's state picker changes (see
//! `Presets::state_tax_presets` and `presets::default_assumptions`).
//!
//! `StateTaxProfile.brackets`/`standard_deduction` are what `BracketTax`
//! actually computes with — these tables are a starting point, not a source
//! of truth the engine consults at simulate time.
//!
//! Two tiers (#218):
//!
//! - **Checked:** California, Colorado and Illinois, one schedule per filing
//!   status, typed from the state's own publications, which are cited on each
//!   function. California and Illinois are for tax year 2026. Colorado is for
//!   2027, when its rates change for good. The tests in
//!   `tests/published/state_tax.rs` hold the same figures typed again from the
//!   same documents.
//! - **Unchecked:** every other state. Approximate single-filer schedules
//!   from around 2025, simplified (fewer rungs than some states' real
//!   published tables), offered to every filing status because nothing better
//!   is on hand. `StateTaxPreset::checked_tax_year` is `None` for them and
//!   the app says so beside the picker.
//!
//! Nothing here is re-validated against a live source, so expect it to drift
//! as states change their brackets.

use std::collections::BTreeMap;

use crate::model::{ByFilingStatus, FederalTax, StateCode, StateTaxProfile, TaxBracket};
use crate::presets::StateTaxPreset;

fn flat(state: StateCode, rate: f64) -> StateTaxProfile {
    StateTaxProfile {
        state,
        brackets: vec![TaxBracket { up_to: None, rate }],
        standard_deduction: 0.0,
    }
}

fn no_tax(state: StateCode) -> StateTaxProfile {
    flat(state, 0.0)
}

/// `rungs` are ascending `(upper_bound, rate)` pairs; `top_rate` applies
/// above the last rung's bound.
fn progressive(
    state: StateCode,
    standard_deduction: f64,
    rungs: &[(f64, f64)],
    top_rate: f64,
) -> StateTaxProfile {
    let mut brackets: Vec<TaxBracket> = rungs
        .iter()
        .map(|(up_to, rate)| TaxBracket {
            up_to: Some(*up_to),
            rate: *rate,
        })
        .collect();
    brackets.push(TaxBracket {
        up_to: None,
        rate: top_rate,
    });
    StateTaxProfile {
        state,
        brackets,
        standard_deduction,
    }
}

/// California, tax year 2026.
///
/// Brackets: FTB, "2026 California Tax Rate Schedules", Schedule X (single)
/// and Schedule Y (joint),
/// <https://www.ftb.ca.gov/forms/2026/2026-540-tax-rate-schedules.pdf>.
/// Standard deduction: FTB Tax News, October 2026, "2026 Indexing",
/// <https://www.ftb.ca.gov/about-ftb/newsroom/tax-news/2026/10.html>.
///
/// The 1% Behavioral Health Services Tax is on taxable income over
/// $1,000,000 for every filing status (2026 Form 540-ES instructions,
/// <https://www.ftb.ca.gov/forms/2026/2026-540-es-instructions.html>), so it
/// adds a rung at $1,000,000 to both schedules: above the 12.3% threshold for
/// a single filer, below it for a joint one.
///
/// Left out: the personal exemption credit ($158 single, $316 joint), which
/// comes off the tax rather than the income and so has no place in a
/// `StateTaxProfile`.
fn california() -> StateTaxPreset {
    StateTaxPreset {
        profile: ByFilingStatus {
            single: progressive(
                StateCode::California,
                5_900.0,
                &[
                    (11_456.0, 0.01),
                    (27_157.0, 0.02),
                    (42_861.0, 0.04),
                    (59_498.0, 0.06),
                    (75_197.0, 0.08),
                    (384_109.0, 0.093),
                    (460_927.0, 0.103),
                    (768_213.0, 0.113),
                    (1_000_000.0, 0.123),
                ],
                0.133,
            ),
            married_filing_jointly: progressive(
                StateCode::California,
                11_800.0,
                &[
                    (22_912.0, 0.01),
                    (54_314.0, 0.02),
                    (85_722.0, 0.04),
                    (118_996.0, 0.06),
                    (150_394.0, 0.08),
                    (768_218.0, 0.093),
                    (921_854.0, 0.103),
                    (1_000_000.0, 0.113),
                    (1_536_426.0, 0.123),
                ],
                0.133,
            ),
        },
        checked_tax_year: Some(2026),
        note: None,
    }
}

/// Colorado, tax year 2027: graduated rates on *federal taxable income*, the
/// same schedule for every filing status.
///
/// Rates and base: Amendment 87, C.R.S. 39-22-104(1.8), as printed in the
/// state's 2026 Ballot Information Booklet, pp. 81-82,
/// <https://content.leg.colorado.gov/sites/default/files/2026-blue-book-en-accessible.pdf>.
/// Approved in November 2026: Legislative Council Staff, December 2026
/// forecast, PDF p. 3,
/// <https://content.leg.colorado.gov/sites/default/files/2026-12/dec2026-forecast-for-web-accessible.pdf>.
///
/// 2027 rather than 2026's flat 4.4% (C.R.S. 39-22-104(1.7)(c)), because a
/// `StateTaxProfile` is one schedule for the whole plan and all but the first
/// year of a new one falls under these rates.
///
/// The federal deduction has already come off that base, so Colorado's
/// deduction *is* the federal one. It is read from the tax figures in force
/// rather than typed here, so an edited or newer `tax-figures.yaml` cannot
/// leave the two disagreeing.
///
/// Left out: the thresholds staying put, since `BracketTax` indexes every
/// state's schedule to inflation and the law has no adjustment (booklet,
/// p. 34); the extra federal deduction from age 65, which depends on a filer's
/// age and a `StateTaxProfile` holds one amount for the whole plan; the
/// subtraction for pension income; and the rule that a filer with $300,000 or
/// more of federal AGI keeps only $1,000 ($2,000 joint) of the deduction,
/// C.R.S. 39-22-104(3)(p.7).
fn colorado(federal: &FederalTax) -> StateTaxPreset {
    let profile = |standard_deduction: f64| {
        progressive(
            StateCode::Colorado,
            standard_deduction,
            &[
                (25_000.0, 0.037),
                (100_000.0, 0.042),
                (500_000.0, 0.044),
                (750_000.0, 0.074),
                (1_000_000.0, 0.079),
            ],
            0.084,
        )
    };
    StateTaxPreset {
        profile: ByFilingStatus {
            single: profile(federal.standard_deduction.single),
            married_filing_jointly: profile(federal.standard_deduction.married_filing_jointly),
        },
        checked_tax_year: Some(2027),
        note: Some(
            "Colorado's new rates start in 2027, and the app uses them for every year. \
             It also raises the brackets with inflation, which Colorado doesn't. \
             The deduction is the federal one from Settings → Tax figures."
                .to_string(),
        ),
    }
}

/// Illinois, tax year 2026: a flat 4.95% for every filing status, after a
/// personal exemption of $2,925 for each person on the return.
///
/// Rate: 35 ILCS 5/201(b)(5.4). Exemption: Illinois Department of Revenue,
/// Informational Bulletin FY 2026-15,
/// <https://tax.illinois.gov/research/publications/bulletins/fy-2026-15.html>;
/// one per person and the formula behind the amount, 35 ILCS 5/204(b)-(d-5),
/// <https://www.ilga.gov/documents/legislation/ilcs/documents/003500050K204.htm>.
/// Illinois has no standard deduction. The exemption comes off income the
/// same way, so it takes that field.
///
/// Left out: the extra $1,000 for each filer aged 65 or older, and the rule
/// that no exemption is allowed above $250,000 of federal AGI ($500,000
/// joint), 35 ILCS 5/204(d) and (g).
///
/// Illinois lets a filer subtract retirement plan income, 35 ILCS
/// 5/203(a)(2)(F), which the app does not model. The note says so.
fn illinois() -> StateTaxPreset {
    const EXEMPTION: f64 = 2_925.0;
    let profile = |people: f64| StateTaxProfile {
        standard_deduction: people * EXEMPTION,
        ..flat(StateCode::Illinois, 0.0495)
    };
    StateTaxPreset {
        profile: ByFilingStatus {
            single: profile(1.0),
            married_filing_jointly: profile(2.0),
        },
        checked_tax_year: Some(2026),
        note: Some(
            "Illinois doesn't tax withdrawals from 401(k)s, IRAs and most pensions, \
             but the app will, so its Illinois tax in retirement is too high. The \
             deduction is the state's personal exemption."
                .to_string(),
        ),
    }
}

/// The starting point the state picker offers for each state, for each filing
/// status. `federal` is the federal figures in force, which Colorado's
/// deduction follows.
pub fn state_tax_presets(federal: &FederalTax) -> BTreeMap<StateCode, StateTaxPreset> {
    let mut presets: BTreeMap<StateCode, StateTaxPreset> = unchecked_profiles()
        .into_iter()
        .map(|(state, profile)| {
            let preset = StateTaxPreset {
                profile: ByFilingStatus {
                    single: profile.clone(),
                    married_filing_jointly: profile,
                },
                checked_tax_year: None,
                note: None,
            };
            (state, preset)
        })
        .collect();
    presets.insert(StateCode::California, california());
    presets.insert(StateCode::Colorado, colorado(federal));
    presets.insert(StateCode::Illinois, illinois());
    presets
}

/// One approximate schedule for each state nobody has checked against its
/// publication, and `Other`.
fn unchecked_profiles() -> BTreeMap<StateCode, StateTaxProfile> {
    use StateCode::*;

    let mut profiles = BTreeMap::new();

    // The 9 states with no individual income tax.
    for state in [
        Alaska,
        Florida,
        Nevada,
        NewHampshire,
        SouthDakota,
        Tennessee,
        Texas,
        Washington,
        Wyoming,
    ] {
        profiles.insert(state, no_tax(state));
    }

    // Flat-rate states — current single-bracket rate, approximate.
    for (state, rate) in [
        (Arizona, 0.025),
        (Georgia, 0.0539),
        (Idaho, 0.057),
        (Indiana, 0.030),
        (Iowa, 0.038),
        (Kentucky, 0.040),
        (Louisiana, 0.030),
        (Michigan, 0.0425),
        (Mississippi, 0.044),
        (NorthCarolina, 0.0425),
        (Pennsylvania, 0.0307),
        (Utah, 0.0455),
    ] {
        profiles.insert(state, flat(state, rate));
    }

    // States with only a rough top-marginal-rate approximation on hand
    // (real tables have more rungs at the bottom) — least-precise tier,
    // most in need of user correction.
    for (state, rate) in [
        (Alabama, 0.05),
        (Arkansas, 0.039),
        (Delaware, 0.066),
        (Kansas, 0.057),
        (Maine, 0.0715),
        (Missouri, 0.047),
        (Montana, 0.059),
        (Nebraska, 0.052),
        (NewMexico, 0.059),
        (NorthDakota, 0.025),
        (Ohio, 0.035),
        (Oklahoma, 0.0475),
        (RhodeIsland, 0.0599),
        (SouthCarolina, 0.062),
        (Vermont, 0.0875),
        (WestVirginia, 0.0482),
    ] {
        profiles.insert(state, flat(state, rate));
    }

    // Massachusetts: flat 5%, plus a 4% surtax above $1M ("Fair Share
    // Amendment").
    profiles.insert(
        Massachusetts,
        progressive(Massachusetts, 0.0, &[(1_000_000.0, 0.05)], 0.09),
    );

    // Real multi-bracket schedules for the higher-population / more
    // progressive states.
    profiles.insert(
        NewYork,
        progressive(
            NewYork,
            8_000.0,
            &[
                (8_500.0, 0.04),
                (11_700.0, 0.045),
                (13_900.0, 0.0525),
                (80_650.0, 0.055),
                (215_400.0, 0.06),
                (1_077_550.0, 0.0685),
                (5_000_000.0, 0.0965),
                (25_000_000.0, 0.103),
            ],
            0.109,
        ),
    );

    profiles.insert(
        NewJersey,
        progressive(
            NewJersey,
            1_000.0,
            &[
                (20_000.0, 0.014),
                (35_000.0, 0.0175),
                (40_000.0, 0.035),
                (75_000.0, 0.05525),
                (500_000.0, 0.0637),
                (1_000_000.0, 0.0897),
            ],
            0.1075,
        ),
    );

    profiles.insert(
        Oregon,
        progressive(
            Oregon,
            0.0,
            &[(4_300.0, 0.0475), (10_750.0, 0.0675), (125_000.0, 0.0875)],
            0.099,
        ),
    );

    profiles.insert(
        Hawaii,
        progressive(
            Hawaii,
            0.0,
            &[
                (9_600.0, 0.014),
                (14_400.0, 0.032),
                (19_200.0, 0.055),
                (24_000.0, 0.064),
                (36_000.0, 0.068),
                (48_000.0, 0.072),
                (125_000.0, 0.076),
                (175_000.0, 0.079),
                (225_000.0, 0.0825),
                (275_000.0, 0.09),
                (325_000.0, 0.10),
            ],
            0.11,
        ),
    );

    profiles.insert(
        Minnesota,
        progressive(
            Minnesota,
            0.0,
            &[(31_690.0, 0.0535), (104_090.0, 0.068), (198_630.0, 0.0785)],
            0.0985,
        ),
    );

    profiles.insert(
        Wisconsin,
        progressive(
            Wisconsin,
            0.0,
            &[(14_320.0, 0.035), (28_640.0, 0.044), (315_310.0, 0.053)],
            0.0765,
        ),
    );

    profiles.insert(
        Virginia,
        progressive(
            Virginia,
            8_500.0,
            &[(3_000.0, 0.02), (5_000.0, 0.03), (17_000.0, 0.05)],
            0.0575,
        ),
    );

    profiles.insert(
        Maryland,
        progressive(
            Maryland,
            0.0,
            &[
                (1_000.0, 0.02),
                (2_000.0, 0.03),
                (3_000.0, 0.04),
                (100_000.0, 0.0475),
                (125_000.0, 0.05),
                (150_000.0, 0.0525),
                (250_000.0, 0.055),
            ],
            0.0575,
        ),
    );

    profiles.insert(
        Connecticut,
        progressive(
            Connecticut,
            0.0,
            &[
                (10_000.0, 0.03),
                (50_000.0, 0.05),
                (100_000.0, 0.055),
                (200_000.0, 0.06),
                (250_000.0, 0.065),
                (500_000.0, 0.069),
            ],
            0.0699,
        ),
    );

    profiles.insert(
        WashingtonDc,
        progressive(
            WashingtonDc,
            0.0,
            &[
                (10_000.0, 0.04),
                (40_000.0, 0.06),
                (60_000.0, 0.065),
                (250_000.0, 0.085),
                (500_000.0, 0.0925),
            ],
            0.0975,
        ),
    );

    profiles.insert(Other, StateTaxProfile::none());

    profiles
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{FilingStatus, TaxFigures};

    /// Every `StateCode` variant lists an explicit branch here, so adding a
    /// new one without covering it fails to *compile* — catches the gap
    /// statically rather than falling back to a missing-key default at
    /// runtime. (Caught a real omission — Vermont — while writing this.)
    fn assert_every_variant_named(state: StateCode) {
        match state {
            StateCode::Alabama
            | StateCode::Alaska
            | StateCode::Arizona
            | StateCode::Arkansas
            | StateCode::California
            | StateCode::Colorado
            | StateCode::Connecticut
            | StateCode::Delaware
            | StateCode::Florida
            | StateCode::Georgia
            | StateCode::Hawaii
            | StateCode::Idaho
            | StateCode::Illinois
            | StateCode::Indiana
            | StateCode::Iowa
            | StateCode::Kansas
            | StateCode::Kentucky
            | StateCode::Louisiana
            | StateCode::Maine
            | StateCode::Maryland
            | StateCode::Massachusetts
            | StateCode::Michigan
            | StateCode::Minnesota
            | StateCode::Mississippi
            | StateCode::Missouri
            | StateCode::Montana
            | StateCode::Nebraska
            | StateCode::Nevada
            | StateCode::NewHampshire
            | StateCode::NewJersey
            | StateCode::NewMexico
            | StateCode::NewYork
            | StateCode::NorthCarolina
            | StateCode::NorthDakota
            | StateCode::Ohio
            | StateCode::Oklahoma
            | StateCode::Oregon
            | StateCode::Pennsylvania
            | StateCode::RhodeIsland
            | StateCode::SouthCarolina
            | StateCode::SouthDakota
            | StateCode::Tennessee
            | StateCode::Texas
            | StateCode::Utah
            | StateCode::Vermont
            | StateCode::Virginia
            | StateCode::Washington
            | StateCode::WashingtonDc
            | StateCode::WestVirginia
            | StateCode::Wisconsin
            | StateCode::Wyoming
            | StateCode::Other => {}
        }
    }

    #[test]
    fn every_state_code_has_a_preset_profile() {
        let presets = state_tax_presets(&TaxFigures::tax_year_2026().federal);
        for state in [
            StateCode::Alabama,
            StateCode::Alaska,
            StateCode::Arizona,
            StateCode::Arkansas,
            StateCode::California,
            StateCode::Colorado,
            StateCode::Connecticut,
            StateCode::Delaware,
            StateCode::Florida,
            StateCode::Georgia,
            StateCode::Hawaii,
            StateCode::Idaho,
            StateCode::Illinois,
            StateCode::Indiana,
            StateCode::Iowa,
            StateCode::Kansas,
            StateCode::Kentucky,
            StateCode::Louisiana,
            StateCode::Maine,
            StateCode::Maryland,
            StateCode::Massachusetts,
            StateCode::Michigan,
            StateCode::Minnesota,
            StateCode::Mississippi,
            StateCode::Missouri,
            StateCode::Montana,
            StateCode::Nebraska,
            StateCode::Nevada,
            StateCode::NewHampshire,
            StateCode::NewJersey,
            StateCode::NewMexico,
            StateCode::NewYork,
            StateCode::NorthCarolina,
            StateCode::NorthDakota,
            StateCode::Ohio,
            StateCode::Oklahoma,
            StateCode::Oregon,
            StateCode::Pennsylvania,
            StateCode::RhodeIsland,
            StateCode::SouthCarolina,
            StateCode::SouthDakota,
            StateCode::Tennessee,
            StateCode::Texas,
            StateCode::Utah,
            StateCode::Vermont,
            StateCode::Virginia,
            StateCode::Washington,
            StateCode::WashingtonDc,
            StateCode::WestVirginia,
            StateCode::Wisconsin,
            StateCode::Wyoming,
            StateCode::Other,
        ] {
            assert_every_variant_named(state);
            assert!(
                presets.contains_key(&state),
                "{state:?} has no preset profile"
            );
        }
    }

    #[test]
    fn every_profile_brackets_are_ascending_with_unbounded_last_rung() {
        for (state, preset) in state_tax_presets(&TaxFigures::tax_year_2026().federal) {
            for status in [FilingStatus::Single, FilingStatus::MarriedFilingJointly] {
                let profile = preset.profile.get(status);
                assert_eq!(profile.state, state);
                let brackets = &profile.brackets;
                assert!(!brackets.is_empty(), "{state:?} has no brackets");
                assert!(
                    brackets.last().unwrap().up_to.is_none(),
                    "{state:?}'s last bracket must be unbounded"
                );
                let mut prev = 0.0;
                for bracket in &brackets[..brackets.len() - 1] {
                    let up_to = bracket.up_to.expect("only the last bracket is unbounded");
                    assert!(
                        up_to > prev,
                        "{state:?} brackets must be strictly ascending"
                    );
                    prev = up_to;
                }
            }
        }
    }

    /// The three states whose figures were read from their own publications
    /// say so, and no other does (#218).
    #[test]
    fn only_the_checked_states_name_a_tax_year() {
        let checked: Vec<StateCode> = state_tax_presets(&TaxFigures::tax_year_2026().federal)
            .into_iter()
            .filter(|(_, preset)| preset.checked_tax_year.is_some())
            .map(|(state, _)| state)
            .collect();
        assert_eq!(
            checked,
            [
                StateCode::California,
                StateCode::Colorado,
                StateCode::Illinois
            ]
        );
    }
}
