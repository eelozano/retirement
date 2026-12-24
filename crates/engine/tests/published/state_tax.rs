//! The state income tax presets for the three states checked against their
//! own publications (#218), and the state tax `BracketTax` charges with them.
//! California and Illinois are for tax year 2026, Colorado for 2027.
//!
//! Sources, verified against the documents themselves on 2026-12-24 except
//! where noted:
//! - California Franchise Tax Board, "2026 California Tax Rate Schedules",
//!   Schedules X and Y
//! - FTB Tax News, October 2026, "2026 Indexing" (standard deduction)
//! - FTB, 2026 Form 540-ES instructions (Behavioral Health Services Tax)
//! - Amendment 87, C.R.S. 39-22-104(1.8), as printed in Colorado's 2026
//!   Ballot Information Booklet, pp. 81-82, and the booklet's Table 2, p. 35
//! - Colorado Office of the State Auditor, 2026 "Report on Federal Tax Law
//!   Provisions and Changes" (the federal deduction in Colorado's base)
//! - 35 ILCS 5/201(b)(5.4) and 5/204 (Illinois rate and exemption)
//! - Illinois Department of Revenue, Informational Bulletin FY 2026-15 (the
//!   $2,925 exemption). Read through a web search's extract, because the
//!   department's site did not resolve. The statute's formula gives the same
//!   figure: see `illinois_exemption_follows_the_statutes_formula`.

use engine::model::{
    ByFilingStatus, FilingStatus, PriceLevel, StateCode, StateTaxProfile, TaxFigures,
};
use engine::presets::presets_for;
use engine::strategies::{BracketTax, IncomeBreakdown, TaxModel};

use crate::assert_cents;

use FilingStatus::{MarriedFilingJointly, Single};

fn preset(state: StateCode, status: FilingStatus) -> StateTaxProfile {
    presets_for(TaxFigures::tax_year_2026()).state_tax_presets[&state]
        .profile
        .get(status)
        .clone()
}

/// What the state part of the bill comes to: the tax with the state's preset
/// less the tax with no state.
fn state_tax(state: StateCode, status: FilingStatus, income: f64) -> f64 {
    let tax = |profile: StateTaxProfile| {
        let model = BracketTax::new(
            &TaxFigures::tax_year_2026(),
            status,
            profile,
            PriceLevel::Constant(0.0),
            2026,
            vec![],
        );
        let income = IncomeBreakdown {
            ordinary: income,
            ..Default::default()
        };
        model.tax(&income, 0).tax
    };
    tax(preset(state, status)) - tax(StateTaxProfile::none())
}

/// FTB Tax News, October 2026: "Standard deduction for single or married
/// filing separate taxpayers ... $5,900", "for joint, surviving spouse, or
/// head of household taxpayers ... $11,800".
const CALIFORNIA_DEDUCTION: ByFilingStatus<f64> = ByFilingStatus {
    single: 5_900.0,
    married_filing_jointly: 11_800.0,
};

/// Each schedule prints the tax at every threshold ("over $75,197 ...
/// $3,310.88 + 9.30%"), the FTB's own cumulative sum and so the check on a
/// mistyped rung. Every one of these is under $1,000,000, where the schedule
/// is the whole tax.
#[test]
fn california_tax_at_each_threshold_matches_the_ftb_schedules() {
    // Schedule X, single.
    for (taxable, published) in [
        (11_456.0, 114.56),
        (27_157.0, 428.58),
        (42_861.0, 1_056.74),
        (59_498.0, 2_054.96),
        (75_197.0, 3_310.88),
        (384_109.0, 32_039.70),
        (460_927.0, 39_951.95),
        (768_213.0, 74_675.27),
    ] {
        assert_cents(
            state_tax(
                StateCode::California,
                Single,
                taxable + CALIFORNIA_DEDUCTION.single,
            ),
            published,
            &format!("Schedule X at {taxable}"),
        );
    }
    // Schedule Y, joint.
    for (taxable, published) in [
        (22_912.0, 229.12),
        (54_314.0, 857.16),
        (85_722.0, 2_113.48),
        (118_996.0, 4_109.92),
        (150_394.0, 6_621.76),
        (768_218.0, 64_079.39),
        (921_854.0, 79_903.90),
    ] {
        assert_cents(
            state_tax(
                StateCode::California,
                MarriedFilingJointly,
                taxable + CALIFORNIA_DEDUCTION.married_filing_jointly,
            ),
            published,
            &format!("Schedule Y at {taxable}"),
        );
    }
}

/// The Behavioral Health Services Tax is 1% of taxable income "more than
/// $1,000,000", with no other figure for a joint return, so it does not
/// double with the brackets. On paper, on top of the schedules:
///
/// - Joint at Schedule Y's last threshold, $1,536,426: $149,350.54 + 1% of
///   $536,426 = $149,350.54 + $5,364.26 = $154,714.80.
/// - Single at $2,000,000: $74,675.27 + 12.3% of ($2,000,000 - $768,213) + 1%
///   of $1,000,000 = $74,675.27 + $151,509.80 + $10,000.00 = $236,185.07.
#[test]
fn california_surtax_starts_at_one_million_for_every_filer() {
    assert_cents(
        state_tax(
            StateCode::California,
            MarriedFilingJointly,
            1_536_426.0 + CALIFORNIA_DEDUCTION.married_filing_jointly,
        ),
        154_714.80,
        "joint, $1,536,426 taxable",
    );
    assert_cents(
        state_tax(
            StateCode::California,
            Single,
            2_000_000.0 + CALIFORNIA_DEDUCTION.single,
        ),
        236_185.07,
        "single, $2,000,000 taxable",
    );
}

/// Amendment 87, C.R.S. 39-22-104(1.8)(a): for tax years from January 1, 2027
/// "a graduated tax is imposed on federal taxable income ... of every
/// individual", with no other schedule for a joint return. The booklet's
/// Table 2 (p. 35) prints the tax owed at eight incomes, at least one in every
/// bracket. Federal taxable income is after the federal deduction, $16,100
/// single and $32,200 joint in the 2026 figures these tests use (State
/// Auditor's report, PDF p. 20).
#[test]
fn colorado_tax_matches_the_ballot_booklets_table() {
    for (taxable, published) in [
        (25_000.0, 925.0),
        (62_500.0, 2_500.0),
        (125_000.0, 5_175.0),
        (300_000.0, 12_875.0),
        (550_000.0, 25_375.0),
        (625_000.0, 30_925.0),
        (875_000.0, 50_050.0),
        (2_000_000.0, 143_925.0),
    ] {
        for (status, deduction) in [(Single, 16_100.0), (MarriedFilingJointly, 32_200.0)] {
            assert_cents(
                state_tax(StateCode::Colorado, status, taxable + deduction),
                published,
                &format!("{status:?}, {taxable} taxable"),
            );
        }
    }
    assert_cents(
        state_tax(StateCode::Colorado, MarriedFilingJointly, 32_200.0),
        0.0,
        "joint, income the deduction covers",
    );
}

/// Because Colorado starts from federal taxable income, its deduction is
/// whatever the federal one is in the figures in force, not a 2026 amount.
/// The figures here are made up, so that they match no published year.
#[test]
fn colorado_deduction_follows_the_tax_figures_in_force() {
    let mut figures = TaxFigures::tax_year_2026();
    figures.federal.standard_deduction = ByFilingStatus {
        single: 17_000.0,
        married_filing_jointly: 34_000.0,
    };
    let presets = presets_for(figures).state_tax_presets;
    let colorado = &presets[&StateCode::Colorado].profile;
    assert_eq!(colorado.single.standard_deduction, 17_000.0);
    assert_eq!(colorado.married_filing_jointly.standard_deduction, 34_000.0);
    // The other two states publish their own.
    let california = &presets[&StateCode::California].profile;
    assert_eq!(california.single.standard_deduction, 5_900.0);
    let illinois = &presets[&StateCode::Illinois].profile;
    assert_eq!(illinois.single.standard_deduction, 2_925.0);
}

/// 35 ILCS 5/201(b)(5.4): "4.95% of the taxpayer's net income". Bulletin FY
/// 2026-15: the exemption "for tax year 2026 will increase to $2,925". A
/// joint return takes one for each spouse (5/204(c)), $5,850.
///
/// - Joint, $105,850: ($105,850 - $5,850) x 4.95% = $4,950.00.
/// - Single, $52,925: ($52,925 - $2,925) x 4.95% = $2,475.00.
#[test]
fn illinois_taxes_income_after_one_exemption_per_person() {
    assert_cents(
        state_tax(StateCode::Illinois, MarriedFilingJointly, 105_850.0),
        4_950.0,
        "joint, $100,000 net income",
    );
    assert_cents(
        state_tax(StateCode::Illinois, Single, 52_925.0),
        2_475.0,
        "single, $50,000 net income",
    );
}

/// 35 ILCS 5/204(d-5): the exemption is $2,050 grown by the rise in CPI-U
/// since 2011, each year's index being the average of the 12 months ending in
/// August, with the increase "rounded to the next lowest multiple of $25".
/// From BLS series CUUR0000SA0, not seasonally adjusted: 222.4325 for 2011
/// and 319.205 for 2025, the year before the tax year. The increase is $2,050
/// x (319.205 / 222.4325 - 1) = $891.88, which rounds down to $875.
#[test]
fn illinois_exemption_follows_the_statutes_formula() {
    let increase: f64 = 2_050.0 * (319.205 / 222.4325 - 1.0);
    let exemption = 2_050.0 + (increase / 25.0).floor() * 25.0;
    assert_eq!(exemption, 2_925.0);
    assert_eq!(
        preset(StateCode::Illinois, Single).standard_deduction,
        exemption
    );
}
