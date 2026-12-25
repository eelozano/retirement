//! Federal tax for whole tax years, worked on paper from Rev. Proc. 2026-35,
//! Publication 915 and the Form 1040 capital gain worksheet, and compared
//! with `BracketTax`. No state tax, no inflation, tax year 2027 itself, so
//! every figure is the published one untouched by indexing. The Social
//! Security base amounts are fixed in IRC 86(c), so Publication 915's
//! worksheet for 2026 is the one to follow.

use engine::model::{FilingStatus, PriceLevel, StateTaxProfile, TaxFigures};
use engine::strategies::{BracketTax, IncomeBreakdown, TaxModel};

use crate::assert_cents;

fn federal_tax(status: FilingStatus, filer_birth_years: Vec<i32>, income: IncomeBreakdown) -> f64 {
    let figures = TaxFigures::tax_year_2027();
    let model = BracketTax::new(
        &figures,
        status,
        StateTaxProfile::none(),
        PriceLevel::Constant(0.0),
        2027,
        filer_birth_years,
    );
    model.tax(&income, 0).tax
}

fn ordinary(amount: f64) -> IncomeBreakdown {
    IncomeBreakdown {
        ordinary: amount,
        ..Default::default()
    }
}

/// Rev. Proc. 2026-35 §3.01 prints the tax owed at each bracket threshold
/// ("Over $218,250 ... $37,098.00 plus 24% of the excess"), which checks the
/// bracket arithmetic against the IRS's own sums rather than ours. Taxable
/// income lands exactly on a threshold when ordinary income is that
/// threshold plus the $33,200 joint standard deduction (§3.15).
#[test]
fn joint_tax_at_each_threshold_matches_rev_proc_2026_35_table_1() {
    let deduction = 33_200.0;
    for (threshold, published_tax) in [
        (25_600.0, 2_560.0),
        (104_050.0, 11_974.0),
        (218_250.0, 37_098.0),
        (416_650.0, 84_714.0),
        (529_100.0, 120_698.0),
        (793_650.0, 213_290.50),
    ] {
        let tax = federal_tax(
            FilingStatus::MarriedFilingJointly,
            vec![],
            ordinary(threshold + deduction),
        );
        assert_cents(tax, published_tax, &format!("MFJ taxable {threshold}"));
    }
}

/// The same for Table 3 (unmarried), on the $16,600 Single deduction.
#[test]
fn single_tax_at_each_threshold_matches_rev_proc_2026_35_table_3() {
    let deduction = 16_600.0;
    for (threshold, published_tax) in [
        (12_800.0, 1_280.0),
        (52_025.0, 5_987.0),
        (109_125.0, 18_549.0),
        (208_325.0, 42_357.0),
        (264_550.0, 60_349.0),
        (661_375.0, 199_237.75),
    ] {
        let tax = federal_tax(
            FilingStatus::Single,
            vec![],
            ordinary(threshold + deduction),
        );
        assert_cents(tax, published_tax, &format!("Single taxable {threshold}"));
    }
}

/// Inside a bracket, from Table 3's formula: taxable income $150,000 is
/// "over $109,125 but not over $208,325", so $18,549 plus 24% of
/// (150,000 - 109,125 = 40,875) = 18,549 + 9,810 = $28,359.
#[test]
fn single_tax_inside_a_bracket() {
    let tax = federal_tax(FilingStatus::Single, vec![], ordinary(150_000.0 + 16_600.0));
    assert_cents(tax, 28_359.0, "Single taxable 150,000");
}

/// A retired joint return: both spouses born 1955 (72 in 2027), $50,000 of
/// Social Security, $30,000 drawn from pre-tax accounts, $20,000 of
/// long-term gains.
///
/// Taxable Social Security (Pub 915 Worksheet 1; IRC 86 base amounts
/// $32,000 and $44,000 for a joint return):
///   provisional income = 30,000 + 20,000 + 50,000 / 2 = 75,000
///   over the $32,000 base: 43,000; over the $44,000 adjusted base: 31,000
///   85% x 31,000 + lesser of (6,000, half the benefit 25,000)
///     = 26,350 + 6,000 = 32,350
///   capped at 85% of the benefit, 42,500 -> taxable 32,350
/// Deduction (Rev. Proc. 2026-35 §3.15): 33,200 + 2 x 1,700 = 36,600
/// Taxable income: 30,000 + 32,350 + 20,000 - 36,600 = 45,750, of which
///   20,000 is gain and 25,750 ordinary
/// Ordinary tax (Table 1): 2,560 + 12% x (25,750 - 25,600) = 2,560 + 18
///   = 2,578
/// Gains: stacked from 25,750 to 45,750, all under the $102,100 maximum
///   zero rate amount (§3.03) -> 0
/// Total: $2,578
#[test]
fn retired_couple_with_social_security_and_gains() {
    let tax = federal_tax(
        FilingStatus::MarriedFilingJointly,
        vec![1955, 1955],
        IncomeBreakdown {
            ordinary: 30_000.0,
            capital_gains: 20_000.0,
            social_security: 50_000.0,
            ..Default::default()
        },
    );
    assert_cents(tax, 2_578.0, "retired MFJ year");
}

/// The deduction exceeds ordinary income, the region #142 got wrong. Single,
/// under 65: $10,000 ordinary, $60,000 of gains.
///   Taxable income: 10,000 + 60,000 - 16,600 = 53,400
///   Gain taxed: lesser of 60,000 and 53,400 = 53,400; ordinary part 0
///   0% to the $51,050 maximum zero rate amount, 15% above:
///   15% x (53,400 - 51,050) = 15% x 2,350 = $352.50
/// Discarding the unused $6,600 of deduction instead would tax all 60,000
/// of gain: 15% x 8,950 = $1,342.50.
#[test]
fn deduction_left_over_from_ordinary_income_shelters_gains() {
    let tax = federal_tax(
        FilingStatus::Single,
        vec![],
        IncomeBreakdown {
            ordinary: 10_000.0,
            capital_gains: 60_000.0,
            ..Default::default()
        },
    );
    assert_cents(tax, 352.50, "Single, deduction over ordinary income");
}

/// Gains stacked across the zero-rate boundary. Joint, under 65: $100,000
/// ordinary, $50,000 of gains.
///   Taxable income: 150,000 - 33,200 = 116,800; ordinary part 66,800
///   Ordinary tax: 2,560 + 12% x (66,800 - 25,600) = 2,560 + 4,944 = 7,504
///   Gains fill 66,800 -> 116,800: 0% up to 102,100 (35,300 of gain), 15%
///   on the other 14,700 = 2,205
///   Total: $9,709
#[test]
fn gains_straddling_the_zero_rate_boundary() {
    let tax = federal_tax(
        FilingStatus::MarriedFilingJointly,
        vec![],
        IncomeBreakdown {
            ordinary: 100_000.0,
            capital_gains: 50_000.0,
            ..Default::default()
        },
    );
    assert_cents(tax, 9_709.0, "MFJ gains across 102,100");
}

/// Publication 915 (2026), Worksheet 1, for a single filer under 65: base
/// amount $25,000 (line 9), then $9,000 more (line 11) to $34,000. The 2027
/// Single deduction is $16,600 and Table 3 is 10% to $12,800, 12% to
/// $52,025, then 22% (Rev. Proc. 2026-35), so each tax below is
/// (other income + taxable benefits - 16,600) through those rates.
///
/// Example 1 of the publication: $28,990 of other income and $5,980 of
/// benefits, taxable benefits $2,990 (half, line 2).
///   31,980 - 16,600 = 15,380 -> 1,280 + 12% x 2,580 = 1,589.60
///
/// At the base: other 20,000, benefits 10,000. Line 8 is 25,000, so none are
/// taxable: 3,400 x 10% = 340. One thousand more of other income: line 10 is
/// 1,000 and half of it, 500, is taxable: 4,900 x 10% = 490.
///
/// At $34,000: other 24,000, benefits 20,000. Line 10 is 9,000, so taxable
/// benefits are 4,500: 11,900 x 10% = 1,190. One thousand more: line 12 is
/// 1,000, so 4,500 + 85% x 1,000 = 5,350: 13,750 -> 1,280 + 12% x 950 =
/// 1,394.
///
/// The 85% ceiling (line 18): other 60,000, benefits 20,000, taxable 17,000:
///   60,400 -> 5,987 + 22% x 8,375 = 7,829.50
#[test]
fn single_filers_taxable_social_security() {
    for (other, benefits, tax) in [
        (28_990.0, 5_980.0, 1_589.60),
        (20_000.0, 10_000.0, 340.0),
        (21_000.0, 10_000.0, 490.0),
        (24_000.0, 20_000.0, 1_190.0),
        (25_000.0, 20_000.0, 1_394.0),
        (60_000.0, 20_000.0, 7_829.50),
    ] {
        let paid = federal_tax(
            FilingStatus::Single,
            vec![1980],
            IncomeBreakdown {
                ordinary: other,
                social_security: benefits,
                ..Default::default()
            },
        );
        assert_cents(paid, tax, &format!("other {other}, benefits {benefits}"));
    }
}
