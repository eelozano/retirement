use std::sync::OnceLock;

use crate::model::{
    bracket_tax, FederalSchedule, FilingStatus, PriceLevel, StateTaxProfile, TaxBracket, TaxFigures,
};
use crate::presets::index_to;
use crate::strategies::PeriodIndex;

/// Income for one period, split by character. `ordinary` covers wages and
/// pre-tax withdrawals; `social_security` is carried separately from
/// `ordinary` because its federal taxability depends on a provisional-income
/// formula rather than being fully taxable outright (see
/// [`federally_taxable_social_security`]).
#[derive(Clone, Copy, Debug, Default)]
pub struct IncomeBreakdown {
    /// Wages, pre-tax account withdrawals and interest, less pre-tax
    /// deferrals and HSA contributions. Below zero when the HSA deduction is
    /// larger than all of those: the unused part, which still comes off
    /// gains, taxable Social Security, and whatever a withdrawal adds (#233).
    pub ordinary: f64,
    /// Realized capital gains from taxable-account withdrawals.
    pub capital_gains: f64,
    /// Roth withdrawals and returned principal — never taxed, carried for
    /// reporting.
    pub untaxed: f64,
    /// Gross Social Security benefit income for the period, before applying
    /// the federal partial-taxability rule.
    pub social_security: f64,
}

impl IncomeBreakdown {
    /// Modified adjusted gross income on the ACA definition (IRC
    /// 36B(d)(2)(B)): AGI plus the Social Security benefit that is not in
    /// gross income. On the engine's terms, everything here but `untaxed` —
    /// and with the *whole* benefit, not only its taxable part, which is the
    /// difference from the AGI the tax model brackets. Not IRMAA's MAGI,
    /// which leaves untaxed benefits out.
    ///
    /// The one definition: the snapshot's `magi` (#186) reads it off the
    /// settled income, and a MAGI-target drawdown phase (#187) steers by it.
    ///
    /// Below zero while an HSA deduction outweighs the income so far. Not
    /// floored here, because that is room a MAGI target has yet to fill; the
    /// snapshot reports the year's final figure as at least zero.
    pub fn aca_magi(&self) -> f64 {
        self.ordinary + self.capital_gains + self.social_security
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct TaxResult {
    pub tax: f64,
}

/// Computes tax owed on a period's income. `period` lets V2 models index
/// inflation-adjusted brackets; V1 ignores it.
pub trait TaxModel {
    fn tax(&self, income: &IncomeBreakdown, period: PeriodIndex) -> TaxResult;
}

/// A flat rate on ordinary income and realized gains alike, ignoring
/// standard deductions, Social Security taxability, and state tax entirely.
/// Not used by `run_deterministic` (see `BracketTax`) — kept as a trivial,
/// hand-computable `TaxModel` for engine-mechanics tests that want to
/// isolate contribution/withdrawal/growth arithmetic from real tax law.
pub struct FlatTax {
    pub rate: f64,
}

impl TaxModel for FlatTax {
    fn tax(&self, income: &IncomeBreakdown, _period: PeriodIndex) -> TaxResult {
        TaxResult {
            tax: (income.ordinary + income.capital_gains).max(0.0) * self.rate,
        }
    }
}

/// Provisional-income thresholds for Social Security taxability: (base,
/// additional). Unlike the brackets in `TaxFigures`, these are fixed by
/// statute, not inflation-indexed — they haven't changed since 1993 — so
/// they stay in code rather than in the user's yearly figures.
fn social_security_thresholds(status: FilingStatus) -> (f64, f64) {
    match status {
        FilingStatus::Single => (25_000.0, 34_000.0),
        FilingStatus::MarriedFilingJointly => (32_000.0, 44_000.0),
    }
}

/// The fraction of a Social Security benefit that's federally taxable,
/// applying the standard IRS provisional-income formula: up to 50% taxable
/// once provisional income (all other income + half the benefit)
/// crosses the base threshold, up to 85% once it crosses the additional
/// threshold.
///
/// `other_income` is net of adjustments and may be below zero: Pub 915
/// Worksheet 1 takes them, an HSA deduction included, off the total with
/// half the benefit already in it.
fn federally_taxable_social_security(other_income: f64, benefit: f64, status: FilingStatus) -> f64 {
    if benefit <= 0.0 {
        return 0.0;
    }
    let (base, additional) = social_security_thresholds(status);
    let provisional = other_income + 0.5 * benefit;

    if provisional <= base {
        return 0.0;
    }

    // The 50%-tier's contribution is capped three ways: half the benefit,
    // half of how far provisional income clears the base, and — once
    // provisional income has cleared the *additional* threshold too — half
    // the base-to-additional gap itself, since above that point every
    // further dollar is absorbed by the 85% tier instead.
    let tier1 = (0.5 * (provisional - base))
        .min(0.5 * benefit)
        .min(0.5 * (additional - base));
    if provisional <= additional {
        return tier1;
    }

    let tier2 = 0.85 * (provisional - additional);
    (tier1 + tier2).min(0.85 * benefit)
}

/// The federal ordinary brackets, standard deduction and LTCG brackets round
/// to this increment as they index. $25, not the $50 the IRS uses for a
/// *joint* return: the published Single figures only divide evenly at $25
/// (`$201,775`, `$256,225` for 2026), so flooring to $50 would clip them the
/// moment indexing started.
const FEDERAL_ROUNDING: f64 = 25.0;

/// `base` grown by `factor`, rounded down to [`FEDERAL_ROUNDING`] — the
/// same convention `TaxFigures::annual_limit` applies to statutory
/// contribution caps, reused via `presets::index_to`.
///
/// `None` is the figures' own tax year, where the value is returned
/// untouched: the table the user typed is the table in force, even a figure
/// that is not a multiple of $25.
fn indexed_federal_amount(base: f64, factor: Option<f64>) -> f64 {
    match factor {
        None => base,
        Some(factor) => index_to(base, FEDERAL_ROUNDING, factor),
    }
}

/// A federal bracket schedule with every finite `up_to` indexed; rates are
/// untouched and the unbounded top bracket has nothing to index.
fn indexed_federal_brackets(brackets: &[TaxBracket], factor: Option<f64>) -> Vec<TaxBracket> {
    brackets
        .iter()
        .map(|bracket| TaxBracket {
            up_to: bracket.up_to.map(|v| indexed_federal_amount(v, factor)),
            rate: bracket.rate,
        })
        .collect()
}

/// `base` scaled by the same price factor as the federal figures, with no floor
/// to a step increment. State schedules (`state_tax_data`) are approximate
/// presets or a user's own hand-edited figures, not a table with a known
/// statutory rounding rule — California's real `$11,456` first rung is not
/// a multiple of any round number. Flooring an arbitrary state figure to an
/// invented increment would silently clip it at `years == 0`, the same
/// failure a $50 federal floor would have caused; scaling without a floor
/// still indexes the schedule (#105's actual bug), just without the
/// step-not-drift realism `index_to` gives the federal table.
fn scaled_state_amount(base: f64, factor: f64) -> f64 {
    base * factor
}

/// A state bracket schedule scaled the same way as `scaled_state_amount`.
fn scaled_state_brackets(brackets: &[TaxBracket], factor: f64) -> Vec<TaxBracket> {
    brackets
        .iter()
        .map(|bracket| TaxBracket {
            up_to: bracket.up_to.map(|v| scaled_state_amount(v, factor)),
            rate: bracket.rate,
        })
        .collect()
}

/// The age at which a filer takes the additional standard deduction: 65 or
/// older by the end of the tax year. Statute (IRC 63(f)), so it lives here
/// beside the Social Security thresholds rather than in `TaxFigures` — only
/// the dollar amount is published each year.
///
/// The test is the age *attained during* the calendar year, `year - birth
/// year`, the same rule the catch-up contributions use. The IRS treats
/// someone as 65 the day before their birthday, which at month resolution
/// differs only for a January 1 birth.
const SENIOR_AGE: i32 = 65;

/// How many people sign a return, and so how many can each take the
/// additional standard deduction: two on a joint return, one otherwise. A
/// plan may model more people than that (the filing status is an assumption,
/// not derived from the household), and a Single filer with two people on the
/// plan still has one deduction to take.
fn filers_on_return(status: FilingStatus) -> usize {
    match status {
        FilingStatus::Single => 1,
        FilingStatus::MarriedFilingJointly => 2,
    }
}

/// How many periods' tables a `BracketTax` keeps once built: more years than
/// any lifetime a plan projects. A period past them is taxed all the same,
/// with its tables built for that one call.
const STORED_PERIODS: usize = 128;

/// Every figure `BracketTax::tax` uses that depends on the period and not on
/// the income: the indexed federal and state deductions and schedules.
struct PeriodTables {
    /// Federal, including the age-65 additional amounts.
    standard_deduction: f64,
    ordinary_brackets: Vec<TaxBracket>,
    capital_gains_brackets: Vec<TaxBracket>,
    state_standard_deduction: f64,
    state_brackets: Vec<TaxBracket>,
}

/// Federal + state tax from real bracket tables (#9), replacing the V1 flat
/// rate. Ordinary income and capital gains are taxed federally via their own
/// bracket schedules (gains stacked on top of ordinary taxable income, the
/// standard IRS stacking method) after one standard deduction off the total;
/// Social Security is taxed via the provisional-income partial-taxability
/// rule, whose "other income" includes realized gains. State tax applies
/// `state_tax`'s bracket schedule to ordinary income plus capital gains —
/// Social Security is excluded from the state base as a simplification
/// (most states with an income tax exempt it, fully or in large part).
///
/// Each period's tables are built the first time the period is taxed and
/// kept, because the drawdown's gross-up calls `tax` many times a year on
/// every Monte Carlo path. The fields are private so that nothing can change
/// the figures those tables were built from.
pub struct BracketTax {
    filing_status: FilingStatus,
    /// The federal deduction and schedules for `filing_status`, as published
    /// for `TaxFigures::tax_year`.
    federal: FederalSchedule,
    state_tax: StateTaxProfile,
    /// The run's price level. Indexes the federal brackets, the
    /// federal standard deduction, and the state schedule the same way
    /// `TaxFigures::annual_limit` indexes statutory contribution caps —
    /// otherwise a fixed nominal table taxes a household's flat *real*
    /// income at a rising *nominal* rate as the projection runs (#105). The
    /// federal figures floor to a round increment as they index
    /// (`indexed_federal_amount`), stepping the way the real statutory table
    /// does; the state figures scale by the same factor with no floor
    /// (`scaled_state_amount`), since they carry no such round increment to
    /// step to. The Social Security provisional-income thresholds are the
    /// one federal figure this does not touch: they are fixed by statute and
    /// have not moved since 1993. State indexing is a default a per-state
    /// override could turn off in the future — some states do not index —
    /// but that flag is out of scope here.
    prices: PriceLevel,
    /// Calendar years from the federal figures' tax year to period 0's.
    /// Federal figures index from their own tax year, like the contribution
    /// limits, so a plan starting in 2027 on 2026 figures is taxed on 2026's
    /// table grown a year rather than on it unchanged. The state schedule is
    /// the plan's own and has no tax year, so it indexes from period 0.
    federal_years_at_start: i32,
    /// The calendar year of period 0. Periods are calendar years, so
    /// period `n` is `start_year + n`; the age a filer has attained in it is
    /// that year less their birth year.
    start_year: i32,
    /// The birth year of each person this model files for: everyone on the
    /// plan for the joint return, the survivor(s) for the Single one after a
    /// death (`lib::tax_model`). Each who has turned 65 by a period adds the
    /// additional standard deduction to it, up to what one return can carry
    /// (`filers_on_return`). Empty is a valid answer — a plan with nobody on
    /// it, or a test that wants no age term — and takes no additional amount.
    filer_birth_years: Vec<i32>,
    /// Indexed by period. `OnceLock`, because Monte Carlo and the backtest
    /// tax many paths at once through one model.
    tables: Vec<OnceLock<PeriodTables>>,
}

impl BracketTax {
    /// The tax model for a household filing as `filing_status`, on
    /// `figures`, for a projection whose period 0 falls in `start_year`, for
    /// filers born in `filer_birth_years`.
    pub fn new(
        figures: &TaxFigures,
        filing_status: FilingStatus,
        state_tax: StateTaxProfile,
        prices: PriceLevel,
        start_year: i32,
        filer_birth_years: Vec<i32>,
    ) -> Self {
        BracketTax {
            filing_status,
            federal: figures.federal.for_status(filing_status),
            state_tax,
            prices,
            federal_years_at_start: start_year - figures.tax_year,
            start_year,
            filer_birth_years,
            tables: std::iter::repeat_with(OnceLock::new)
                .take(STORED_PERIODS)
                .collect(),
        }
    }

    /// The birth years this model files for.
    #[cfg(test)]
    pub(crate) fn filer_birth_years(&self) -> &[i32] {
        &self.filer_birth_years
    }

    /// How many of the filers have attained 65 by the end of `year`.
    fn seniors_in(&self, year: i32) -> usize {
        self.filer_birth_years
            .iter()
            .filter(|&&born| year - born >= SENIOR_AGE)
            .count()
            .min(filers_on_return(self.filing_status))
    }

    /// The figures in force in `period`, indexed from the published ones.
    ///
    /// Kept out of line, as `tax_past_stored_tables` is: both run rarely, and
    /// `tax`, which runs constantly, is left with the arithmetic.
    #[cold]
    #[inline(never)]
    fn tables_for(&self, period: PeriodIndex) -> PeriodTables {
        let year = self.start_year + period as i32;
        let tax_year = self.start_year - self.federal_years_at_start;
        // `None` in the figures' own tax year: see `indexed_federal_amount`.
        let federal_factor =
            (year != tax_year).then(|| self.prices.over_calendar_years(tax_year, year));
        let state_factor = self.prices.over_calendar_years(self.start_year, year);

        // The age-65 additional amount is per filer and indexes on its own,
        // like the base: each is a separately published figure.
        let seniors = self.seniors_in(year);
        PeriodTables {
            standard_deduction: indexed_federal_amount(
                self.federal.standard_deduction,
                federal_factor,
            ) + seniors as f64
                * indexed_federal_amount(
                    self.federal.additional_standard_deduction_65,
                    federal_factor,
                ),
            ordinary_brackets: indexed_federal_brackets(
                &self.federal.ordinary_brackets,
                federal_factor,
            ),
            capital_gains_brackets: indexed_federal_brackets(
                &self.federal.capital_gains_brackets,
                federal_factor,
            ),
            state_standard_deduction: scaled_state_amount(
                self.state_tax.standard_deduction,
                state_factor,
            ),
            state_brackets: scaled_state_brackets(&self.state_tax.brackets, state_factor),
        }
    }

    /// `tax` for a period past `STORED_PERIODS`, on tables built for the one
    /// call.
    #[cold]
    #[inline(never)]
    fn tax_past_stored_tables(&self, income: &IncomeBreakdown, period: PeriodIndex) -> TaxResult {
        self.tables_for(period).tax_on(income, self.filing_status)
    }
}

impl PeriodTables {
    /// The tax on `income`, filed as `status`, under these tables.
    #[inline]
    fn tax_on(&self, income: &IncomeBreakdown, status: FilingStatus) -> TaxResult {
        // Pub 915 Worksheet 1 line 3 is *all* other income in AGI, so realized
        // gains count toward provisional income alongside ordinary income.
        let gains = income.capital_gains.max(0.0);
        let taxable_ss = federally_taxable_social_security(
            income.ordinary + gains,
            income.social_security,
            status,
        );
        let federal_ordinary_income = income.ordinary + taxable_ss;

        // The deduction comes off total income, gains included, exactly as
        // Form 1040 line 15 does; the Qualified Dividends and Capital Gain
        // Tax Worksheet then bounds the gain taxed by what is left. Whatever
        // deduction ordinary income cannot absorb therefore shelters gain,
        // instead of being discarded. An HSA deduction that ordinary income
        // cannot absorb does too: it leaves `federal_ordinary_income` below
        // zero, and this one floor is the only one.
        let taxable_income = (federal_ordinary_income + gains - self.standard_deduction).max(0.0);
        let gains_taxed = gains.min(taxable_income);
        let taxable_ordinary = taxable_income - gains_taxed;
        let federal_ordinary_tax = bracket_tax(taxable_ordinary, &self.ordinary_brackets);

        // Capital gains stack on top of ordinary taxable income: tax the
        // combined total through the LTCG schedule, then back out the
        // portion attributable to ordinary income alone.
        let federal_gains_tax =
            bracket_tax(taxable_ordinary + gains_taxed, &self.capital_gains_brackets)
                - bracket_tax(taxable_ordinary, &self.capital_gains_brackets);

        let state_base =
            (income.ordinary + income.capital_gains - self.state_standard_deduction).max(0.0);
        let state_tax = bracket_tax(state_base, &self.state_brackets);

        TaxResult {
            tax: federal_ordinary_tax + federal_gains_tax + state_tax,
        }
    }
}

impl TaxModel for BracketTax {
    fn tax(&self, income: &IncomeBreakdown, period: PeriodIndex) -> TaxResult {
        match self.tables.get(period) {
            Some(stored) => stored
                .get_or_init(|| self.tables_for(period))
                .tax_on(income, self.filing_status),
            None => self.tax_past_stored_tables(income, period),
        }
    }
}

/// A household's filing status is a property of the *year*, not of the plan,
/// once the household can lose a member mid-projection (#34): a survivor may
/// file jointly through the year of the death and files Single after it —
/// the same income against roughly half the bracket widths and half the
/// standard deduction. This is the tax cliff a widow or widower actually
/// hits, and a `BracketTax` built once could not express it.
///
/// It stays behind the `TaxModel` trait as a new impl, per the architecture
/// invariants: two `BracketTax`es, each fixed once built, and the period the
/// household switches between them. Selecting on `period` — rather than widening
/// `IncomeBreakdown` to carry filing status — is what keeps
/// `DrawdownStrategy` out of it: the drawdown grosses withdrawals up through
/// `tax()` and has no business knowing the household's mortality schedule.
/// It is precomputable because mortality here is an assumption, not a draw
/// (see `Plan::first_death`).
pub struct SurvivorTax {
    /// Applies through the period the first death falls in, inclusive.
    pub household: BracketTax,
    /// Applies from `survivor_from` on.
    pub survivor: BracketTax,
    /// First period taxed as `survivor`. `None` when nothing changes —
    /// a one-person plan, or a household already filing Single.
    pub survivor_from: Option<PeriodIndex>,
}

impl TaxModel for SurvivorTax {
    fn tax(&self, income: &IncomeBreakdown, period: PeriodIndex) -> TaxResult {
        match self.survivor_from {
            Some(from) if period >= from => self.survivor.tax(income, period),
            _ => self.household.tax(income, period),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `BracketTax` on the built-in figures with period 0 in their own tax
    /// year, so every figure these tests hand-compute is the published table.
    fn bracket(
        filing_status: FilingStatus,
        state_tax: StateTaxProfile,
        inflation: f64,
    ) -> BracketTax {
        let figures = TaxFigures::tax_year_2026();
        BracketTax::new(
            &figures,
            filing_status,
            state_tax,
            PriceLevel::Constant(inflation),
            figures.tax_year,
            vec![],
        )
    }

    /// `bracket`, with filers born in `birth_years` on the return.
    fn bracket_for(
        filing_status: FilingStatus,
        inflation: f64,
        birth_years: Vec<i32>,
    ) -> BracketTax {
        let figures = TaxFigures::tax_year_2026();
        BracketTax::new(
            &figures,
            filing_status,
            StateTaxProfile::none(),
            PriceLevel::Constant(inflation),
            figures.tax_year,
            birth_years,
        )
    }

    fn federal(status: FilingStatus) -> FederalSchedule {
        TaxFigures::tax_year_2026().federal.for_status(status)
    }

    fn assert_close(actual: f64, expected: f64, label: &str) {
        assert!(
            (actual - expected).abs() < 1e-6,
            "{label}: expected {expected}, got {actual}"
        );
    }

    #[test]
    fn ordinary_income_below_standard_deduction_owes_no_federal_tax() {
        let tax = bracket(FilingStatus::Single, StateTaxProfile::none(), 0.0);
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary: 10_000.0,
                ..Default::default()
            },
            0,
        );
        assert_close(result.tax, 0.0, "tax below standard deduction");
    }

    #[test]
    fn ordinary_income_spans_multiple_federal_brackets() {
        let tax = bracket(FilingStatus::Single, StateTaxProfile::none(), 0.0);
        // taxable = 100_000 - 16_100 = 83_900, spanning 10/12/22% brackets.
        // 12_400*10% + (50_400-12_400)*12% + (83_900-50_400)*22%
        // = 1240 + 4560 + 7370 = 13170.0
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary: 100_000.0,
                ..Default::default()
            },
            0,
        );
        assert_close(result.tax, 13_170.0, "multi-bracket ordinary tax");
    }

    #[test]
    fn capital_gains_stack_on_top_of_ordinary_income() {
        let tax = bracket(FilingStatus::Single, StateTaxProfile::none(), 0.0);
        // Ordinary alone (40k - 16,100 = 23,900 taxable) stays under the
        // 49,450 0%-LTCG ceiling; gains stack from 23,900 to 73,900 taxable,
        // so 25,550 of the 50k gain falls in the 0% band and 24,450 in 15%.
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary: 40_000.0,
                capital_gains: 50_000.0,
                ..Default::default()
            },
            0,
        );
        let federal_ordinary =
            bracket_tax(23_900.0, &federal(FilingStatus::Single).ordinary_brackets);
        let expected_gains_tax = 24_450.0 * 0.15;
        assert_close(
            result.tax,
            federal_ordinary + expected_gains_tax,
            "stacked capital gains tax",
        );
    }

    /// The deduction comes off total income, so what ordinary income cannot
    /// absorb shelters gain (#142). MFJ 2026: deduction $32,200, 0% LTCG band
    /// to $98,900, 15% above. Worksheet on paper, no ordinary income:
    /// taxable income = 0 + 200,000 - 32,200 = 167,800, all of it gain;
    /// 0% on the first 98,900, 15% on 167,800 - 98,900 = 68,900
    /// -> 68,900 * 15% = 10,335. The engine used to charge 15,165, taxing the
    /// full 200,000 and discarding the deduction.
    #[test]
    fn unabsorbed_standard_deduction_shelters_capital_gains() {
        let tax = bracket(
            FilingStatus::MarriedFilingJointly,
            StateTaxProfile::none(),
            0.0,
        );
        let result = tax.tax(
            &IncomeBreakdown {
                capital_gains: 200_000.0,
                ..Default::default()
            },
            0,
        );
        assert_close(result.tax, 10_335.0, "gains with no ordinary income");
    }

    /// Partly absorbed: 10,000 of ordinary income uses 10,000 of the 32,200
    /// deduction and the other 22,200 shelters gain. Taxable income =
    /// 10,000 + 130,000 - 32,200 = 107,800, of which the ordinary part is
    /// 0 (the ordinary income is wholly offset by the deduction) and the gain
    /// taxed is 107,800; 15% * (107,800 - 98,900) = 15% * 8,900 = 1,335.
    #[test]
    fn deduction_is_shared_between_ordinary_income_and_gains() {
        let tax = bracket(
            FilingStatus::MarriedFilingJointly,
            StateTaxProfile::none(),
            0.0,
        );
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary: 10_000.0,
                capital_gains: 130_000.0,
                ..Default::default()
            },
            0,
        );
        assert_close(result.tax, 1_335.0, "gains with partly absorbed deduction");
    }

    /// Above the deduction the change is a no-op: ordinary income absorbs all
    /// of it and the whole gain is taxed. MFJ 2026, 50,000 ordinary and
    /// 200,000 gains: taxable ordinary = 50,000 - 32,200 = 17,800, taxed at
    /// 10% (under 24,800) = 1,780. Gains stack from 17,800 to 217,800; the
    /// 0% band ends at 98,900, so 217,800 - 98,900 = 118,900 is at 15%
    /// = 17,835. Total 19,615.
    #[test]
    fn deduction_change_is_a_no_op_when_ordinary_income_exceeds_it() {
        let tax = bracket(
            FilingStatus::MarriedFilingJointly,
            StateTaxProfile::none(),
            0.0,
        );
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary: 50_000.0,
                capital_gains: 200_000.0,
                ..Default::default()
            },
            0,
        );
        assert_close(result.tax, 19_615.0, "gains above an absorbed deduction");
    }

    /// The boundary: ordinary income exactly equal to the 32,200 deduction
    /// leaves taxable ordinary income at 0 and nothing to shelter gain, so
    /// the whole 200,000 is taxed: 15% * (200,000 - 98,900) = 15% * 101,100
    /// = 15,165. This is the figure the old code charged with no ordinary
    /// income at all, which is what made it wrong there.
    #[test]
    fn ordinary_income_exactly_equal_to_the_deduction_shelters_no_gain() {
        let tax = bracket(
            FilingStatus::MarriedFilingJointly,
            StateTaxProfile::none(),
            0.0,
        );
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary: 32_200.0,
                capital_gains: 200_000.0,
                ..Default::default()
            },
            0,
        );
        assert_close(result.tax, 15_165.0, "ordinary income equal to deduction");
    }

    /// Realized gains count as "other income" in the Social Security
    /// worksheet (Pub 915, Worksheet 1, line 3). MFJ, benefit 68,000, no
    /// ordinary income, gains 80,000:
    ///   line 1 = 68,000; line 2 = 34,000; line 3 = 80,000;
    ///   line 5 = 114,000; line 7 = 114,000
    ///   line 9 = 114,000 - 32,000 = 82,000; line 10 = 12,000;
    ///   line 11 = 70,000; line 12 = min(82,000, 12,000) = 12,000;
    ///   line 13 = 6,000; line 14 = min(34,000, 6,000) = 6,000;
    ///   line 15 = 85% * 70,000 = 59,500; line 16 = 65,500;
    ///   line 17 = 85% * 68,000 = 57,800; line 18 = min(65,500, 57,800)
    ///   = 57,800 taxable.
    /// Ignoring the gains gave provisional income 34,000 and only 1,000.
    #[test]
    fn capital_gains_count_toward_social_security_provisional_income() {
        let tax = bracket(
            FilingStatus::MarriedFilingJointly,
            StateTaxProfile::none(),
            0.0,
        );
        // Federal: 57,800 + 80,000 - 32,200 = 105,600 taxable income, of
        // which 80,000 is gain and 25,600 ordinary. Ordinary: 10% * 24,800
        // + 12% * 800 = 2,480 + 96 = 2,576. Gains stack from 25,600 to
        // 105,600 through a 0% band ending at 98,900: 15% * 6,700 = 1,005.
        let result = tax.tax(
            &IncomeBreakdown {
                capital_gains: 80_000.0,
                social_security: 68_000.0,
                ..Default::default()
            },
            0,
        );
        assert_close(
            result.tax,
            3_581.0,
            "benefit taxed with gains in provisional income",
        );
    }

    #[test]
    fn social_security_untaxed_below_base_threshold() {
        // Provisional income = 0 + 0.5*20k = 10k, well under the 25k base.
        let taxable = federally_taxable_social_security(0.0, 20_000.0, FilingStatus::Single);
        assert_close(taxable, 0.0, "SS below base threshold");
    }

    #[test]
    fn social_security_partially_taxed_in_middle_tier() {
        // other income 20k + 0.5*20k = 30k provisional, between 25k/34k base/additional.
        // tier1 = min(0.5*(30k-25k), 0.5*20k) = min(2500, 10000) = 2500.
        let taxable = federally_taxable_social_security(20_000.0, 20_000.0, FilingStatus::Single);
        assert_close(taxable, 2_500.0, "SS middle tier");
    }

    #[test]
    fn social_security_capped_at_85_percent_when_provisional_income_is_high() {
        let taxable = federally_taxable_social_security(200_000.0, 20_000.0, FilingStatus::Single);
        assert_close(taxable, 20_000.0 * 0.85, "SS capped at 85%");
    }

    /// A large benefit with provisional income only modestly past the
    /// additional threshold: the 50%-tier must stop contributing at half the
    /// base-to-additional gap ($4,500 for Single) rather than at half the
    /// benefit, or this overshoots — and unlike the above case, the overall
    /// 85%-of-benefit cap doesn't happen to mask the difference here.
    #[test]
    fn social_security_fifty_percent_tier_caps_at_half_the_threshold_gap() {
        let taxable = federally_taxable_social_security(0.0, 100_000.0, FilingStatus::Single);
        // provisional = 50k; tier1 = min(12.5k, 50k, 4.5k) = 4.5k;
        // tier2 = 0.85*(50k-34k) = 13.6k; total = 18.1k, well under 85k cap.
        assert_close(taxable, 18_100.0, "SS 50%-tier capped by threshold gap");
    }

    #[test]
    fn state_tax_uses_its_own_bracket_schedule_and_deduction() {
        let tax = bracket(
            FilingStatus::Single,
            StateTaxProfile {
                state: crate::model::StateCode::Other,
                brackets: vec![TaxBracket {
                    up_to: None,
                    rate: 0.05,
                }],
                standard_deduction: 5_000.0,
            },
            0.0,
        );
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary: 16_100.0, // exactly the federal standard deduction: $0 federal tax
                ..Default::default()
            },
            0,
        );
        // State: (16,100 - 5,000) * 5% = 555; federal: 0.
        assert_close(result.tax, 555.0, "state-only tax");
    }

    fn survivor_tax(survivor_from: Option<usize>) -> SurvivorTax {
        SurvivorTax {
            household: bracket(
                FilingStatus::MarriedFilingJointly,
                StateTaxProfile::none(),
                0.0,
            ),
            survivor: bracket(FilingStatus::Single, StateTaxProfile::none(), 0.0),
            survivor_from,
        }
    }

    /// The same income, taxed on either side of the transition: identical
    /// dollars, a materially larger bill once the brackets halve.
    #[test]
    fn filing_status_switches_at_the_survivor_period() {
        let tax = survivor_tax(Some(5));
        let income = IncomeBreakdown {
            ordinary: 120_000.0,
            ..Default::default()
        };
        let joint = tax.tax(&income, 4).tax;
        let single = tax.tax(&income, 5).tax;

        let expected_joint = bracket(
            FilingStatus::MarriedFilingJointly,
            StateTaxProfile::none(),
            0.0,
        )
        .tax(&income, 4)
        .tax;
        let expected_single = bracket(FilingStatus::Single, StateTaxProfile::none(), 0.0)
            .tax(&income, 5)
            .tax;

        assert_close(
            joint,
            expected_joint,
            "pre-transition tax is the joint bill",
        );
        assert_close(
            single,
            expected_single,
            "post-transition tax is the single bill",
        );
        assert!(
            single > joint,
            "the survivor's bill must rise on the same income: {joint} -> {single}"
        );
    }

    /// `None` is the no-transition case — a one-person plan, or a household
    /// already filing Single — and must never reach the survivor brackets.
    #[test]
    fn no_transition_taxes_every_period_as_the_household() {
        let tax = survivor_tax(None);
        let income = IncomeBreakdown {
            ordinary: 120_000.0,
            ..Default::default()
        };
        assert_close(
            tax.tax(&income, 99).tax,
            tax.tax(&income, 0).tax,
            "status never changes",
        );
    }

    /// #105: a household with flat *real* income pays the same *real* tax
    /// whether that income lands in year 0 or year 25, once brackets and
    /// the standard deduction index with inflation. Before the fix, the
    /// same real income drifted into ever-higher nominal brackets against a
    /// standard deduction that never grew — this is the bracket-creep bug
    /// the indexing exists to close. A small tolerance accounts for the $25
    /// rounding `indexed_federal_amount` applies.
    #[test]
    fn flat_real_income_pays_the_same_real_tax_decades_apart() {
        let inflation = 0.03;
        let tax = bracket(FilingStatus::Single, StateTaxProfile::none(), inflation);
        let real_income = 150_000.0;
        let price_level_at_25 = (1.0 + inflation).powi(25);

        let tax_at_year_0 = tax
            .tax(
                &IncomeBreakdown {
                    ordinary: real_income,
                    ..Default::default()
                },
                0,
            )
            .tax;
        let nominal_tax_at_year_25 = tax
            .tax(
                &IncomeBreakdown {
                    ordinary: real_income * price_level_at_25,
                    ..Default::default()
                },
                25,
            )
            .tax;
        let real_tax_at_year_25 = nominal_tax_at_year_25 / price_level_at_25;

        assert!(
            (real_tax_at_year_25 - tax_at_year_0).abs() < 100.0,
            "real tax should hold roughly flat: year 0 {tax_at_year_0}, year 25 (real) {real_tax_at_year_25}"
        );
    }

    /// The Social Security provisional-income thresholds are fixed by
    /// statute (#105) — unlike the ordinary brackets and standard
    /// deduction, which index every period, the dollar amount of a benefit
    /// that becomes taxable must not move just because the bracket schedule
    /// taxing it has indexed.
    #[test]
    fn ordinary_brackets_and_deduction_index_but_social_security_thresholds_do_not() {
        let status = FilingStatus::Single;
        let inflation = 0.03;
        let years = 30.0;
        let tax = bracket(status, StateTaxProfile::none(), inflation);
        let income = IncomeBreakdown {
            ordinary: 60_000.0,
            social_security: 20_000.0,
            ..Default::default()
        };

        // Computed with the *unindexed* statutory thresholds, matching what
        // `BracketTax::tax` must still use internally.
        let taxable_ss = federally_taxable_social_security(60_000.0, 20_000.0, status);
        let std_deduction = indexed_federal_amount(
            federal(status).standard_deduction,
            Some((1.0 + inflation).powf(years)),
        );
        let taxable_ordinary = (60_000.0 + taxable_ss - std_deduction).max(0.0);
        let expected = bracket_tax(
            taxable_ordinary,
            &indexed_federal_brackets(
                &federal(status).ordinary_brackets,
                Some((1.0 + inflation).powf(years)),
            ),
        );

        assert_close(
            tax.tax(&income, 30).tax,
            expected,
            "year-30 tax should use indexed brackets/deduction over the fixed SS-taxable amount",
        );
    }

    /// The state schedule indexes too, by default (#105) — scaled by the
    /// same compounding factor as federal, though without federal's $25
    /// floor, since a state's own figures carry no known round increment.
    #[test]
    fn state_bracket_and_deduction_index_with_inflation() {
        let inflation = 0.03;
        let years = 10.0;
        let state_tax = StateTaxProfile {
            state: crate::model::StateCode::Other,
            brackets: vec![
                TaxBracket {
                    up_to: Some(10_000.0),
                    rate: 0.03,
                },
                TaxBracket {
                    up_to: None,
                    rate: 0.06,
                },
            ],
            standard_deduction: 2_000.0,
        };
        let tax = bracket(FilingStatus::Single, state_tax.clone(), inflation);
        let income = IncomeBreakdown {
            ordinary: 16_100.0, // exactly the *unindexed* federal standard deduction
            ..Default::default()
        };

        let indexed_deduction =
            scaled_state_amount(state_tax.standard_deduction, (1.0 + inflation).powf(years));
        let indexed_state_brackets =
            scaled_state_brackets(&state_tax.brackets, (1.0 + inflation).powf(years));
        assert!(
            indexed_deduction > state_tax.standard_deduction,
            "sanity: nonzero inflation over 10 years must raise the deduction"
        );

        let federal_std_deduction = indexed_federal_amount(
            federal(FilingStatus::Single).standard_deduction,
            Some((1.0 + inflation).powf(years)),
        );
        assert!(
            federal_std_deduction > 16_100.0,
            "sanity: the indexed federal deduction must have grown past this income, \
             so the federal share of the expected total below is exactly 0"
        );
        let expected_state = bracket_tax(
            (16_100.0 - indexed_deduction).max(0.0),
            &indexed_state_brackets,
        );

        assert_close(
            tax.tax(&income, 10).tax,
            expected_state,
            "state tax should use the indexed state schedule and deduction",
        );
    }

    /// Federal figures index from their own tax year, not from the
    /// projection's start: a plan starting a year after the figures' tax
    /// year is taxed in period 0 exactly as one starting in that year is in
    /// period 1. The state schedule has no tax year and still starts at period
    /// 0, which is why this uses no state tax.
    #[test]
    fn federal_figures_index_from_their_tax_year() {
        let figures = TaxFigures::tax_year_2026();
        let income = IncomeBreakdown {
            ordinary: 90_000.0,
            capital_gains: 20_000.0,
            ..Default::default()
        };
        let starting_in_tax_year = BracketTax::new(
            &figures,
            FilingStatus::Single,
            StateTaxProfile::none(),
            PriceLevel::Constant(0.03),
            figures.tax_year,
            vec![],
        );
        let starting_a_year_later = BracketTax::new(
            &figures,
            FilingStatus::Single,
            StateTaxProfile::none(),
            PriceLevel::Constant(0.03),
            figures.tax_year + 1,
            vec![],
        );
        assert_close(
            starting_a_year_later.tax(&income, 0).tax,
            starting_in_tax_year.tax(&income, 1).tax,
            "period 0 a year after the tax year is the tax year's period 1",
        );
        assert!(
            starting_a_year_later.tax(&income, 0).tax < starting_in_tax_year.tax(&income, 0).tax,
            "a year of indexing must widen the brackets"
        );
    }

    /// A `BracketTax` on the 2026 figures at 3% inflation, no state tax,
    /// with period 0 in `start_year`.
    fn inflating_from(start_year: i32) -> BracketTax {
        BracketTax::new(
            &TaxFigures::tax_year_2026(),
            FilingStatus::Single,
            StateTaxProfile::none(),
            PriceLevel::Constant(0.03),
            start_year,
            vec![1990],
        )
    }

    /// Only so many periods' tables are kept; a later period is still taxed,
    /// on its own year's figures. The expected side reaches the same calendar
    /// year as its period 0, which is stored — federal figures only, since
    /// those index from their tax year wherever the projection starts.
    #[test]
    fn a_period_past_the_stored_tables_is_taxed_on_its_own_year() {
        let income = IncomeBreakdown {
            ordinary: 5_000_000.0,
            capital_gains: 2_000_000.0,
            ..Default::default()
        };
        let model = inflating_from(2026);
        for period in [STORED_PERIODS - 1, STORED_PERIODS, STORED_PERIODS + 40] {
            let expected = inflating_from(2026 + period as i32).tax(&income, 0).tax;
            assert_eq!(model.tax(&income, period).tax, expected, "period {period}");
            assert_eq!(model.tax(&income, period).tax, expected, "period {period}");
        }
    }

    /// Kept tables belong to the period they were built for, in whatever
    /// order the periods are asked for.
    #[test]
    fn each_period_keeps_its_own_tables() {
        let income = IncomeBreakdown {
            ordinary: 90_000.0,
            capital_gains: 40_000.0,
            ..Default::default()
        };
        let model = inflating_from(2026);
        for period in [30, 0, 12, 30, 0, 12] {
            let expected = inflating_from(2026 + period as i32).tax(&income, 0).tax;
            assert_eq!(model.tax(&income, period).tax, expected, "period {period}");
        }
    }

    /// The standard deduction a `BracketTax` applies, read back off the
    /// smallest tax it can charge: taxable income inside the 10% bracket, so
    /// `ordinary - tax / 0.10` is the deduction with no arithmetic of the
    /// model's own in it. The income is chosen per status to keep taxable
    /// income under that bracket's ceiling ($12,400 Single, $24,800 joint).
    fn deduction_applied(tax: &BracketTax) -> f64 {
        let ordinary = match tax.filing_status {
            FilingStatus::Single => 25_000.0,
            FilingStatus::MarriedFilingJointly => 40_000.0,
        };
        let result = tax.tax(
            &IncomeBreakdown {
                ordinary,
                ..Default::default()
            },
            0,
        );
        ordinary - result.tax / 0.10
    }

    /// The 2026 totals as Rev. Proc. 2025-32 states them, typed in rather than
    /// derived: $32,200 plus $1,650 per spouse aged 65 or older on a joint
    /// return, $16,100 plus $2,050 for a single filer.
    #[test]
    fn the_2026_published_deductions_for_filers_aged_65_and_over() {
        // Born in 1950, so 76 in 2026.
        let both = bracket_for(FilingStatus::MarriedFilingJointly, 0.0, vec![1950, 1950]);
        assert_close(deduction_applied(&both), 35_500.0, "MFJ, both 65+");

        // One 76, one 55.
        let one = bracket_for(FilingStatus::MarriedFilingJointly, 0.0, vec![1950, 1971]);
        assert_close(deduction_applied(&one), 33_850.0, "MFJ, one 65+");

        let single = bracket_for(FilingStatus::Single, 0.0, vec![1950]);
        assert_close(deduction_applied(&single), 18_150.0, "Single, 65+");
    }

    /// Nobody 65 means the base deduction and nothing else, for either status
    /// and however many people are on the plan.
    #[test]
    fn a_household_under_65_is_unaffected() {
        let joint = bracket_for(FilingStatus::MarriedFilingJointly, 0.0, vec![1971, 1973]);
        assert_close(deduction_applied(&joint), 32_200.0, "MFJ under 65");

        let single = bracket_for(FilingStatus::Single, 0.0, vec![1971]);
        assert_close(deduction_applied(&single), 16_100.0, "Single under 65");
    }

    /// Age attained *during* the year, the rule the catch-up contributions
    /// use: born in 1961, a filer is 64 in 2025 and takes the additional
    /// amount from 2026 — the whole of the year they turn 65, whatever the
    /// month. With no inflation 2025 and 2026 share a table, so the age term
    /// is all that can move between them.
    ///
    /// $40,000 of ordinary income, Single. 2025: taxable 40,000 - 16,100 =
    /// 23,900 -> 10% * 12,400 + 12% * 11,500 = 1,240 + 1,380 = 2,620.
    /// 2026: taxable 40,000 - 18,150 = 21,850 -> 1,240 + 12% * 9,450 =
    /// 1,240 + 1,134 = 2,374.
    #[test]
    fn the_additional_deduction_starts_in_the_year_the_filer_turns_65() {
        let figures = TaxFigures::tax_year_2026();
        let tax = BracketTax::new(
            &figures,
            FilingStatus::Single,
            StateTaxProfile::none(),
            PriceLevel::Constant(0.0),
            2025,
            vec![1961],
        );
        let income = IncomeBreakdown {
            ordinary: 40_000.0,
            ..Default::default()
        };
        assert_close(tax.tax(&income, 0).tax, 2_620.0, "64 in 2025");
        assert_close(tax.tax(&income, 1).tax, 2_374.0, "65 in 2026");
        assert_close(tax.tax(&income, 2).tax, 2_374.0, "66 in 2027");
    }

    /// The Single figure is larger per person than the joint one, so the
    /// survivor's return takes more per head than the couple's did (#34).
    ///
    /// $40,000 of ordinary income. Couple, both 65+: taxable 40,000 - 35,500 =
    /// 4,500 at 10% = 450. Survivor, 65+: taxable 40,000 - 18,150 = 21,850 ->
    /// 1,240 + 12% * 9,450 = 2,374.
    #[test]
    fn a_survivor_takes_the_larger_single_amount() {
        let survivor = SurvivorTax {
            household: bracket_for(FilingStatus::MarriedFilingJointly, 0.0, vec![1950, 1950]),
            survivor: bracket_for(FilingStatus::Single, 0.0, vec![1950]),
            survivor_from: Some(3),
        };
        let income = IncomeBreakdown {
            ordinary: 40_000.0,
            ..Default::default()
        };
        assert_close(survivor.tax(&income, 2).tax, 450.0, "couple, both 65+");
        assert_close(survivor.tax(&income, 3).tax, 2_374.0, "survivor, 65+");
    }

    /// The measured case in #143: MFJ, both 65+, $68,000 of Social Security
    /// and $40,000 drawn from pre-tax accounts. Provisional income =
    /// 40,000 + 34,000 = 74,000; the 85% tier is the lesser of 85% of the
    /// benefit and 6,000 + 85% * (74,000 - 44,000) = 31,500, so 31,500 of the
    /// benefit is taxable and federal ordinary income is 71,500. Less the
    /// $35,500 deduction, 36,000 is taxable: 10% * 24,800 + 12% * 11,200 =
    /// 2,480 + 1,344 = 3,824. The base deduction alone gave 4,220.
    #[test]
    fn a_retired_couple_with_social_security_pays_the_measured_tax() {
        let income = IncomeBreakdown {
            ordinary: 40_000.0,
            social_security: 68_000.0,
            ..Default::default()
        };
        let both = bracket_for(FilingStatus::MarriedFilingJointly, 0.0, vec![1950, 1950]);
        assert_close(both.tax(&income, 0).tax, 3_824.0, "both 65+");
        let neither = bracket_for(FilingStatus::MarriedFilingJointly, 0.0, vec![]);
        assert_close(neither.tax(&income, 0).tax, 4_220.0, "no additional amount");
    }

    /// A return carries one additional amount per signer: a Single filer with
    /// two people on the plan still has one to take, and a joint return with
    /// three has two.
    #[test]
    fn additional_deductions_are_capped_at_the_filers_on_the_return() {
        let single = bracket_for(FilingStatus::Single, 0.0, vec![1950, 1950]);
        assert_close(deduction_applied(&single), 18_150.0, "Single, two 65+");

        let joint = bracket_for(
            FilingStatus::MarriedFilingJointly,
            0.0,
            vec![1950, 1950, 1950],
        );
        assert_close(deduction_applied(&joint), 35_500.0, "MFJ, three 65+");
    }

    /// The additional amount indexes with the table, like the base, each
    /// floored to its own $25 step. Ten years at 3% takes the Single base
    /// $16,100 -> $21,625 and the additional $2,050 -> $2,750.
    #[test]
    fn the_additional_deduction_indexes_with_inflation() {
        let tax = bracket_for(FilingStatus::Single, 0.03, vec![1950]);
        let income = IncomeBreakdown {
            ordinary: 60_000.0,
            ..Default::default()
        };
        let brackets = indexed_federal_brackets(
            &federal(FilingStatus::Single).ordinary_brackets,
            Some(1.03f64.powf(10.0)),
        );
        let base = indexed_federal_amount(16_100.0, Some(1.03f64.powf(10.0)));
        let additional = indexed_federal_amount(2_050.0, Some(1.03f64.powf(10.0)));
        assert!(
            additional > 2_050.0,
            "sanity: ten years of 3% must index it"
        );
        assert_close(
            tax.tax(&income, 10).tax,
            bracket_tax(60_000.0 - base - additional, &brackets),
            "base and additional indexed separately",
        );
    }
}
