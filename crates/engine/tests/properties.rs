//! Invariant checks over a grid of plan variations. Not exhaustive fuzzing —
//! a deliberate sweep of the knobs users will actually turn.

use engine::model::TaxFigures;
use engine::model::{
    AccountKind, GrowthRule, OneTimeContribution, Plan, PriceLevel, StrategyRates, StreamBoundary,
    YearMonth,
};
use engine::presets::seed_plan;
use engine::strategies::{PeriodIndex, ReturnModel, StochasticReturns, StrategyReturns};
use engine::{run_deterministic, run_monte_carlo, run_with, MonteCarloConfig, SimWarning};

/// Variations of the seed plan: spending level × retirement shift × returns.
fn plan_grid() -> Vec<Plan> {
    let mut plans = Vec::new();
    for spending_scale in [0.5, 1.0, 1.6, 2.5] {
        for retirement_shift_years in [-5, 0, 5] {
            for return_scale in [0.5, 1.0] {
                let mut plan = seed_plan();
                for stream in &mut plan.streams {
                    if stream.id == "household-spending" {
                        stream.annual_amount *= spending_scale;
                    }
                }
                for person in &mut plan.people {
                    person.retirement = person.retirement.add_years(retirement_shift_years);
                }
                plan.assumptions.strategy_returns =
                    plan.assumptions.strategy_returns.map(|r| r * return_scale);
                // A lump sum from outside the plan at the first retirement,
                // so the shifted dates move the year it lands in.
                let owner = plan.people[0].id.clone();
                plan.accounts
                    .iter_mut()
                    .find(|a| a.id == "taxable-brokerage")
                    .expect("seed plan has a taxable brokerage")
                    .one_time_contributions
                    .push(OneTimeContribution {
                        id: "windfall".to_string(),
                        name: "Windfall".to_string(),
                        amount: 250_000.0,
                        growth: GrowthRule::Inflation,
                        date: StreamBoundary::AtRetirement(owner),
                    });
                plans.push(plan);
            }
        }
    }
    plans
}

#[test]
fn invariants_hold_across_plan_grid() {
    let mut landed = 0;
    for (i, plan) in plan_grid().iter().enumerate() {
        let projection = run_deterministic(plan, &TaxFigures::tax_year_2026());
        assert!(
            !projection.snapshots.is_empty(),
            "plan {i}: empty projection"
        );

        let depletion_period = projection.warnings.iter().find_map(|w| match w {
            SimWarning::DepletedFunds { period } => Some(*period),
            _ => None,
        });

        let mut prev_deflator = 0.0;
        let mut prev_start: Option<YearMonth> = None;
        for snapshot in &projection.snapshots {
            // Balances never go negative and always sum to net worth.
            let mut sum = 0.0;
            for (id, balance) in &snapshot.balances {
                assert!(
                    *balance >= -1e-6,
                    "plan {i} period {}: negative balance in {id}: {balance}",
                    snapshot.period
                );
                sum += balance;
            }
            assert!(
                (sum - snapshot.net_worth).abs() < 1e-6,
                "plan {i} period {}: net worth {} != balance sum {sum}",
                snapshot.period,
                snapshot.net_worth
            );

            // Cash conservation: money in = money out, except an uncovered
            // shortfall, which is only permitted once depletion was warned.
            let gross_withdrawals: f64 = snapshot.withdrawals.values().sum();
            let inflow = snapshot.income + gross_withdrawals;
            let outflow =
                snapshot.contributions + snapshot.expenses + snapshot.taxes + snapshot.surplus;
            let uncovered = outflow - inflow;
            let tolerance = 1e-6 * outflow.abs().max(1.0);
            assert!(
                uncovered > -tolerance,
                "plan {i} period {}: inflow {inflow} exceeds outflow {outflow}",
                snapshot.period
            );
            if uncovered > tolerance {
                let depleted_by_now = depletion_period.is_some_and(|p| p <= snapshot.period);
                assert!(
                    depleted_by_now,
                    "plan {i} period {}: uncovered shortfall {uncovered} without depletion warning",
                    snapshot.period
                );
            }

            // Attribution (#67): the per-stream and per-account maps are
            // decompositions of the scalars beside them, never additions
            // to them, and every key names a stream the run reports.
            let sums = |m: &std::collections::BTreeMap<String, f64>| m.values().sum::<f64>();
            let close = |a: f64, b: f64| (a - b).abs() <= 1e-6 * a.abs().max(1.0);
            assert!(
                close(snapshot.income, sums(&snapshot.income_by_stream)),
                "plan {i} period {}: income_by_stream does not sum to income",
                snapshot.period
            );
            assert!(
                close(snapshot.expenses, sums(&snapshot.expenses_by_stream)),
                "plan {i} period {}: expenses_by_stream does not sum to expenses",
                snapshot.period
            );
            assert!(
                close(
                    snapshot.contributions,
                    sums(&snapshot.contributions_by_account)
                ),
                "plan {i} period {}: contributions_by_account does not sum to contributions",
                snapshot.period
            );
            // One-time contributions sit outside the cash identity above,
            // and the engine's own list of them is a decomposition of the
            // snapshot's figure, as the maps are.
            let listed: f64 = projection
                .one_time
                .iter()
                .filter(|o| o.period == snapshot.period)
                .map(|o| o.amount)
                .sum();
            assert!(
                close(snapshot.one_time_contributions, listed),
                "plan {i} period {}: one_time does not sum to one_time_contributions",
                snapshot.period
            );
            assert!(
                snapshot.withdrawal_taxes >= -1e-9
                    && snapshot.withdrawal_taxes <= snapshot.taxes + tolerance,
                "plan {i} period {}: withdrawal_taxes {} outside [0, taxes {}]",
                snapshot.period,
                snapshot.withdrawal_taxes,
                snapshot.taxes
            );
            for id in snapshot
                .income_by_stream
                .keys()
                .chain(snapshot.expenses_by_stream.keys())
            {
                assert!(
                    projection.streams.iter().any(|s| &s.id == id),
                    "plan {i} period {}: stream {id} attributed but not listed",
                    snapshot.period
                );
            }

            // Deflator grows monotonically; periods advance uniformly.
            assert!(
                snapshot.deflator > prev_deflator,
                "plan {i} period {}: deflator not increasing",
                snapshot.period
            );
            prev_deflator = snapshot.deflator;
            if let Some(prev) = prev_start {
                assert_eq!(
                    prev.months_until(snapshot.period_start),
                    12,
                    "plan {i} period {}: non-annual step",
                    snapshot.period
                );
            }
            prev_start = Some(snapshot.period_start);
        }

        // Never more than once, wherever the shifted retirement puts it.
        assert!(
            projection.one_time.len() <= 1,
            "plan {i}: {:?}",
            projection.one_time
        );
        landed += projection.one_time.len();
    }
    assert!(landed > 0, "the grid's windfall landed nowhere");
}

#[test]
fn extreme_spending_depletes_and_warns() {
    let mut plan = seed_plan();
    for stream in &mut plan.streams {
        if stream.id == "household-spending" {
            stream.annual_amount = 1_000_000.0;
        }
    }
    let projection = run_deterministic(&plan, &TaxFigures::tax_year_2026());
    assert!(projection
        .warnings
        .iter()
        .any(|w| matches!(w, SimWarning::DepletedFunds { .. })));
    let last = projection.snapshots.last().unwrap();
    assert!(
        last.net_worth < 1.0,
        "expected depleted portfolio, net worth {}",
        last.net_worth
    );
}

#[test]
fn seed_plan_is_solvent_through_plan_end() {
    let projection = run_deterministic(&seed_plan(), &TaxFigures::tax_year_2026());
    assert!(
        !projection
            .warnings
            .iter()
            .any(|w| matches!(w, SimWarning::DepletedFunds { .. })),
        "seed plan should not deplete: {:?}",
        projection.warnings
    );
    // Jordan (born 1987-06, life_expectancy_age 96) reaches 96 in 2083-06 —
    // the later of the two people's own expectancies, and the plan's
    // horizon; annual periods from 2026-01 → ceil(689 / 12) = 58 snapshots.
    assert_eq!(projection.snapshots.len(), 58);
}

/// The seed plan with every strategy at one volatility, starting in `month`,
/// so both a partial and a full first year are covered.
fn volatile_plan(volatility: f64, month: u8) -> Plan {
    let mut plan = seed_plan();
    plan.sim_config.start.month = month;
    plan.assumptions.dividend_yield = 0.015;
    plan.assumptions.strategy_volatility = plan.assumptions.strategy_volatility.map(|_| volatility);
    plan
}

/// At high volatility a year can be drawn below −100% (#231). An account can
/// lose everything it holds and no more, so nothing goes below zero.
#[test]
fn no_balance_goes_below_zero_at_high_volatility() {
    let figures = TaxFigures::tax_year_2026();
    let seed = 1;
    for (volatility, month) in [(0.6, 1), (0.6, 9), (1.0, 1)] {
        let plan = volatile_plan(volatility, month);
        let assumptions = &plan.assumptions;
        let prices = PriceLevel::Constant(assumptions.inflation);
        let returns = StochasticReturns::new(
            &assumptions.strategy_returns,
            &assumptions.strategy_volatility,
            u64::from(seed),
        );

        let mut total_losses = 0;
        for path in 0..200 {
            let projection = run_with(&plan, &figures, &prices, &returns, path);
            for snapshot in &projection.snapshots {
                let drawn = returns.returns_for(snapshot.period, path);
                total_losses += usize::from(drawn.moderate < -1.0);
                for (id, balance) in &snapshot.balances {
                    assert!(
                        *balance >= 0.0,
                        "volatility {volatility}, path {path}, period {}: {id} holds {balance}",
                        snapshot.period
                    );
                }
            }
        }
        assert!(total_losses > 0, "no year was drawn below −100%");

        // The figures the app shows, over the same paths.
        let config = MonteCarloConfig { n_paths: 200, seed };
        let result = run_monte_carlo(&plan, &figures, &config);
        assert!(result.percentiles.iter().all(|p| p.p10 >= 0.0));
        let groups = [result.diagnostics.failed, result.diagnostics.succeeded];
        for group in groups.iter().flatten() {
            assert!(group.min_net_worth.p10 >= 0.0);
            let early = group.early_retirement_return.expect("the plan retires");
            assert!(early.p10 >= -1.0, "early return {}", early.p10);
        }
    }
}

/// The plan's own returns, except for one bad year.
struct OneBadYear {
    usual: StrategyRates,
    period: PeriodIndex,
    rate: f64,
}

impl ReturnModel for OneBadYear {
    fn returns_for(&self, period: PeriodIndex, _path_id: u64) -> StrategyReturns {
        self.usual.map(|usual| {
            if period == self.period {
                self.rate
            } else {
                usual
            }
        })
    }
}

/// Every figure of the projection, recorded growth included, reads a return
/// below −100% as exactly −100%.
#[test]
fn a_return_below_a_total_loss_is_a_total_loss() {
    for month in [1, 9] {
        let plan = volatile_plan(0.0, month);
        for period in [0, 3] {
            let run = |rate| {
                let returns = OneBadYear {
                    usual: plan.assumptions.strategy_returns,
                    period,
                    rate,
                };
                let prices = PriceLevel::Constant(plan.assumptions.inflation);
                run_with(&plan, &TaxFigures::tax_year_2026(), &prices, &returns, 0)
            };
            let total_loss = run(-1.0);
            for account in &plan.accounts {
                let left = total_loss.snapshots[period].balances[&account.id];
                if account.kind != AccountKind::Savings {
                    assert_eq!(left, 0.0, "{} after losing everything", account.id);
                }
            }
            assert_eq!(
                format!("{:?}", run(-1.3)),
                format!("{total_loss:?}"),
                "start month {month}, bad year {period}"
            );
        }
    }
}
