# Manual test plan: the whole app

- **What is tested:** every screen and feature of Retirement Planner, on a real build of the desktop app. Written against `develop` at `ea31efb`, and brought up to date for v1.7.1.
- **How:** someone clicks and types in the app, then checks the screen and the files on disk. Most tests can be done by Claude driving the app. The rest need a person.
- **Data:** invented households only.
- **Status:** the full set was first run on 2026-12-23, on `ea31efb`: 86 passed, 12 met known issues, 8 failed (each filed as an issue) and 7 need a person. 3.10, 3.11, 5.9, 13.8, 18.15 and 18.16 were added later. The steps and expected results come from the code, the docs and hand calculation.

| Set | New tests here | Existing tests (T1 to T26) | Total |
|---|---|---|---|
| **Short set**, before every release | 26 | 6 | **32** |
| **Full set**, for larger changes | 123 | 26 | **149** |

Of the 123 new tests, 116 can be automated and 7 need a person. Three of those 7 are in the short set.

**The short set:** 1.2, 1.4, 2.2, 6.1, 6.3, 7.4, 8.2, 9.3, 10.1, 11.1, 12.1, 13.2, 13.4, 13.8, 14.2, 14.3, 16.1, 17.1, 17.3, 17.5, 18.1, 18.4, 18.9, 18.10, 18.13 and 18.16, plus T1, T6, T13, T15, T22 and T26. It covers the paths where a mistake would lose data or show a wrong figure.

**When to run the full set:** when a release changes the engine, how files are saved, or several screens. For a smaller change, run the short set and the section it touches.

The automated tests already check the engine's arithmetic, the file handling and each screen's logic. They run without the real window, files, dialogs, printing or keyboard. This plan spends its effort there, and on whether the figures are right.

## Contents

1. [First launch and new households](#1-first-launch-and-new-households)
2. [Inputs: people, income and expenses](#2-inputs-people-income-and-expenses)
3. [Inputs: accounts and contributions](#3-inputs-accounts-and-contributions)
4. [Inputs: withdrawals](#4-inputs-withdrawals)
5. [Inputs: assumptions](#5-inputs-assumptions)
6. [Plan screen](#6-plan-screen)
7. [Cash flow, Growth and History](#7-cash-flow-growth-and-history)
8. [What-if](#8-what-if)
9. [Scenarios and comparison](#9-scenarios-and-comparison)
10. [Monte Carlo settings](#10-monte-carlo-settings)
11. [Nominal and today's dollars](#11-nominal-and-todays-dollars)
12. [Update balances](#12-update-balances)
13. [Settings: storage, backup and tax figures](#13-settings-storage-backup-and-tax-figures)
14. [Report, PDF and CSV](#14-report-pdf-and-csv)
15. [Keyboard and command palette](#15-keyboard-and-command-palette)
16. [Appearance and window size](#16-appearance-and-window-size)
17. [Older files, upgrade and the release build](#17-older-files-upgrade-and-the-release-build)
18. [Are the figures right?](#18-are-the-figures-right)

Then: [the 26 existing tests](#where-the-26-existing-tests-belong), [known problems](#known-problems), [what isn't covered](#not-covered), [recording results](#recording-results) and [setup commands](#setup-commands).

## How to read the tables

- **Set:** **R** is in the short set, run before every release. **F** is only in the full set. The full set includes the R tests.
- **By:** **Auto** can be done by driving the app and checking files. **Person** needs someone, and the reason is given.
- **Known #n:** an open issue this test runs into. The note says what happens today and what should happen after the fix. Today's behavior is recorded as "Known", not as a failure.
- **T1 to T26:** the existing 26-test plan for the latest fixes.

### Which figures to trust

- Figures in [section 18](#18-are-the-figures-right) were worked out by hand. A difference means the app may be wrong.
- Other demo figures come from the results committed in `fixtures/demo/`. A difference means the app and the tested engine disagree, or the file is out of date.
- The README screenshots can be behind the app, so don't compare against them.

## Safety

1. **A separate test copy.** Build the app under its own name, "Retirement Planner Test", with its own app id. Never test with the installed app.
2. **Its own data folder.** Always start it on `/tmp/retirement-test`. Its settings, plans and tax figures live there.
3. **Check for demo data at every start.** Only invented names may appear in the scenario list. If anything else does, quit at once.
4. **Leave the real plans alone.** Never choose the real plans folder in the test copy.
5. **No fixes during a run.** Record a failure, repeat it once, and carry on.

## Starting points

Each section names one of these. The commands are [at the end](#setup-commands). Quit the test copy before resetting.

| Name | What it is |
|---|---|
| **Fresh demo** | The data folder is emptied, then given a new copy of the demo household and the 2026 tax figures. The app opens on "Base plan" |
| **Empty** | The data folder is emptied. The app opens on the welcome screen |
| **Hand-check** | A one-person plan with no inflation, growth, dividends or state tax, so results can be worked out on paper. Set up in section 18 |

**Which tax year:** the expected figures use 2026 tax figures, but the app ships with 2027. So Fresh demo and Hand-check put `fixtures/tax-figures-2026.yaml` in the data folder first. Tests 13.8 and 18.16 check the 2027 figures.

"Pin 2042" means click 2042 on the Plan screen's chart, so the panel beside it shows that year. Unless a test says otherwise, leave the top bar on "Nominal" and check the CSV for exact figures.

---

## 1. First launch and new households

**Start from:** Empty for each test, except 1.5. **Leaves behind:** nothing needed later. Reset afterwards.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 1.1 | Leave the name blank. Then type "Casey" and set Retires earlier than Born. Then correct it | First "Person 1 needs a name.", then "Casey's retirement date must be after their birth date." "Create plan" stays off until both are fixed | F | Auto |
| 1.2 | Name the plan "Test plan". Enter Casey, born January 1985, retires January 2050. Choose "Create plan" | The Plan screen opens on "Test plan" with no "Example" badge. It asks you to add an account under Inputs. The `plans` folder holds one plan file, starting this month. After quitting and reopening, the plan is still there | R | Auto |
| 1.3 | Choose "Add a partner", remove them, then add them again and create the plan | "Add a partner" disappears once there are two people. Inputs → People lists both | F | Auto |
| 1.4 | Choose "Load the example household". Rename the scenario, then quit and reopen | Alex and Jordan appear with three accounts: Taxable Brokerage $150,000, Alex 401(k) $400,000 and Jordan Roth IRA $80,000. The "Example" badge is still there after the rename and reopening. This is not the seven-scenario demo household | R | Auto |
| 1.5 | After 1.4, open Scenarios and delete the only scenario | The welcome screen returns. The household file is in `plans/.trash`, not erased | F | Auto |

## 2. Inputs: people, income and expenses

**Start from:** Fresh demo, on "Base plan", for each test. **Leaves behind:** edits to the demo. Reset before section 3.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 2.1 | On People, rename Alex to "Alexandra" | Date menus say "Alexandra retires", and the Plan screen says "At Alexandra's retirement". Names you typed yourself, such as "Alex salary", don't change | F | Auto |
| 2.2 | Change Jordan's birth month. Then change Jordan's retirement year. Open "Leaner retirement spending" | The birth month changed there too, because it is a fact about the household. The retirement year didn't, because it is a choice in one scenario | R | Auto |
| 2.3 | Add a stream to Alex: "Consulting", Income, $12,000, "Nothing (flat)", from January 2030 to July 2031 | The CSV shows $12,000 in 2030, $6,000 in 2031 and $0 in 2032. The end month isn't paid | F | Auto |
| 2.4 | On Spending, choose "Add expense": "Car", $30,000, "Nothing (flat)", January 2030 to January 2031. Then remove it | Expenses rise by exactly $30,000 in 2030 and in no other year. Removing it brings back the earlier figures | F | Auto |
| 2.5 | Set Alex's Social Security claiming age to 62, then 67, then 70 | The hint shows $29,400, then $42,000, then $52,080 a year | F | Auto |
| 2.6 | Tick "Set full retirement age myself" and enter 66 years, 6 months. Then tick "Use a custom COLA for this benefit" and enter 0% | The yearly figure changes. With a 0% COLA, the benefit is the same dollar amount every full year. The years box refuses 66.5 | F | Auto |
| 2.7 | Look at Jordan's pension in the CSV. Then tick "Has a cost-of-living adjustment (COLA)" at 3% | Without a COLA it is $6,000 in 2044 (four months) and $18,000 every full year. With it, 2046 is exactly 3% above 2045 | F | Auto |
| 2.8 | Set Jordan's life expectancy to 80 | Jordan's pension stops in September 2061. From 2062 the survivor's half is paid: $9,000 a year | F | Auto |
| 2.9 | Choose "Add person". Then look for a way to remove them | "New person" appears, and can be chosen as an owner. There is no remove button. Settings → Snapshot history restores the household without them. Record this as "works as built": it isn't an open issue | F | Auto |
| 2.10 | Remove "Household spending (retired)", then open Spending | A card says about how much this plan says you live on, with a button to start retirement spending at that amount. The button adds the expense and the card goes away | F | Auto |
| 2.11 | Set both life expectancies below today's ages | A message names the last person and the life expectancy that leaves no years to project. No screen shows figures, and nothing is saved until it is corrected | F | Auto |

## 3. Inputs: accounts and contributions

**Start from:** Fresh demo, on "Base plan", for each test. **Leaves behind:** edits to the demo. Reset before section 4.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 3.1 | Add one account and change its Type through all 12 choices | The fields match the [table below](#fields-by-account-type) each time. Nothing from the previous type is left on screen. After Savings, the next type gets back the allocation the account had before | F | Auto |
| 3.2 | Set Joint brokerage's Allocation to each strategy, then to "Fixed rate…" at 4% | Each strategy shows its return, such as "Aggressive (6.3%)". The table shows "Fixed 4.0%", and a "Fixed rate" box appears only for that choice | F | Auto |
| 3.3 | Export the CSV and look at Alex's 401(k) contributions | $14,500.00 in 2026 (10% of $145,000) and $16,428.50 in 2027 (11% of $149,350). The rate stops rising at 15% in 2031 | F | Auto |
| 3.4 | Set Alex's 401(k) contribution to 30% of salary, with no yearly increase | A warning says "Alex 401(k): contributing $24,500/yr, not $43,500/yr from 2026" | F | Auto |
| 3.5 | On Alex's 401(k), change the employer match tiers, add and remove one, and set "Employer adds, whatever you contribute" to 5% | "employer adds" for 2026 rises by exactly $7,250 for the 5%. "Paid into" offers only Alex's employer plans of the right kind | F | Auto |
| 3.6 | On Joint brokerage, add a one-time contribution: "Inheritance", $100,000, landing June 2030, in "Dollars of the month it lands". Then switch to "Today's dollars". Then move it to 2020 | $100,000 in 2030, then $112,551 (3% a year for four years). For 2020, a note says it isn't counted. Pinning 2030 shows "Inheritance" by name | F | Auto |
| 3.7 | Add a second contribution to Jordan's Roth IRA with a name and its own dates | The account table says "2 schedules". Each one shows its name, amount and dates | F | Auto |
| 3.8 | Remove "Emergency savings", then open "Retire at 55 on a bridge" | Both scenarios still project. A note on every screen says "Emergency savings" is out of the withdrawal order, and names the scenarios that listed it, until it is dismissed | F | Auto |
| 3.9 | In a number field: type a new value slowly, then empty it and press Tab, then just click in and out. Repeat with 3.125% in a rate, and with a flat contribution of $10,000 a year switched to "/ mo". Erase $150,000 with Backspace and leave the field. Leave a birth year at "204". Paste "$1,000" | The projection updates as you type. An empty or unfinished field goes back to its old value, so the $150,000 and the birth year return. Clicking in and out changes nothing: still 3.125%, and exactly $10,000 a year in the CSV. The paste gives 1000 | F | Auto |
| 3.10 | Change Alex's 401(k) to "Traditional IRA". Read the note, then open every other scenario | Every scenario still projects. The note says the account no longer has employer contributions, and names every scenario it changed. Changing the type back does not bring the employer contributions back | F | Auto |
| 3.11 | Change the owner of Jordan's 403(b) to Alex. Then open "Sell the house at retirement" | The contribution ends when Alex retires, not Jordan. The note says so, and names the scenarios | F | Auto |

### Fields by account type

Every type has Name, Type, Owner, Allocation, a balance and "Add contribution".

| Type | Also shows |
|---|---|
| Taxable brokerage | "Cost basis ($)", "Add one-time contribution". No "Federal maximum" |
| Savings | "Add one-time contribution", and a fixed rate of 2% to start. No "Federal maximum" |
| Roth IRA, Roth 457(b) | "Contributions to date ($)" |
| 401(k) / 403(b) / 401(a) | "Withdraw under the Rule of 55", "Employer contributions" |
| Roth 401(k) / Roth 403(b) | All of the row above, and "Contributions to date ($)" |
| Traditional IRA, 457(b), SEP-IRA, SIMPLE IRA, both HSAs | Nothing extra |

## 4. Inputs: withdrawals

**Start from:** Fresh demo for each test. **Leaves behind:** edits to the demo. Reset before section 5.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 4.1 | In Base plan, change "Withdraw" to "In my order", then back to "By balance" | A phase appears that can be edited, and the figures change. Going back gives exactly $10,344,895 at the end of 2072 again | F | Auto |
| 4.2 | In "In my order", move accounts with ↑ and ↓. Put Emergency savings first with "Keep at least" $10,000. Pin 2045 | Money comes from the accounts in the order listed. Savings isn't drawn below $10,000, in today's dollars, while other money is left | F | Auto |
| 4.3 | Look at "Bridge to 59½" in Base plan, then in "Retire two years early" with Alex retiring in April 2034 | In Base plan it is off, and hovering says "Nobody in this plan retires before 59½." In the other it works, and adds a phase that ends at 59½ | F | Auto |
| 4.4 | Open "Retire at 55, MAGI under $80k". On "Today's $", pin each year from 2035 to 2039 | MAGI is $80,000 from 2035 to 2038, and $96,826 in 2039. A warning names 2039, because the money that keeps MAGI down ran out. There can be another for an earlier year with a salary | F | Auto |
| 4.5 | Add "All Roth accounts" to a phase, remove it, then remove the whole phase | The list and the figures follow each change. The plan never stops projecting | F | Auto |

## 5. Inputs: assumptions

**Start from:** Fresh demo, on "Base plan", for each test. **Leaves behind:** edits to the demo. Reset before section 6.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 5.1 | Change Inflation from 3% to 4% | The Aggressive hint goes from 3.3% to 2.3% after inflation. Alex's 2027 salary goes from $149,350 to $150,800 | F | Auto |
| 5.2 | Change State from Colorado to Texas, then back to Colorado. Then try California and Illinois. With each of the three, change Filing status to "Single" and back | 2026 taxes go from $39,576 to $31,488, then back. The deduction is $32,200 for Colorado, $11,800 for California and $5,850 for Illinois, and half that when Single. The note under State gives tax year 2027 for Colorado and 2026 for the other two, and says Texas hasn't been checked | F | Auto |
| 5.3 | With Colorado, add a bracket and edit it. Then choose "Other / custom" | Figures update as you type. A bracket out of order is refused with a reason. "Other / custom" keeps the brackets and deduction as a starting point | F | Auto |
| 5.4 | Set "Invest leftover cash from" to "Plan start (always)" | Joint brokerage ends 2026 at $154,871 instead of $134,001, because the $19,624 left over is invested. With no brokerage, the menu's default names the account the money really goes to | F | Auto |
| 5.5 | Tick "Assume a Social Security cut" | It starts at 81% from January 2034. Alex's 2050 benefit goes from $105,868 to $85,753 | F | Auto |
| 5.6 | Change "Surviving household's spending" from 75% to 100% | Spending in 2068 rises by one third. Years before Alex's death in 2067 don't change | F | Auto |
| 5.7 | Edit one strategy's return and volatility, then choose "Reset to defaults" | The button is off until something differs, and off again afterwards. Only this scenario changes | F | Auto |
| 5.8 | Change "Taxable dividend yield" from 0% to 1.3% | 2026 taxes go from $39,576 to $39,894. Net worth at the end of 2026 stays at $886,906 | F | Auto |
| 5.9 | With Colorado, change the standard deduction to $30,000. Then change Filing status to "Single" and back | The deduction stays at $30,000 throughout. The note under State says the figures are different and how to replace them | F | Auto |

## 6. Plan screen

**Start from:** Fresh demo, on "Base plan". **Leaves behind:** nothing, except 6.8.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 6.1 | Compare the screen with the [demo figures](#base-plan-demo-figures) | Every figure matches | R | Auto |
| 6.2 | Click a year, hover over others, then use ←, →, Home and End on the chart | The panel says "Pinned year" or "Hovered year" and changes with it. Moving the pointer away brings back the pinned year. The keys move it by one year, or to the first or last | F | Auto |
| 6.3 | Turn "Monte Carlo" on, then off | Two shaded ranges and a median line appear with legend entries. The panel adds the range of outcomes for the pinned year. Turning it off removes them | R | Auto |
| 6.4 | Read the band at the top and open "1 warning" | "Balances as of Jan 2026" with the months since. From six months it links to Update balances. The warning is "Early-withdrawal penalty paid from 2031". The band says "Lasts to 2072 at average returns" in a neutral color, with nothing that calls the plan good or safe | F | Auto |
| 6.5 | Read "Why paths fail" | It explains timing, returns and spending in full sentences. Its number of failed paths matches the success tile. The chart shades 2043 to 2047, the same five years the text counts | F | Person: whether the explanation makes sense is a judgment |
| 6.6 | Open "View data as table" and compare three years with the chart and the milestones | They agree. The last row reads "2072 · part year", and a line under the table says income and spending in 2072 cover 8 months. No other row is marked | F | Auto |
| 6.7 | Open "Retire at 55 on a bridge" | The band says "Runs out of money in 2056 at average returns." in red. The tile says 2056. Later years show a "Shortfall", and no balance is below $0 | F | Auto |
| 6.8 | With Monte Carlo on, pin 2072. Then set both life expectancies to 80 | The chart ends earlier and a year inside the plan is shown. "$NaN" never appears, and the panel is never empty. Reset afterwards | F | Auto |
| 6.9 | Set Alex's retirement to January 2042, and compare the milestone and the third tile with the table. Then set it to January 2015. Read the screen and the report. Reset afterwards | For 2042 the milestone says "end of 2041" and shows 2041's net worth, and the tile says it divided the balance at the end of 2041. For 2015 the milestone says "Retired", the tile is "Expenses covered", and no screen calls a year of the plan Alex's first year of retirement | F | Auto |
| 6.10 | In Update balances, choose December 2026 and record. Open Plan, pin 2026, open "View data as table", then open Cash flow, Growth and the report, and export the CSV. Reset afterwards | The card says "Income 2027". Pinned, 2026 says "2026 covers 1 month (Dec)." Its table row reads "2026 · Dec only". Cash flow, Growth, the report and the CSV each say the same sentence | F | Auto |

### Base plan demo figures

Nominal dollars, from `fixtures/demo/`, for tax year 2026 figures.

| Where | Expected |
|---|---|
| Probability of success | About 83%, between 81% and 85%. No exact figure is committed for 5,000 paths |
| Funds deplete | Never. Balances hold through 2072 |
| Expenses covered at retirement | 16.1 years, for 2043 |
| Net worth, end of 2026 | $886,906 |
| Pinned 2042: net worth | $4,426,375 |
| Pinned 2042: income, withdrawals | $226,665, $130,469 |
| Pinned 2042: expenses, taxes | $265,980, $46,211 |
| Pinned 2042: contributions, employer adds | $44,943, $5,697 |
| Pinned 2042: market growth | $256,909 |
| Net worth, end of 2072 | $10,344,895 |

## 7. Cash flow, Growth and History

**Start from:** Fresh demo, on "Base plan". **Leaves behind:** nothing.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 7.1 | Open Cash flow and read the three tiles | Withdrawals overtake income in 2043. The largest withdrawal is $316.5K, in 2072, and that tile says only "In 2072, nominal dollars." Lifetime taxes are $2.1M, plus $505.02 of penalties. Then double both household spending amounts: the screen says when the money runs out, and never that income stays ahead. Reset afterwards | F | Auto |
| 7.2 | In "Where the money went", look at 2042, 2054 and one year of "Retire at 55 on a bridge" after 2056. Hover over a long label | Money in equals money out each time. 2054 mentions required withdrawals. The late bridge year shows "Unfunded shortfall". Long labels are shortened, and hovering shows the whole name | F | Auto |
| 7.3 | Open Growth, on "Nominal" and then "Today's $" | Nominal: growth overtakes contributions in 2042, $14.2M of growth, $6.29 per dollar in. Today's dollars, where growth means growth above inflation: $3.1M, $1.63 and 2057. A line under the chart says why its withdrawals can be lower than on Cash flow | F | Auto |
| 7.4 | Open History | 100% lasted: 0 of 109 start years ran out, and 46 are still in progress. The worst start year is 1902, ending with $3.6M. The tiles say these are today's dollars, on Nominal too. The Monte Carlo figure rounds as it does on the Plan screen | R | Auto |
| 7.5 | Choose 1962, then use the ← and → buttons and the named years. Choose "Export CSV" | "Starting in 1962" shows that year's stocks at −2.6%, bonds at 6.2% and inflation at 1.3%. The CSV holds the same rows. Scrolled down, the page stays where it is at each change, and the old year is dimmed until the new one is ready | F | Auto |
| 7.6 | Choose start year 2000 | It is marked as still in progress, and counts as neither lasted nor ran out | F | Auto |

## 8. What-if

**Start from:** Fresh demo, on "Base plan". **Leaves behind:** 8.2 adds a scenario. Reset afterwards.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 8.1 | Move "Alex retires" two years earlier and "Spending" to 92% | "Nothing changed yet" becomes "This hypothetical", with figures beside the plan's own. The plan file on disk doesn't change. The plan's own success rate stays on screen throughout, at any path count | F | Auto |
| 8.2 | From there, choose "Save as scenario" and keep the suggested name | The name is "Base plan — Alex retires −2y, spending −8%". The new scenario shows the same figures as the What-if. Base plan hasn't changed. Repeat on "Today's $": the same | R | Auto |
| 8.3 | Move every slider to both ends, then "Reset" | Each one stops at its limit and shows a readable value. No figure is blank or "NaN". Reset returns to "Nothing changed yet". Inflation moves Social Security with it: at +100 bp, success is about 62.7% | F | Auto |
| 8.4 | Set one strategy's volatility to 60%. In What-if, move Volatility to ×2. Reset, then end Alex's 401(k) contribution in January 2042 and try to retire Alex two years earlier in What-if | At ×2 it says "This combination isn't a plan the engine will run:" with a reason. Save is off, and the line under it says why. After the contribution change, "Alex retires" won't go below "as saved", and under it: "A contribution to Alex 401(k) ends in Jan 2042, so Alex can't retire before then here. Change it in Inputs." Nothing is under "Jordan retires" | F | Auto |
| 8.5 | Move a slider and press Run if it is offered. Rename the scenario and switch dollars. Then change Inflation on Inputs and come back | After the rename and the switch: no message, and both success rates stay. After coming back, the slider is where you left it, a message says the plan changed while this was open, and both sides use the new inflation | F | Auto |

## 9. Scenarios and comparison

**Start from:** Fresh demo for each test. **Leaves behind:** 9.1 and 9.5 add scenarios. Reset afterwards.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 9.1 | Duplicate Base plan, change Alex's retirement by one year in the copy, rename it and switch back | The copy is named "Base plan copy" to begin with. Its list says "1 change" and gives both values. Base plan is untouched | F | Auto |
| 9.2 | Open the change list for each demo scenario | Each names what makes it different, such as "House sale" of $350,000. Rename "Base plan" to "Zebra": the lists don't change, because they compare with the first scenario in the household's file. A return changed from 6.92% to 6.94% shows both figures. No line reads the same on both sides | F | Auto |
| 9.3 | On Base plan, compare "Leaner retirement spending", "Claim Social Security at 62" and "Retire two years early" | Net worth at the end is $10,344,895, $15,557,396, $9,233,673 and $5,494,411, rounded for display. Each difference from Base plan has the right sign. None runs out | R | Auto |
| 9.4 | Select five scenarios, then try a sixth. Turn the percentile range on and off. Then, in What-if on Base plan, move "Everyone lives" to +10, save it as a scenario and compare it with Base plan | A sixth can't be added. Lines and names have matching colors. The heading says which dollars are used. Each row says the year its own plan ends. The longer plan is about $18.8K behind Base plan "in 2071", the last year both cover in full, and a note under the table says so | F | Auto |
| 9.5 | Quit, add a second household's file and reopen (see [setup commands](#setup-commands)). Open Scenarios | Scenarios are grouped by household, and only the demo has the "Example" badge. The comparison offers only the open household's scenarios. With only one scenario in a household, there is no comparison | F | Auto |

## 10. Monte Carlo settings

**Start from:** Fresh demo, on "Base plan". **Leaves behind:** a changed path count. Reset afterwards.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 10.1 | In Settings, choose 100,000 paths and edit an assumption. Press Run, then Cancel part way, then Run again | It doesn't start by itself above 10,000. Progress moves. After Cancel, the old figure is dimmed and marked "From before the latest change." The full run shows "of 100,000 paths" and a smaller margin than 5,000 | R | Auto |
| 10.2 | At 5,000 paths, note the success rate and press "Re-roll" three times. Quit and reopen | It moves by a point or two at most. Reopening gives the first figure again | F | Auto |
| 10.3 | Set all five volatilities to 0% | Success is 100%. With the band on, every percentile equals the net worth line, because no year varies | F | Auto |
| 10.4 | Change Inflation five times quickly | The success rate shown at the end belongs to the last value. Reopening the app gives the same figure | F | Auto |
| 10.5 | Set all five volatilities to 60% | Every percentile is $0 or more. | F | Auto |

## 11. Nominal and today's dollars

**Start from:** Fresh demo, on "Base plan". **Leaves behind:** nothing.

Balances are divided by prices at the end of the year, and yearly amounts by prices at its start. Inflation is 3%.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 11.1 | Switch to "Today's $" and pin 2026, 2042 and 2072 | 2026: net worth $861,074 (886,906 ÷ 1.03) and income still $250,000. 2042: income $141,250 (226,665 ÷ 1.03¹⁶). 2072: net worth $2,578,556 (10,344,895 ÷ 1.03⁴⁷) | R | Auto |
| 11.2 | In each setting, visit every results screen, the comparison, the report and the CSV | Every dollar figure changes with the switch and says which kind it is. Percentages and years don't change, except on Growth, where "Today's $" means growth above inflation. History is always in today's dollars, and says so | F | Auto |
| 11.3 | Set Base plan to "Today's $", open another scenario, come back, then reopen the app | Each scenario remembers its own setting. Switching leaves the success rate on screen as it is, with no new run and no Run button, at 1,000 and at 25,000 paths | F | Auto |

## 12. Update balances

**Start from:** Fresh demo, on "Base plan", for each test. **Leaves behind:** a new start month. Reset afterwards.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 12.1 | Choose December 2026. Enter $130,000 for Joint brokerage. Under rates, use "Grow to" for Alex's salary, "Keep" for Jordan's, and "It is now" $155,000 for household spending. Record | Alex's salary is offered as $148,983 (145,000 × 1.03^(11/12)). The button says "Record balances as of Dec 2026". The projection starts that month, and only the brokerage has a new "As of" date. A copy of the old file is in `plans/.refreshes` | R | Auto |
| 12.2 | Repeat, ticking "Apply to the … other scenarios whose figure is the same" for one rate only | The offer names each of those scenarios. That rate changes in every scenario that had the same figure. The other rate changes only in this one | F | Auto |
| 12.3 | In "Sell the house at retirement", change the sale to June 2026. Then update to December 2026 | The screen says the sale will no longer be counted, because its date will have passed | F | Auto |
| 12.4 | After 12.1, look at Alex's 401(k) contribution rate | It is still 10% to start, rising by a point a year from the original date. Updating balances doesn't restart the increases | F | Auto |
| 12.5 | After 12.1, restore the newest entry in Snapshot history | The start month, balances and rates are back to January 2026, in every scenario | F | Auto |

## 13. Settings: storage, backup and tax figures

**Start from:** Fresh demo. **Leaves behind:** backup folders and changed tax figures. Delete the folders and reset afterwards. Changing the plans folder is covered by T1 to T4 and T8.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 13.1 | Open Settings and choose "Reveal in Finder" | Finder opens at the test data folder. Settings shows the same path | F | Auto: needs access to Finder |
| 13.2 | Edit something, then "Export all plans…" to a new folder. Cancel once first | Cancelling writes nothing. The backup is named "Retirement Planner Backup" with the time. It holds `plans`, with the plans and snapshots, and `tax-figures.yaml` beside it | R | Auto |
| 13.3 | From Empty, choose that backup folder directly in Settings. Then, from Empty again, choose an older backup made from it (see [setup commands](#setup-commands)) | The backup opens with the same scenarios and figures, and Settings says edits are now saved there. The older one is refused with steps to restore it, and nothing in it changes. Following the steps opens the same scenarios and figures | F | Auto |
| 13.4 | "Edit figures…": raise the joint standard deduction from $32,200 to $42,200 and save. Then type $32,200 back and save | 2026 taxes fall by $2,200, to $37,376 (10,000 × 22%), and then return to $39,576. Colorado's own deduction stays at $32,200, because the plan keeps its copy. The previous file is kept as `tax-figures.yaml.bak` | R | Auto |
| 13.5 | Put two brackets out of order and save. Then quit, add a stray line to `tax-figures.yaml` by hand and reopen | The save is refused with "Not saved:" and a reason. The damaged file is named in Settings, the built-in figures are used, and the file isn't changed. Dragging to select text and releasing outside the editor leaves it open, with the edits | F | Auto |
| 13.6 | Open Scenarios and press Run if it is offered. Without leaving the screen, make the change in 13.4 and save. Then do the same on What-if with Spending moved, and afterwards type $32,200 back | Every row is worked out again, the success rates included, and no rate from the old figures stays up | F | Auto |
| 13.7 | Reset the demo and relaunch. On "Base plan", change the Joint brokerage balance to $500,000, then open Scenarios and note every row. Without leaving the screen, restore the newest entry in Snapshot history | Every row changes to the restored balance, the other scenarios' success rates included. What-if does the same | F | Auto |
| 13.8 | From Empty, choose "Load the example household" and open Settings → Tax figures. Quit, copy `fixtures/tax-figures-2026.yaml` over the test folder's `tax-figures.yaml` and reopen. Then choose "Reset to built-in 2027" and save | At first it says 2027, with a joint standard deduction of $33,200, a 401(k) limit of $25,500 and a family HSA limit of $9,000. With the 2026 file it says 2026 and $32,200: the app doesn't replace a file that is already there. After the reset it says 2027 again, and the 2026 file is kept as `tax-figures.yaml.bak` | R | Auto |

## 14. Report, PDF and CSV

**Start from:** Fresh demo, on "Base plan". **Leaves behind:** exported files. Delete them.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 14.1 | Choose Report → "Open printable report" and compare it with the Plan screen | Same figures, warnings and assumptions. It says when it was generated, which dollars it uses and how many paths. The net worth chart has a legend naming every account | F | Auto |
| 14.2 | "Save as PDF…" for Base plan and for "Retire at 55 on a bridge". Open both, and print one on paper. Save Base plan again with the window 1280 wide, and 1260 | Letter pages. Page 1 starts with "Printable report", and the table ends at the plan's last year, at every width. An example household is marked as invented. All text reads clearly on screen and on paper, in black and white too, and the success bar and spending gauge appear. It looks the same whether the app is in light or dark. Every heading is on the same page as its chart or table, no chart, card or table row is split, and no table column is cut off. Nothing of the app shows behind the report. Table pages after the first have no column headings, because WebKit can't repeat them | R | Person: whether a printed page is readable is a judgment |
| 14.3 | "Export CSV…" on Nominal and Today's $. Open both in Numbers and in Excel | The first lines name the plan, say the household is invented, give the dollars and the date, and say 2072 covers 8 months of income and spending. There are 47 rows, 2026 to 2072. In each year, income plus withdrawals equals expenses, taxes, contributions and surplus, within a few cents of rounding. "·" and "é" read correctly in both programs | R | Auto: a person for Excel, if it isn't installed on the test Mac |
| 14.4 | Rename the scenario to `Plan, "A" / é 🏡` and one account to `Cash, joint`. Export the CSV and PDF | Both save with safe file names. In the CSV, the account is one column and the plan name is intact | F | Auto |
| 14.5 | Cancel each save dialog. Then save into a folder that can't be written to: the CSV, the PDF and History's CSV | Cancelling writes nothing and shows no error. A failed save gives a reason. The reason is beside the button that was pressed, in History and in Settings too. If a PDF can't be saved, the older PDF is still there | F | Auto |

## 15. Keyboard and command palette

**Start from:** Fresh demo. **Leaves behind:** nothing.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 15.1 | Press Cmd+K, type "hist", press Enter. Open it again, type "zzz", then press Esc | History opens. "zzz" gives a "Nothing matches" message. Esc closes it. Every screen, Report and Settings can be reached this way | F | Auto |
| 15.2 | Press Tab through each screen. On Inputs, use the arrow keys, Home and End on the tabs | You can always see where you are, and the order follows the page. The arrows move between People, Accounts, Spending, Withdrawals and Assumptions | F | Auto |
| 15.3 | Open and close every dialog with the keyboard, including "Delete" for a scenario | Esc always closes or cancels, and never deletes. Focus returns to where it was | F | Auto |
| 15.4 | From Empty, create a plan with one account, a salary and an expense without the mouse | It can be done. macOS may first need System Settings → Keyboard → "Keyboard navigation" turned on | F | Person: how workable it feels is a judgment |
| 15.5 | Turn VoiceOver on and read the Plan screen and one Inputs section | Tiles, fields, menus and buttons are read out with useful names. The chart says which year it is on | F | Person: VoiceOver has to be listened to |

## 16. Appearance and window size

**Start from:** Fresh demo. **Leaves behind:** nothing, except 16.3. Reset after that.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 16.1 | Visit every screen in light and dark appearance. Switch while the app is open | It follows the Mac at once. All text is readable, and every chart color can be told apart | R | Person: it changes the Mac's own setting, and color is a judgment |
| 16.2 | Resize to 1280 × 800, 1240 × 800, 1100 × 750 and full screen, then drag the window's corner as small as it goes. Visit every screen. Look at What-if with the sidebar open and collapsed. Collapse the sidebar, then quit while the window is small and reopen | The window stops at 1000 × 600. Nothing overlaps or is cut off out of reach. Under about 1253 wide (1101 with the sidebar collapsed) What-if's sliders are all above the results, at full height and with no scroll bar of their own. The app reopens at 1280 × 800, and the sidebar stays collapsed | F | Auto |
| 16.3 | Give the scenario, a person, an account and a stream 80-character names. Set one balance to $999,999,999 | Names shorten or wrap without pushing buttons off screen. Figures aren't cut off. Check the sidebar, legend, money diagram, comparison and report | F | Auto |
| 16.4 | Turn on System Settings → Accessibility → "Reduce motion" and use the app | Animations stop, and everything still works | F | Person: it changes the Mac's own setting |

## 17. Older files, upgrade and the release build

**Start from:** as each test says. **Leaves behind:** reset after each one.

| # | Do this | Expected | Set | By |
|---|---|---|---|---|
| 17.1 | From Empty, use `fixtures/demo/released/v0.6.yaml` as the only plan file, and open the app. Compare Base plan with [the table below](#older-files). Edit something and reopen. Repeat with `v1.4.yaml` | It opens with no message, with the scenarios that release had. The figures match. The edit is saved, and the figures still match once it's undone | R | Auto |
| 17.2 | Repeat 17.1 with v0.7, v0.8, v1.0, v1.1, v1.2 and v1.3 | Same, against each release's `.csv` file in that folder | F | Auto |
| 17.3 | [Upgrade from v1.6](#upgrade-from-v16) | As described there | R | Auto |
| 17.4 | In v1.6, change the joint standard deduction and note the figures. Open the same folder in the new version | The changed figure is still there. The upgrade didn't replace the file | F | Auto |
| 17.5 | Build the release `.dmg`. On another Mac or a separate macOS user account, install it and open it past the macOS warning | It has the app icon and the new version number. It opens on the welcome screen. The `.app` contains `Assets.car` | R | Person: installing it here could replace the real app |

### Older files

Base plan's net worth at the end of the year, from the committed `.csv` files.

| File | 2026 | 2042 | 2072 |
|---|---|---|---|
| v0.6 | $896,609 | $4,933,601 | $20,756,898 |
| v1.4 | $886,906 | $4,373,612 | $9,703,109 |

### Upgrade from v1.6

1. Build v1.6 from its tag, in a separate folder, under the test copy's name and app id. Don't use the installed app.
2. From Empty, use `fixtures/demo/released/v1.4.yaml` as the only plan file, and open it in v1.6. It is the demo that v1.6 shipped with.
3. Export the nominal CSV for Base plan, "Claim Social Security at 62" and "Retire at 55 on a bridge", then quit.
4. Open the same folder in the new version. Export the three again and compare them.

| What | Expected |
|---|---|
| Every figure in the three files | Identical in every year. Only the date, the invisible marker at the start of the file and the line saying the household is invented can differ. An upgrade must not change a saved plan |
| Base plan, end of 2072 | $9,703,109 in both |
| Settings → Tax figures | Still 2026 in the new version |

Any difference is a failure, unless the release notes name it. For later releases, change the starting version and this table.

---

## 18. Are the figures right?

Every expected result here was worked out by hand, with the working shown. None came from running the app or its engine.

**Tests 18.1 and 18.2** use Fresh demo. **The rest start from Hand-check:**

1. From Empty, create "Hand check" with Casey, born January 1985, retires January 2050.
2. Under Assumptions, set Inflation, Social Security COLA and Taxable dividend yield to 0%. Leave Filing status as "Single" and State as "Other / custom".
3. Add an account "Brokerage": Taxable brokerage, $0, cost basis $0, "Fixed rate…" 0%.
4. Quit. Copy `fixtures/tax-figures-2026.yaml` over the folder's `tax-figures.yaml`, except for 18.16. Keep a copy of the folder, so each test can start from it.

**Y is the first full calendar year in the plan.** For a plan created in December 2026, Y is 2027. A new plan starts in the current month, so its first year is a part year. Check year Y instead. Every added stream or expense uses "Nothing (flat)", and every added account uses "Fixed rate…" 0%, unless the test says otherwise. Amounts can differ by $1 from rounding.

| # | Set up | Expected | Set | By |
|---|---|---|---|---|
| 18.1 | Fresh demo. Pin 2026 | Taxes $39,576. Left over (shown as "Current spending") $19,624. MAGI $223,400. Net worth $886,906. [Working](#181-the-demos-first-year) | R | Auto |
| 18.2 | Fresh demo. Export the nominal CSV | 2029 contributions: Jordan's Roth IRA $8,000, Alex's Roth IRA $9,200. 2050 Social Security: Alex $105,868. 2054 required withdrawals: $95,005. [Working](#182-the-demos-later-years) | F | Auto |
| 18.3 | Add a salary of $166,100 to Casey, until retirement | Taxes $28,598 in year Y. [Working](#183-federal-tax-on-a-salary) | F | Auto |
| 18.4 | A retired couple with Social Security and a pension ([setup](#184-a-retired-couple)) | Income $80,000 and taxes $985 in year Y | R | Auto |
| 18.5 | From 18.4, set Casey's life expectancy to 70 | 2030: income $60,000, taxes $135. 2031: income $60,000, taxes $2,836. [Working](#185-the-first-death) | F | Auto |
| 18.6 | A Social Security benefit of $30,000 for Casey. Try born 1960, then born 1957, claiming at 62 and 70 | Born 1960: $21,000 and $37,200. Born 1957: $21,750 and $38,400. [Working](#186-social-security-claiming-ages) | F | Auto |
| 18.7 | A salary of $200,000, and one account at "Federal maximum". Try each type and age in the [table](#187-contribution-limits) | "Contributions" in year Y matches the table | F | Auto |
| 18.8 | A salary of $100,000. A 401(k) at 6% of salary. The employer matches 100% of the first 3%, then 50% of the next 2% | Contributions $6,000, employer adds $4,000, taxes $11,850. [Working](#188-employer-match) | F | Auto |
| 18.9 | Casey born in January, 73 years before Y, retired January 2020. A Traditional IRA of $265,000 | Required withdrawals: $10,000 in Y, $10,000 in Y+1, $9,959 in Y+2. No tax. [Working](#189-required-withdrawals) | R | Auto |
| 18.10 | Casey born in January, 50 years before Y, retired January 2020. A Traditional IRA of $500,000. An expense of $14,400 from January Y. Then make Casey 60 in Y | At 50: withdrawal $16,000, penalty $1,600, no other tax. At 60: withdrawal $14,400, no penalty. [Working](#1810-early-withdrawal) | R | Auto |
| 18.11 | As 18.10 at age 50, but with a Roth IRA of $100,000, "Contributions to date" $40,000, and an expense of $20,000 | Y and Y+1: withdrawal $20,000, no tax or penalty. Y+2: withdrawal $22,988, penalty $2,299, tax $689. [Working](#1811-early-roth-ira-withdrawal) | F | Auto |
| 18.12 | Casey born in January, 50 years before Y, retired January 2020. Brokerage of $1,000,000 with cost basis $500,000. An expense of $149,600 from January Y | Withdrawal $151,100, taxes $1,500 in year Y. [Working](#1812-capital-gains) | F | Auto |
| 18.13 | Casey born January 1960, retired January 2020. Brokerage and cost basis both $1,000,000. An expense of $40,000 from January Y | $0 left at the end of Y+24. "Funds deplete" says Y+25. $1,000,000 ÷ $40,000 is exactly 25 years | R | Auto |
| 18.14 | A Savings account of $10,000 at 5%. Then set Inflation to 3%, and add a Traditional IRA of $100,000 at a fixed 3% | Each year's savings balance is 1.05 × the last. In "Today's $", the IRA is $100,000 in every year, and its growth is $0. [Working](#1814-growth-and-inflation) | F | Auto |
| 18.15 | Casey born in January, 62 years before Y, retired January 2020. A Traditional IRA of $1,000,000. An HSA (self-only) of $0 at "Federal maximum", from January Y to the end of the plan. An expense of $80,000 from January Y. Set "Withdraw" to "In my order", with the Traditional IRA first | Contributions $5,400, withdrawal $96,644, taxes $11,244 and MAGI $91,244 in year Y. [Working](#1815-an-hsa-in-retirement) | F | Auto |
| 18.16 | Hand-check with the app's own 2027 tax figures. Add a salary of $166,100 to Casey, until retirement. Then add a 401(k) at "Federal maximum", with Casey aged 45, 55 and 61 in Y | Taxes $28,239 in year Y before the 401(k). Contributions $25,500, $34,000 and $37,250. [Working](#1816-the-2027-tax-figures) | R | Auto |

### Sources

| Rule | Publication |
|---|---|
| Tax brackets, standard deduction, capital gains, 2026 | IRS Rev. Proc. 2025-32 |
| Retirement plan and IRA limits, 2026 | IRS Notice 2025-67 |
| HSA limits, 2026 | IRS Rev. Proc. 2025-19 |
| The same three for 2027 | IRS Rev. Proc. 2026-35, Notice 2026-66 and Rev. Proc. 2026-24 |
| What an HSA contribution is deducted from | IRS Publication 969 |
| Colorado's rates from 2027 and what they tax | C.R.S. 39-22-104(1.8) |
| Taxable Social Security | IRS Publication 915, Worksheet 1 |
| Required withdrawals | IRS Publication 590-B, Table III |
| Early-withdrawal penalty, Roth contributions first | IRS Publication 590-B |
| Claiming ages, full retirement age | 20 CFR 404.409, 404.410 and 404.313 |

The app raises 2026 figures by the plan's inflation in later years. Hand-check has 0% inflation, so they apply unchanged in Y.

### 18.1 The demo's first year

| Step | Amount |
|---|---|
| Salaries: 145,000 + 105,000 | 250,000 |
| Taken off before tax: 401(k) 14,500, 403(b) 8,400, HSA 4,400 | −27,300 |
| Savings interest: 35,000 × 2% | +700 |
| **MAGI** | **223,400** |
| Joint standard deduction | −32,200 |
| Taxable income | 191,200 |
| Federal: 11,600 + 22% × (191,200 − 100,800) | 31,488.00 |
| Colorado, on the same 191,200: 3.7% × 25,000 + 4.2% × 75,000 + 4.4% × 91,200 | 8,087.80 |
| **Taxes** | **39,575.80** |
| Contributions: 14,500 + 8,400 + 4,400 + 7,500 Roth + 6,000 brokerage | 40,800 |
| **Left over:** 250,000 − 150,000 spending − 39,575.80 − 40,800 | **19,624.20** |

Net worth is each account's balance plus the year's deposits, times its growth. The employer adds 5,800 for Alex (4% of pay) and 2,100 for Jordan (2%).

| Account | Working | End of 2026 |
|---|---|---|
| Joint brokerage | (120,000 + 6,000) × 1.0635 | 134,001.00 |
| Alex 401(k) | (340,000 + 14,500 + 5,800) × 1.0635 | 383,179.05 |
| Jordan 403(b) | (210,000 + 8,400 + 2,100) × 1.0573 | 233,134.65 |
| Jordan Roth IRA | (65,000 + 7,500) × 1.0692 | 77,517.00 |
| Alex HSA | (18,000 + 4,400) × 1.0435 | 23,374.40 |
| Emergency savings | 35,000 × 1.02 | 35,700.00 |
| **Net worth** | | **886,906.10** |

### 18.2 The demo's later years

- **Roth IRA limit, 2029.** $7,500 × 1.03³ = $8,195, rounded down to the $500 step: $8,000. Jordan turns 48, so that's all. Alex turns 50 and gets the catch-up: $1,100 × 1.03³ = $1,202, rounded down to $1,200. The total is $9,200.
- **Social Security, 2050.** $42,000 × 1.24 for claiming at 70 = $52,080. Times 1.03²⁴ = $105,868.
- **Required withdrawal, 2054.** Alex turns 75 that year. Take the 401(k)'s balance at the end of 2053 from the same CSV, $2,337,124.45, and divide by 24.6: $95,005.06. The balance itself comes from the app. This checks only the division.

### 18.3 Federal tax on a salary

$166,100 − $16,100 deduction = $150,000 taxable. The tax is $17,966 + 24% × (150,000 − 105,700) = $17,966 + $10,632 = **$28,598**.

### 18.4 A retired couple

**Setup.** From Hand-check, set Casey as born January 1960 and retired January 2020. Add a person: Robin, with the same dates and life expectancy 95. Set Filing status to "Married filing jointly". Give Casey a Social Security benefit of $30,000 and Robin one of $20,000, both claimed at 67. Give Robin an income stream of $30,000 from plan start to plan end. Y must be 2029 or earlier for 18.5.

**Working.** Both were born in 1960, so 67 is their full retirement age and benefits aren't adjusted.

| Step | Amount |
|---|---|
| Income: 30,000 + 50,000 of Social Security | 80,000 |
| Test income: 30,000 + half of 50,000 | 55,000 |
| Taxable benefit: 85% × (55,000 − 44,000) + 6,000 | 15,350 |
| Deduction with both over 65: 32,200 + 2 × 1,650 | 35,500 |
| Taxable income: 30,000 + 15,350 − 35,500 | 9,850 |
| **Tax at 10%** | **985** |

### 18.5 The first death

Casey dies in January 2030. Robin keeps the larger benefit, $30,000, and the $30,000 stream. The couple still files jointly for 2030. Robin files as single from 2031.

| Step | 2030, joint | 2031, single |
|---|---|---|
| Test income: 30,000 + half of 30,000 | 45,000 | 45,000 |
| Taxable benefit | 85% × 1,000 + 6,000 = 6,850 | 85% × 11,000 + 4,500 = 13,850 |
| Deduction | 35,500 | 16,100 + 2,050 = 18,150 |
| Taxable income | 1,350 | 25,700 |
| **Tax** | **135** | 1,240 + 12% × 13,300 = **2,836** |

### 18.6 Social Security claiming ages

Claiming early costs 5/9 of 1% for each of the first 36 months, and 5/12 of 1% for each month beyond. Waiting adds 2/3 of 1% a month.

| Born | Full retirement age | At 62 | At 70 |
|---|---|---|---|
| 1960 | 67 | 60 months early: 20% + 10% off = 70%, **$21,000** | 36 months late: 124%, **$37,200** |
| 1957 | 66 and 6 months | 54 months early: 20% + 7.5% off = 72.5%, **$21,750** | 42 months late: 128%, **$38,400** |

### 18.7 Contribution limits

The age is the one Casey reaches in year Y, so set the birth year to Y minus the age. Set Casey to retire in January 2060.

| Account type | Age 45 | Age 55 | Age 61 |
|---|---|---|---|
| 401(k) / 403(b) / 401(a) | $24,500 | $32,500 | $35,750 |
| 457(b) | $24,500 | $32,500 | $35,750 |
| Traditional IRA or Roth IRA | $7,500 | $8,600 | $8,600 |
| SIMPLE IRA | $17,000 | $21,000 | $22,250 |
| HSA (self-only coverage) | $4,400 | $5,400 | $5,400 |
| HSA (family coverage) | $8,750 | $9,750 | $9,750 |

Example: a 401(k) at 55 is $24,500 + the $8,000 catch-up. At 61 the catch-up is $11,250.

### 18.8 Employer match

- 6% of $100,000 = **$6,000** from Casey.
- 100% × 3% + 50% × 2% = 4%, or **$4,000** from the employer.
- Taxable income: 100,000 − 6,000 − 16,100 = $77,900. The employer's money doesn't change it.
- Tax: $5,800 + 22% × (77,900 − 50,400) = $5,800 + $6,050 = **$11,850**.

### 18.9 Required withdrawals

Someone born from 1951 to 1959 starts in the year they turn 73. Each withdrawal is the balance at the end of the year before, divided by the table's figure for that age.

| Year | Balance before | Divide by | Withdrawal |
|---|---|---|---|
| Y, age 73 | $265,000 | 26.5 | **$10,000** |
| Y+1, age 74 | $255,000 | 25.5 | **$10,000** |
| Y+2, age 75 | $245,000 | 24.6 | **$9,959** |

There's no tax, because $10,000 is below the $18,150 deduction for a single person over 65. The money moves to Brokerage, so net worth stays at $265,000.

### 18.10 Early withdrawal

- **At 50:** a $16,000 withdrawal is below the $16,100 deduction, so there is no income tax. The penalty is 10% × 16,000 = $1,600. That leaves exactly the $14,400 needed.
- **At 60:** there is no penalty, so $14,400 is enough.

### 18.11 Early Roth IRA withdrawal

Contributions come out first, free of tax and penalty. The $40,000 covers two years of $20,000. In the third year everything withdrawn is earnings. With W as the withdrawal:

- W − 10% × W (penalty) − 10% × (W − 16,100) (income tax) = 20,000
- 0.8 × W = 18,390, so W = **$22,987.50**. The penalty is **$2,298.75** and the tax **$688.75**.

### 18.12 Capital gains

Half of Brokerage is gain, so a $151,100 withdrawal has $75,550 of gain. After the $16,100 deduction, $59,450 is taxable. The first $49,450 is taxed at 0%. The other $10,000 is taxed at 15%: **$1,500**. That leaves $151,100 − $1,500 = $149,600.

### 18.14 Growth and inflation

- **Savings:** a first part year of m months gives $10,000 × 1.05^(m/12). Started in December 2026, that is $10,040.74 at the end of 2026, and $16,355.31 at the end of 2036. The interest is under the deduction, so no tax is due.
- **IRA:** growing at exactly the rate of inflation keeps its value the same in today's dollars. In nominal dollars, started in December 2026, it is $134,723 at the end of 2036.

### 18.15 An HSA in retirement

An HSA contribution is deducted from withdrawals too, not only from pay (IRS Publication 969). The $80,000 and the $5,400 both come out of the withdrawal, W, after tax:

- Taxable income is W − $5,400 − $16,100, which falls in the 22% bracket. Tax = $5,800 + 22% × (W − 21,500 − 50,400) = 22% × W − 10,018.
- W − tax = 85,400, so 78% × W = 75,382 and W = **$96,643.59**. The tax is **$11,243.59**.
- MAGI is 96,643.59 − 5,400 = **$91,243.59**.

### 18.16 The 2027 tax figures

- **Tax:** $166,100 − $16,600 deduction = $149,500 taxable. The tax is $18,549 + 24% × (149,500 − 109,125) = $18,549 + $9,690 = **$28,239**.
- **401(k):** $25,500 at 45. At 55, + $8,500 = **$34,000**. At 61, + $11,750 = **$37,250**.

---

## Where the 26 existing tests belong

They stay as written. To join the plans, move them as shown.

| Tests | Subject | Goes in |
|---|---|---|
| **T1**, T2, T3, T4 | Changing the plans folder | Section 13 |
| T5, **T6**, T7, T8, T9, T10, T11 | Damaged, missing or extra files | A new section 19, "Files on disk" |
| T12 | No settings and no plans | Section 1 |
| **T13**, T14 | Edits that can't be saved | A new section 20, "Unsaved edits and quitting" |
| **T15**, T16, T17 | Deleting and snapshots | Section 19 |
| T18, T19 | A scenario that can't project | Section 20 |
| T20, T21 | Updating balances | Section 12 |
| **T22**, T23, T24, T25 | Quitting | Section 20 |
| **T26** | Overall look on every screen | Section 16. It stays the quick look at every screen |

The six in **bold** are part of the short release set.

## Known problems

None. Every review issue this plan ran into is fixed in v1.7 or v1.7.1.

## Not covered

| What | Why |
|---|---|
| Real plans | Privacy. The demo has the same kinds of data |
| Logging out or shutting down with an unsaved edit | It would end the testing session. Try it by hand before a release |
| A disk that hangs, a drive pulled out mid-save, a full disk | Hard to do safely. The automated tests imitate the first two |
| Opening a new version's files in an older version | The app doesn't promise it |
| Windows, Linux, Intel Macs and older versions of macOS | Releases are for Apple Silicon Macs only, and there is one test Mac |
| Every state's tax figures | California, Colorado and Illinois are checked by automated tests against their publications. The rest are approximate, and the app says so |
| What the app says it doesn't model, such as payroll tax and health insurance subsidies | Nothing to test. The README lists them |
| Whether the default returns and volatility are good assumptions | A judgment, not a test |
| Exact Monte Carlo success rates | Only checked against a range, or for a plan with no randomness. The engine's own tests cover the method |

## Recording results

- **Pass:** everything in "Expected" was seen, on screen and on disk.
- **Known:** it differed only as the issue in the test describes. Note the issue number.
- **Fail:** something else differed, twice in a row. Keep a screenshot and the exact steps.
- **Not run:** say why. It never counts as a pass.

When an issue is fixed, remove its note from the test, so that the old behavior counts as a failure from then on.

## Setup commands

Quit the test copy before each of these. They delete `/tmp/retirement-test` and nothing else. Run them from the repository folder.

**Build the test copy**, once per version:

```bash
pnpm tauri build --debug --bundles app --config '{"productName":"Retirement Planner Test","identifier":"com.example.retirement-test"}'
```

**Open it:**

```bash
open --env RETIREMENT_DATA_DIR=/tmp/retirement-test "target/debug/bundle/macos/Retirement Planner Test.app"
```

**Fresh demo:**

```bash
rm -rf /tmp/retirement-test && mkdir -p /tmp/retirement-test/plans && cp fixtures/demo/demo-household.yaml /tmp/retirement-test/plans/ && cp fixtures/tax-figures-2026.yaml /tmp/retirement-test/tax-figures.yaml
```

**Empty:**

```bash
rm -rf /tmp/retirement-test
```

**An older file, for 17.1 and 17.2:** use Fresh demo, with `fixtures/demo/released/v0.6.yaml` in place of the demo file, saved as `demo-household.yaml`.

**A second household, for 9.5:** do test 1.2, quit, then copy the demo file in beside it:

```bash
cp fixtures/demo/demo-household.yaml /tmp/retirement-test/plans/
```

**An older backup, for 13.3:** laid out as versions up to 1.5 exported it, with the plan files at the top. Set `BACKUP` to the folder 13.2 made, then:

```bash
mkdir /tmp/retirement-older-backup && cp -R "$BACKUP/plans/." "$BACKUP/tax-figures.yaml" /tmp/retirement-older-backup/
```
