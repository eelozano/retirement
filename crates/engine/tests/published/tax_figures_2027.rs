//! `TaxFigures::tax_year_2027()` against the documents it was typed from, as
//! printed in Internal Revenue Bulletins 2026-48 and 2026-25. Each value is a
//! literal from the cited section; checking one is reading the line beside
//! it.

use engine::model::{TaxBracket, TaxFigures};

fn ceilings(table: &[TaxBracket]) -> Vec<(Option<f64>, f64)> {
    table.iter().map(|b| (b.up_to, b.rate)).collect()
}

#[test]
fn figures_are_for_2027() {
    assert_eq!(TaxFigures::tax_year_2027().tax_year, 2027);
}

/// What the app ships: the latest tax year this suite has checked. Moving
/// the built-in figures to a new year moves this test to that year's file;
/// see `.claude/skills/update-tax-figures`.
#[test]
fn the_built_in_figures_are_the_latest_checked_year() {
    assert_eq!(TaxFigures::built_in(), TaxFigures::tax_year_2027());
}

/// Rev. Proc. 2026-35 §3.01, Table 1 — Married Individuals Filing Joint
/// Returns and Surviving Spouses.
#[test]
fn married_filing_jointly_brackets_match_rev_proc_2026_35_table_1() {
    let figures = TaxFigures::tax_year_2027();
    assert_eq!(
        ceilings(&figures.federal.ordinary_brackets.married_filing_jointly),
        vec![
            // "Not over $25,600 ... 10% of the taxable income"
            (Some(25_600.0), 0.10),
            // "Over $25,600 but not over $104,050 ... plus 12%"
            (Some(104_050.0), 0.12),
            // "Over $104,050 but not over $218,250 ... plus 22%"
            (Some(218_250.0), 0.22),
            // "Over $218,250 but not over $416,650 ... plus 24%"
            (Some(416_650.0), 0.24),
            // "Over $416,650 but not over $529,100 ... plus 32%"
            (Some(529_100.0), 0.32),
            // "Over $529,100 but not over $793,650 ... plus 35%"
            (Some(793_650.0), 0.35),
            // "Over $793,650 ... plus 37%"
            (None, 0.37),
        ]
    );
}

/// Rev. Proc. 2026-35 §3.01, Table 3 — Unmarried Individuals (other than
/// Surviving Spouses and Heads of Households).
#[test]
fn single_brackets_match_rev_proc_2026_35_table_3() {
    let figures = TaxFigures::tax_year_2027();
    assert_eq!(
        ceilings(&figures.federal.ordinary_brackets.single),
        vec![
            (Some(12_800.0), 0.10),
            (Some(52_025.0), 0.12),
            (Some(109_125.0), 0.22),
            (Some(208_325.0), 0.24),
            (Some(264_550.0), 0.32),
            (Some(661_375.0), 0.35),
            (None, 0.37),
        ]
    );
}

/// Rev. Proc. 2026-35 §3.03, Maximum Capital Gains Rate: the "Maximum Zero
/// Rate Amount" and "Maximum 15% Rate Amount". "All Other Individuals" is
/// the Single row.
#[test]
fn capital_gains_breakpoints_match_rev_proc_2026_35_section_3_03() {
    let figures = TaxFigures::tax_year_2027();
    // "Married Individuals Filing Joint Returns and Surviving Spouse
    // $102,100 $633,600"
    assert_eq!(
        ceilings(
            &figures
                .federal
                .capital_gains_brackets
                .married_filing_jointly
        ),
        vec![
            (Some(102_100.0), 0.0),
            (Some(633_600.0), 0.15),
            (None, 0.20)
        ]
    );
    // "All Other Individuals $51,050 $563,200"
    assert_eq!(
        ceilings(&figures.federal.capital_gains_brackets.single),
        vec![(Some(51_050.0), 0.0), (Some(563_200.0), 0.15), (None, 0.20)]
    );
}

/// Rev. Proc. 2026-35 §3.15(1), standard deduction under §63(c)(2): joint
/// "$33,200", unmarried "$16,600". §3.15(3), the additional amount under
/// §63(f): "for the aged or the blind is $1,700 ... increased to $2,100 if
/// the individual is also unmarried and not a surviving spouse".
#[test]
fn standard_deductions_match_rev_proc_2026_35_section_3_15() {
    let federal = TaxFigures::tax_year_2027().federal;
    assert_eq!(federal.standard_deduction.married_filing_jointly, 33_200.0);
    assert_eq!(federal.standard_deduction.single, 16_600.0);
    assert_eq!(
        federal
            .additional_standard_deduction_65
            .married_filing_jointly,
        1_700.0
    );
    assert_eq!(federal.additional_standard_deduction_65.single, 2_100.0);
}

/// IRS Notice 2026-66, "Cost-of-Living Adjusted Limitations for 2027".
/// Section numbers are the ones the Notice names for each figure.
#[test]
fn contribution_limits_match_notice_2026_66() {
    let l = TaxFigures::tax_year_2027().contribution_limits;
    // §402(g)(1) elective deferrals: "increased from $24,500 to $25,500".
    assert_eq!(l.employer_plan, 25_500.0);
    // §414(v)(2)(B)(i) catch-up, 50 or over: "increased from $8,000 to
    // $8,500".
    assert_eq!(l.employer_plan_catch_up_50, 8_500.0);
    // §414(v)(2)(E)(i) catch-up for those attaining 60–63: "increases from
    // $11,250 to $11,750".
    assert_eq!(l.employer_plan_catch_up_60_63, 11_750.0);
    // §415(c)(1)(A) defined contribution limit: "increased in 2027 from
    // $72,000 to $75,000".
    assert_eq!(l.annual_additions, 75_000.0);
    // §457(e)(15) deferrals: "increased from $24,500 to $25,500".
    assert_eq!(l.plan_457b, 25_500.0);
    // §219(b)(5)(A) IRA deductible amount: "remains $7,500".
    assert_eq!(l.ira, 7_500.0);
    // §219(b)(5)(B)(ii) IRA catch-up, 50 and over: "remains $1,100".
    assert_eq!(l.ira_catch_up_50, 1_100.0);
    // A SEP is capped by §415(c)(1)(A), the same $75,000.
    assert_eq!(l.sep_ira, 75_000.0);
    // §408(p)(2)(E)(i)(III) SIMPLE deferrals: "increased from $17,000 to
    // $17,500". The Notice's higher §408(p)(2)(E)(i)(I) or (II) figure
    // ($19,100), for certain employers, is not modelled; this is the
    // general one.
    assert_eq!(l.simple_ira, 17_500.0);
    // §414(v)(2)(B)(ii) SIMPLE catch-up, 50 or over: "remains $4,000". (The
    // (B)(iii) $3,850 variant is for certain plans.)
    assert_eq!(l.simple_ira_catch_up_50, 4_000.0);
    // §414(v)(2)(E)(ii) SIMPLE catch-up for those attaining 60–63:
    // "remains $5,250".
    assert_eq!(l.simple_ira_catch_up_60_63, 5_250.0);
}

/// Rev. Proc. 2026-24 §3.01(1): the §223(b)(2)(A) self-only limit "is $4,500"
/// and the §223(b)(2)(B) family limit "is $9,000".
#[test]
fn hsa_limits_match_rev_proc_2026_24() {
    let l = TaxFigures::tax_year_2027().contribution_limits;
    assert_eq!(l.hsa, 4_500.0);
    assert_eq!(l.hsa_family, 9_000.0);
}
