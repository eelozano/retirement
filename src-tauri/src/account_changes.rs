//! What the app tells the user after an edit to an account reached settings
//! they may not be looking at (#202, #227). The rules themselves are the
//! engine's, in `engine::model::settle_accounts`.

use engine::model::{
    compose, decompose, settle_accounts, AccountsBefore, Household, Plan, Scenario, Settled,
};
use serde::Serialize;

/// The same thing done to one or more scenarios, given by name. The frontend
/// mirrors it as `ScenarioChange` in `src/lib/api.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ScenarioChange {
    pub what: String,
    pub scenarios: Vec<String>,
}

/// What a save did beyond the scenario it was asked to save. The frontend
/// mirrors it as `AccountEffects` in `src/lib/api.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct AccountEffects {
    pub changed: Vec<ScenarioChange>,
    /// What keeps a scenario from projecting until the user has dealt with it.
    pub left: Vec<ScenarioChange>,
}

impl AccountEffects {
    /// Adds what was done to the scenario called `scenario`.
    pub(crate) fn add(&mut self, scenario: &str, settled: Settled) {
        for (list, said) in [
            (&mut self.changed, settled.changed),
            (&mut self.left, settled.left),
        ] {
            for what in said {
                match list.iter_mut().find(|c| c.what == what) {
                    Some(change) => change.scenarios.push(scenario.to_string()),
                    None => list.push(ScenarioChange {
                        what,
                        scenarios: vec![scenario.to_string()],
                    }),
                }
            }
        }
    }
}

/// The open plan with its settings brought into line with its accounts, and
/// what that changed. The frontend mirrors it as `SettledPlan`.
#[derive(Serialize)]
pub struct SettledPlan {
    plan: Plan,
    changed: Vec<String>,
}

/// `settle_accounts` for the plan on screen, whose accounts were `before` when
/// it was last saved. Goes by plans alone and reads nothing from disk, so an
/// edit still projects when the disk can't be reached.
pub fn settle_open(mut plan: Plan, before: &Plan) -> SettledPlan {
    // What is left to the user is said by validation, on this very screen.
    let Settled { changed, left: _ } = settle_accounts(&mut plan, &before.into());
    SettledPlan { plan, changed }
}

/// `settle_accounts` for a scenario in a file, which must have a policy for
/// every entity in `household`. One it changes nothing in is left exactly as
/// it was.
pub(crate) fn settle_stored(
    scenario: &mut Scenario,
    household: &Household,
    before: &AccountsBefore,
) -> Result<Settled, String> {
    let mut plan = compose(household, scenario).map_err(|e| e.to_string())?;
    let settled = settle_accounts(&mut plan, before);
    if !settled.changed.is_empty() {
        *scenario = decompose(&plan, household).1;
    }
    Ok(settled)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use engine::model::{
        AccountKind, ContributionRule, DrawdownPolicy, EmployerMatch, GrowthRule, MatchDestination,
        PlanType, StackSource, StreamBoundary, YearMonth,
    };

    use super::*;
    use crate::storage::{household_of, list_plans, load_plan, plans_dir, save_plan};

    struct Demo(PathBuf);

    impl Demo {
        /// The committed demo household, invented, in a folder of its own.
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "retirement-account-changes-{tag}-{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(plans_dir(&dir)).unwrap();
            fs::copy(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/demo/demo-household.yaml"),
                plans_dir(&dir).join("demo-household.yaml"),
            )
            .unwrap();
            Demo(dir)
        }

        fn base_plan(&self) -> Plan {
            self.plan("base-plan")
        }

        fn plan(&self, id: &str) -> Plan {
            load_plan(&self.0, id).unwrap()
        }

        /// Every scenario that `validate` refuses, with what it says.
        fn refused(&self) -> Vec<(String, Vec<String>)> {
            list_plans(&self.0)
                .unwrap()
                .into_iter()
                .map(|s| {
                    let errors = self.plan(&s.id).validate();
                    (s.id, errors.into_iter().map(|e| e.message).collect())
                })
                .filter(|(_, errors): &(String, Vec<String>)| !errors.is_empty())
                .collect()
        }
    }

    impl Drop for Demo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn account<'a>(plan: &'a mut Plan, id: &str) -> &'a mut engine::model::Account {
        plan.accounts.iter_mut().find(|a| a.id == id).unwrap()
    }

    fn retype(plan: &mut Plan, id: &str, kind: AccountKind, plan_type: PlanType) {
        let account = account(plan, id);
        account.kind = kind;
        account.plan_type = plan_type;
    }

    // ---- #202: an account is removed ----

    #[test]
    fn removing_an_account_in_a_withdrawal_list_leaves_every_scenario_valid() {
        let demo = Demo::new("stack");
        let mut plan = demo.base_plan();
        plan.accounts.retain(|a| a.id != "emergency-savings");
        save_plan(&demo.0, &plan).unwrap();

        assert_eq!(demo.refused(), vec![]);
        let bridge = demo.plan("retire-at-55-on-a-bridge");
        let DrawdownPolicy::Phased(phases) = &bridge.assumptions.drawdown else {
            panic!("the bridge keeps its phases");
        };
        let sources: Vec<_> = phases[0].stack.iter().map(|e| e.source.clone()).collect();
        assert_eq!(
            sources,
            ["joint-brokerage", "alex-401k"].map(|id| StackSource::Account(id.to_string()))
        );
    }

    #[test]
    fn removing_the_reinvestment_account_leaves_every_scenario_valid() {
        let demo = Demo::new("reinvest");
        let mut plan = demo.base_plan();
        plan.accounts.retain(|a| a.id != "joint-brokerage");
        save_plan(&demo.0, &plan).unwrap();

        assert_eq!(demo.refused(), vec![]);
        assert_eq!(demo.base_plan().assumptions.reinvest_into, None);
    }

    // ---- #227: the table, row by row ----

    #[test]
    fn a_401k_changed_to_an_ira_leaves_every_scenario_valid() {
        let demo = Demo::new("retype");
        let mut plan = demo.base_plan();
        retype(
            &mut plan,
            "alex-401k",
            AccountKind::TraditionalPreTax,
            PlanType::Ira,
        );
        save_plan(&demo.0, &plan).unwrap();

        assert_eq!(demo.refused(), vec![]);
    }

    #[test]
    fn a_403b_moved_to_the_other_person_leaves_every_scenario_valid() {
        let demo = Demo::new("re-own");
        let mut plan = demo.base_plan();
        account(&mut plan, "jordan-403b").owner = "alex".to_string();
        save_plan(&demo.0, &plan).unwrap();

        assert_eq!(demo.refused(), vec![]);
        for s in list_plans(&demo.0).unwrap() {
            assert_eq!(
                account(&mut demo.plan(&s.id), "jordan-403b").contributions[0].end,
                StreamBoundary::AtRetirement("alex".to_string()),
                "{}",
                s.id
            );
        }
    }

    /// The house sale is money the user typed in, so it stays, and its
    /// scenario says so until they move it.
    #[test]
    fn a_brokerage_changed_to_a_roth_ira_leaves_only_the_house_sale_to_the_user() {
        let demo = Demo::new("roth");
        let house_sale = "sell-the-house-at-retirement";
        let before = account(&mut demo.plan(house_sale), "joint-brokerage")
            .one_time_contributions
            .clone();
        let mut plan = demo.base_plan();
        retype(
            &mut plan,
            "joint-brokerage",
            AccountKind::Roth,
            PlanType::Ira,
        );
        save_plan(&demo.0, &plan).unwrap();

        let refused = demo.refused();
        assert_eq!(refused.len(), 1, "{refused:?}");
        assert_eq!(refused[0].0, house_sale);
        assert_eq!(refused[0].1.len(), 1, "{refused:?}");
        assert!(refused[0].1[0].contains("can't go into \"Joint brokerage\""));
        let mut left = demo.plan(house_sale);
        assert_eq!(
            account(&mut left, "joint-brokerage").one_time_contributions,
            before
        );
        // Removing it on screen is enough.
        account(&mut left, "joint-brokerage")
            .one_time_contributions
            .clear();
        assert_eq!(left.validate(), vec![]);
    }

    #[test]
    fn a_new_401k_ends_at_the_retirement_of_each_scenario_it_outruns() {
        let demo = Demo::new("new-account");
        let january_2038 = StreamBoundary::Date(YearMonth::new(2038, 1));
        let mut plan = demo.base_plan();
        let mut new = account(&mut plan, "alex-401k").clone();
        new.id = "alex-new-401k".to_string();
        new.name = "Alex new 401(k)".to_string();
        new.contributions[0].end = january_2038.clone();
        plan.accounts.push(new);
        save_plan(&demo.0, &plan).unwrap();

        assert_eq!(demo.refused(), vec![]);
        let end = |id: &str| {
            account(&mut demo.plan(id), "alex-new-401k").contributions[0]
                .end
                .clone()
        };
        assert_eq!(end("base-plan"), january_2038);
        assert_eq!(end("leaner-retirement"), january_2038);
        for early in ["retire-at-55-on-a-bridge", "retire-at-55-magi-under-80k"] {
            assert_eq!(end(early), StreamBoundary::AtRetirement("alex".to_string()));
        }
    }

    // ---- "Paid into", and the other settings a change of type touches ----

    #[test]
    fn an_employer_match_paid_into_an_account_that_cannot_take_it_goes_back_to_automatic() {
        let demo = Demo::new("paid-into");
        // Alex's employer money goes to a contract of its own, everywhere.
        for s in list_plans(&demo.0).unwrap() {
            let mut plan = demo.plan(&s.id);
            if !plan.accounts.iter().any(|a| a.id == "alex-employer") {
                let mut contract = account(&mut plan, "alex-401k").clone();
                contract.id = "alex-employer".to_string();
                contract.employer_match = None;
                plan.accounts.push(contract);
            }
            account(&mut plan, "alex-401k").employer_match = Some(EmployerMatch {
                nonelective_percent: 0.05,
                tiers: vec![],
                destination: MatchDestination::PreTax,
                deposit_into: Some("alex-employer".to_string()),
            });
            save_plan(&demo.0, &plan).unwrap();
        }
        assert_eq!(demo.refused(), vec![]);

        let mut plan = demo.base_plan();
        account(&mut plan, "alex-employer").owner = "jordan".to_string();
        save_plan(&demo.0, &plan).unwrap();

        assert_eq!(demo.refused(), vec![]);
        for s in list_plans(&demo.0).unwrap() {
            let mut plan = demo.plan(&s.id);
            let employer = account(&mut plan, "alex-401k").employer_match.as_ref();
            assert_eq!(employer.unwrap().deposit_into, None, "{}", s.id);
        }
    }

    #[test]
    fn a_federal_maximum_goes_when_the_account_has_none() {
        let demo = Demo::new("maximum");
        for s in list_plans(&demo.0).unwrap() {
            let mut plan = demo.plan(&s.id);
            account(&mut plan, "jordan-roth-ira").contributions[0].rule =
                ContributionRule::FederalMaximum;
            save_plan(&demo.0, &plan).unwrap();
        }
        let mut plan = demo.base_plan();
        retype(
            &mut plan,
            "jordan-roth-ira",
            AccountKind::Taxable,
            PlanType::None,
        );
        save_plan(&demo.0, &plan).unwrap();

        assert_eq!(demo.refused(), vec![]);
        let mut sibling = demo.plan("leaner-retirement");
        assert_eq!(
            account(&mut sibling, "jordan-roth-ira").contributions[0].rule,
            ContributionRule::FlatAmount {
                amount: 0.0,
                growth: GrowthRule::None
            }
        );
    }

    // ---- What is left alone, and what is said ----

    /// A sibling that can't project already is the user's to put right. An
    /// edit that has nothing to do with it must not rewrite it.
    #[test]
    fn an_edit_that_changes_no_account_leaves_a_refused_sibling_as_it_was() {
        let demo = Demo::new("untouched");
        let mut broken = demo.plan("retire-at-55-on-a-bridge");
        broken.assumptions.reinvest_into = Some("gone".to_string());
        account(&mut broken, "alex-401k").contributions[0].end = StreamBoundary::PlanEnd;
        account(&mut broken, "alex-401k")
            .employer_match
            .as_mut()
            .unwrap()
            .deposit_into = Some("gone".to_string());
        save_plan(&demo.0, &broken).unwrap();
        let refused = demo.refused();
        assert_eq!(refused[0].1.len(), 3, "{refused:?}");
        let siblings = || -> Vec<String> {
            let (_, file) = household_of(&demo.0, "base-plan").unwrap();
            file.scenarios
                .iter()
                .filter(|s| s.id != "base-plan")
                .map(|s| serde_json::to_string(s).unwrap())
                .collect()
        };
        let before = siblings();

        let mut plan = demo.base_plan();
        account(&mut plan, "alex-401k").balance += 1_000.0;
        account(&mut plan, "alex-401k").name = "Renamed".to_string();
        account(&mut plan, "alex-401k").employer_match = None;
        plan.assumptions.inflation = 0.03;
        let effects = save_plan(&demo.0, &plan).unwrap();
        assert_eq!(effects, AccountEffects::default());
        assert_eq!(siblings(), before);

        // Nor does a change to an account none of its trouble is about.
        let refused = demo.refused();
        let mut plan = demo.base_plan();
        account(&mut plan, "jordan-roth-ira").owner = "alex".to_string();
        save_plan(&demo.0, &plan).unwrap();
        assert_eq!(demo.refused(), refused);
    }

    #[test]
    fn a_save_names_each_scenario_it_changed_and_what_is_left() {
        let demo = Demo::new("said");
        let mut plan = demo.base_plan();
        retype(
            &mut plan,
            "joint-brokerage",
            AccountKind::Roth,
            PlanType::Ira,
        );
        // As the app sends it: the open plan is already settled.
        let settled = settle_open(plan, &demo.base_plan());
        assert_eq!(
            settled.changed,
            ["Leftover cash is invested in the default account again"]
        );
        let effects = save_plan(&demo.0, &settled.plan).unwrap();

        assert_eq!(effects.changed.len(), 1, "{effects:?}");
        assert_eq!(effects.changed[0].what, settled.changed[0]);
        assert_eq!(
            effects.changed[0].scenarios,
            [
                "Retire two years early",
                "Claim Social Security at 62",
                "Leaner retirement spending",
                "Sell the house at retirement",
                "Retire at 55 on a bridge",
                "Retire at 55, MAGI under $80k",
            ]
        );
        assert_eq!(
            effects.left,
            [ScenarioChange {
                what: "\"House sale\" can't go into \"Joint brokerage\" any more, and has to be \
                       removed there under Inputs → Accounts"
                    .to_string(),
                scenarios: vec!["Sell the house at retirement".to_string()],
            }]
        );
    }
}
