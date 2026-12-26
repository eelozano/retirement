import { create } from "zustand";
import {
  type AccountEffects,
  answerQuit,
  createPlan as createPlanApi,
  createSamplePlan as createSamplePlanApi,
  deletePlan,
  duplicatePlan,
  getHousehold,
  getMonteCarloLimits,
  getMonteCarloPaths,
  getPresets,
  getStorageInfo,
  listPlans,
  listUnreadableFiles,
  loadPlan,
  loadPlanNamed,
  type MonteCarloLimits,
  type NewPerson,
  type PlanSummary,
  setMonteCarloPaths as persistMonteCarloPaths,
  type RefreshRequest,
  refreshHousehold as refreshHouseholdApi,
  restoreSnapshot as restoreSnapshotApi,
  restoreUnreadableFile as restoreUnreadableFileApi,
  runProjection,
  runProjections,
  type ScenarioChange,
  type StorageChange,
  savePlan,
  setActivePlan,
  setStorageDir as setStorageDirApi,
  settleAccounts,
  type UnreadableFile,
} from "../lib/api";
import {
  createMonteCarloRunner,
  type MonteCarloRun,
  withinAutoRun,
} from "../lib/monteCarloRunner";
import { answerKey, resultInputs, sameResults } from "../lib/planResults";
import type { AllocationRef } from "../types/generated/AllocationRef";
import type { Household } from "../types/generated/Household";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

// Inputs (plan) and results (projection) are kept separate so a stale
// projection is detectable; edits debounce into re-project + save, and the
// previous projection is held on screen while the new one computes. An edit
// that can move no number is saved and nothing more (`lib/planResults.ts`).
//
// Only the active scenario's plan/projection are held in memory —
// `scenarios` is just the id/name list for the switcher. Switching,
// duplicating, or deleting a scenario always round-trips through the
// backend rather than caching every scenario, since plans and annual
// projections are both tiny.

const DEBOUNCE_MS = 300;

/** A save takes milliseconds. One that takes this long is stuck, and the user
 * is told; it must stay under the backend's limit in `quit.rs`. */
const SLOW_SAVE_MS = 3000;

// Monte Carlo runs off to the side rather than in front of the deterministic
// projection, and — above a path count the backend decides — on demand
// rather than after every edit.
//
// The path count is a user setting (Settings → Simulation), because the
// success rate is only as precise as the sample behind it: at 1,000 paths the
// standard error near a 90% success rate is about a percentage point. Higher
// counts cost real time — 100,000 paths is ~1.4s against the seed plan, where
// the deterministic projection is a few milliseconds — so the two runs are
// never awaited together (see `startMonteCarlo`), and past
// `MonteCarloLimits.auto_run_max_paths` an edit only marks the last result
// stale; the user runs when ready. Every run reports progress and can be
// cancelled, and starting one cancels the one before it.
//
// The seed starts fixed, at 1, and is never persisted: the same saved plan
// must show the same success rate on every launch, and must not flicker
// between re-projections while editing. "Re-roll" draws a fresh seed for the
// session, which is the only way to *see* the sampling error the tile's
// margin describes.
const INITIAL_MC_SEED = 1;

/** Runs the Plan screen's Monte Carlo. Not in the store: nothing renders it. */
const planRunner = createMonteCarloRunner();

/** A fresh `u32` seed that is not the one in use. `Math.random` is fine:
 * this is a sampling seed, not a secret. */
function freshSeed(current: number): number {
  let seed = current;
  while (seed === current) {
    seed = Math.floor(Math.random() * 0x1_0000_0000);
  }
  return seed;
}

/** Whether the open plan's edits are on disk. Anything but `saved` means they
 * are not; `waiting` and `saving` mean a save is on its way.
 *
 * - `waiting`: edited, and the save follows once typing pauses.
 * - `saving`: being written now.
 * - `failed`: the last save was refused. Nothing retries it until the next
 *   edit, or until something is about to leave the plan. */
export type SaveState = "saved" | "waiting" | "saving" | "failed";

/** The question put to the user when the plan is about to be left and its
 * edits can't be saved. */
export interface UnsavedPrompt {
  planName: string;
  /** Why the save failed. */
  reason: string;
  /** What the user asked for, to follow "To …". */
  action: string;
  answer: (choice: "stay" | "discard") => void;
}

/** What the app knows when the plans could not be loaded at all: that they
 * may well exist, and what stopped it reading them. */
export interface LoadFailure {
  reason: string;
  /** The plan files that can't be read, when that is what went wrong. */
  files: UnreadableFile[];
  /** The plans folder, when it should be there and isn't. */
  missingFolder: string | null;
}

interface PlanStore {
  scenarios: PlanSummary[];
  /** The open plan, or null when the user has none.
   *
   * Null is a real destination, not a loading state — `initialized`
   * separates the two. A fresh install has no plan and shows the welcome
   * screen; the app does not invent a household so the charts have
   * something to draw (#103). `loadFailure` separates it from plans that
   * couldn't be read (#246). */
  plan: Plan | null;
  /** The active scenario's household: its facts, and the as-of dates the
   * `Plan` itself does not carry (#110). Fetched off to the side of
   * activation like Monte Carlo, so a slow read never holds up the
   * projection; null until it lands, and while it is still that scenario's
   * fetch in flight. */
  household: Household | null;
  /** True once `init` has finished, however it finished. Until then a null
   * `plan` only means "not read yet", and the shell shows Loading rather
   * than the welcome screen. */
  initialized: boolean;
  /** Set when `init` could not read the plans, so a null `plan` says nothing
   * about whether the user has any. Null while it is still trying. */
  loadFailure: LoadFailure | null;
  /** State-tax bracket prefills and other Rust-side defaults, fetched once
   * at startup so the frontend never duplicates them. */
  presets: Presets | null;
  /** The open plan's own projection. Never another scenario's: opening one
   * clears it (#246). While the same scenario is edited or replaced it stays
   * until its successor lands, and is null when that one was refused. */
  projection: Projection | null;
  /** Why the open plan can't project, or null when it can. Kept while the
   * next attempt runs, so the reason doesn't blink as the user fixes it. */
  projectionError: string | null;
  /** Percentile fan + success rate for the active plan. Null only before the
   * first run, or if a Monte Carlo run failed while the projection succeeded. */
  monteCarlo: MonteCarloResult | null;
  /** What `monteCarlo` is the answer to (`answerKey`), set as it lands. It can
   * stay on screen after the plan, the seed, the path count or the tax figures
   * have moved on, and `monteCarloStale` says so only when no run is coming,
   * so whatever uses it in place of a run goes by this. */
  monteCarloKey: string | null;
  /** True while a re-projection is in flight (previous result stays shown).
   * Tracks the deterministic projection only — Monte Carlo runs alongside it
   * and can take far longer at high path counts. */
  projecting: boolean;
  /** Paths per Monte Carlo run, from app settings. Null only before `init`
   * has read it; the default lives in Rust, not here. */
  monteCarloPaths: number | null;
  /** The clamp range and the on-demand threshold, from the backend. Null
   * only before `init`; until then every run is treated as automatic. */
  monteCarloLimits: MonteCarloLimits | null;
  /** Seed for the session. Starts at 1 on every launch; see `rerollSeed`. */
  monteCarloSeed: number;
  /** True when `monteCarlo` no longer describes the plan on screen — an edit
   * landed in on-demand mode, or a run that would have replaced it was
   * cancelled. The tile greys the figure and offers Run. */
  monteCarloStale: boolean;
  /** The run in flight, or null. Progress ticks update it in place. */
  monteCarloRun: MonteCarloRun | null;
  /** Goes up when the tax figures change. No plan changes with them, so
   * whatever keeps an answer worked out from a plan has to go by this too
   * (#247). */
  taxFiguresRevision: number;
  /** Goes up when a household file is rewritten in a way that reaches more
   * than the plan on screen: a restore, a balance refresh, or a save that
   * changed what the household's scenarios share. Whatever keeps something
   * read from the other scenarios, or worked out from it, reads them again. */
  householdRevision: number;
  /** What else went wrong, for the shell's banner. A plan that can't project
   * says so in `projectionError`. */
  error: string | null;
  saveState: SaveState;
  /** What edits to accounts changed in settings that depend on them, by
   * scenario, for the shell to say. Most of it is in scenarios the user isn't
   * looking at. Collects until dismissed; null when there is nothing to say. */
  accountEffects: AccountEffects | null;
  dismissAccountEffects: () => void;

  /** What each account was invested in before it was made a Savings account
   * and put on the app's rate, for as long as the user leaves that rate alone
   * (#308). Kept by household, never in the plan file, and gone when the app
   * closes or the files are replaced. */
  allocationsBeforeSavings: Record<string, AllocationRef>;
  /** The open household's entry for an account, if it has one. */
  allocationBeforeSavings: (accountId: string) => AllocationRef | null;
  setAllocationBeforeSavings: (
    accountId: string,
    allocation: AllocationRef | null,
  ) => void;
  /** Set while the user is being asked about edits that can't be saved. */
  unsavedPrompt: UnsavedPrompt | null;
  realDollars: boolean;
  showMonteCarloBand: boolean;

  /** Reads the plans and opens one: at launch, after a change of folder, and
   * to try again after a `loadFailure`. */
  init: () => Promise<void>;
  // Every action below that leaves or replaces the open plan saves its edits
  // first. When they can't be saved it asks (`unsavedPrompt`), and resolves
  // having done nothing if the user stays.

  /** Points the app at another storage folder and reloads everything from
   * it, as at launch. Resolves to null if the user stayed to fix an edit.
   *
   * Rejects without having switched when the folder is refused, so the
   * settings window can say why. */
  changeStorageDir: (path: string) => Promise<StorageChange | null>;
  /** Puts a snapshot in place of a damaged plan file (#242). With no plan
   * open, one is then opened as at launch. When the file is the open plan's
   * own, damaged since it was opened, the plan is read again, so its edits
   * are settled first; any other file leaves the open plan alone. */
  restoreUnreadableFile: (file: string, timestamp: string) => Promise<void>;
  /** Creates a plan for `people` — no accounts, no income, no spending —
   * and opens it. The "start from scratch" half of the welcome screen. */
  createPlan: (name: string, people: NewPerson[]) => Promise<void>;
  /** Writes a copy of the invented example household and opens it. The
   * plan keeps `sample: true`, so it stays labelled as an example. */
  loadSample: () => Promise<void>;
  /** Apply an edit to the plan; re-project and persist, debounced. */
  updatePlan: (mutate: (draft: Plan) => void) => void;
  setRealDollars: (real: boolean) => void;
  /** Persists a new path count and starts a Monte Carlo run at it — a
   * deliberate click, so it runs regardless of the on-demand threshold. The
   * deterministic projection does not depend on it, so it is not re-run.
   * Resolves once the count is saved, not once the run lands. */
  setMonteCarloPaths: (paths: number) => Promise<void>;
  /** The tax figures file was just saved: reload the presets (the account
   * editor quotes limits from them) and re-run everything on screen, which
   * the plan itself gives no reason to. Monte Carlo follows the on-demand
   * threshold, as after an edit. */
  taxFiguresChanged: () => Promise<void>;
  setShowMonteCarloBand: (show: boolean) => void;
  /** Runs Monte Carlo against the plan on screen, now, whatever the
   * threshold — the Run affordance on a stale tile. */
  runMonteCarloNow: () => void;
  /** Stops the run in flight. The previous result stays on screen, marked
   * stale, since it is now known not to be what was asked for. */
  cancelMonteCarlo: () => void;
  /** Draws a fresh seed for the session and re-runs, so the user can watch a
   * new sample land somewhere inside the margin. Never persisted. */
  rerollSeed: () => void;
  /** Something asked the app to quit, by whatever route. Tells the backend to
   * go ahead once nothing is unsaved, or that the app stays open while the
   * user is asked. */
  quit: () => Promise<void>;
  switchScenario: (id: string) => Promise<void>;
  /** Branches the active scenario off into a new one under `newName`, and
   * switches to it. */
  duplicateActive: (newName: string) => Promise<void>;
  /** Branches, with the copy modified on the way out: apply `mutate`, write
   * the new scenario with it, switch. The one path by which a What-if
   * hypothetical reaches disk — asked for by name, never on the sandbox's own
   * edit path (see `src/lib/whatIf.ts`). `mutate` changes what a scenario
   * owns; anything about the household's facts is not written. Refused, it
   * sets `error` and leaves everything as it was. */
  promoteToScenario: (newName: string, mutate: (draft: Plan) => void) => Promise<void>;
  deleteScenario: (id: string) => Promise<void>;
  /** Restores the active plan's **household** to a prior snapshot and opens
   * it. A snapshot is of the whole household — its balances and every
   * scenario — so this can add scenarios back and take others away, and the
   * scenario it returns is the one that was open only if it existed then. */
  restoreSnapshot: (timestamp: string) => Promise<void>;
  /** Records a refresh (#111): the balances the household has just re-read,
   * dated to the month they sat down, with every scenario's start moved
   * there. The scenario id is the open one and is filled in here.
   *
   * Rejects on a refused refresh (a month before the balances on file, a
   * month that has not happened) so the screen can keep the user's typing
   * and show why. */
  refreshHousehold: (request: Omit<RefreshRequest, "scenario_id">) => Promise<void>;
}

type Edit = (draft: Plan) => void;
type SetState = (partial: Partial<PlanStore>) => void;
type GetState = () => PlanStore;

let debounceTimer: ReturnType<typeof setTimeout> | undefined;

/** The last save, which resolves once it has ended, either way: to why it
 * failed, or null. Never rejects. */
let lastSave: Promise<string | null> = Promise.resolve(null);

/** The open plan as it was last read or saved, whose accounts are the file's
 * and so what the save compares an edit's with. */
let stored: Plan | null = null;

/** The open plan as it was last settled, read or saved. Its settings fit its
 * accounts, which differ from `stored`'s when they changed and could not be
 * saved. */
let lastSettled: Plan | null = null;

/** How many calls of `projectAndSave` are waiting for `settleOpenPlan`, and so
 * may still have the projection and the save to do. */
let settling = 0;

/** Goes up with each call of `projectAndSave`: the latest does the work. */
let turn = 0;

/** True from an edit that can move a number until the plan is next projected.
 * False, `projectAndSave` only has a save to do: the results on screen, and
 * any on their way, are still about the plan. */
let resultsOwed = false;

/** Whether an account was added, removed, retyped or re-owned between the two.
 * Only decides whether to ask the engine, which has its own say on what
 * changed and what follows from it. */
function accountsDiffer(a: Plan, b: Plan): boolean {
  const facts = (plan: Plan) =>
    JSON.stringify(plan.accounts.map((x) => [x.id, x.owner, x.kind, x.plan_type]));
  return facts(a) !== facts(b);
}

/** What a save writes for the whole household rather than for its scenario
 * alone. Named by what is left out, so that a new field counts until it is
 * known to be the scenario's own. */
function householdFacts(plan: Plan): string {
  return JSON.stringify([
    plan.sample,
    plan.sim_config.start,
    plan.people.map(({ retirement, life_expectancy_age, ...fact }) => fact),
    plan.accounts.map(
      ({ contributions, one_time_contributions, employer_match, rule_of_55, ...fact }) =>
        fact,
    ),
    plan.social_security.map(({ claiming_age, cola_override, ...fact }) => fact),
  ]);
}

/** To set along with whatever follows a rewrite of a household file. */
function rewritten(get: GetState): Pick<PlanStore, "householdRevision"> {
  return { householdRevision: get().householdRevision + 1 };
}

/** `more` added to `soFar`: a change said before gets the new scenarios. */
function addEffects(soFar: AccountEffects | null, more: AccountEffects): AccountEffects {
  const add = (list: ScenarioChange[], added: ScenarioChange[]) => {
    const merged = list.map((c) => ({ ...c }));
    for (const { what, scenarios } of added) {
      const said = merged.find((c) => c.what === what);
      if (said) said.scenarios = [...new Set([...said.scenarios, ...scenarios])];
      else merged.push({ what, scenarios });
    }
    return merged;
  };
  return {
    changed: add(soFar?.changed ?? [], more.changed),
    left: add(soFar?.left ?? [], more.left),
  };
}

function tellEffects(set: SetState, get: GetState, more: AccountEffects) {
  if (more.changed.length === 0 && more.left.length === 0) return;
  set({ accountEffects: addEffects(get().accountEffects, more) });
}

/** Takes the scenarios that project again off the list of those that can't be
 * until the user removes something, and those that are gone. Asked of what is
 * on disk, after anything that may have put one right: the open scenario may
 * have been, or an account they all share. */
async function dropWhatIsPutRight(set: SetState, get: GetState): Promise<void> {
  const { accountEffects: told, plan } = get();
  if (!told?.left.length || !plan) return;
  try {
    const listed = await listPlans();
    const household = listed.find((s) => s.id === plan.id)?.household_id;
    const named = new Set(told.left.flatMap((c) => c.scenarios));
    const asked = listed.filter((s) => s.household_id === household && named.has(s.name));
    const plans = await Promise.all(asked.map((s) => loadPlanNamed(s.id)));
    const results = await runProjections(plans);
    // Told more meanwhile, asked twice at once, or dismissed.
    if (get().accountEffects !== told) return dropWhatIsPutRight(set, get);
    const refused = new Set(
      asked.filter((_, i) => "Err" in results[i]).map((s) => s.name),
    );
    const left = told.left
      .map((c) => ({ ...c, scenarios: c.scenarios.filter((name) => refused.has(name)) }))
      .filter((c) => c.scenarios.length > 0);
    if (JSON.stringify(left) === JSON.stringify(told.left)) return;
    const over = left.length === 0 && told.changed.length === 0;
    set({ accountEffects: over ? null : { ...told, left } });
  } catch {
    // Not known to be put right, so still said.
  }
}

/** Whether the open plan's accounts have changed since it was settled or
 * saved, so that its other settings may not fit them. */
function needsSettling(get: GetState): boolean {
  const { plan } = get();
  if (!plan || !stored || !lastSettled || stored.id !== plan.id) return false;
  return accountsDiffer(lastSettled, plan) || accountsDiffer(stored, plan);
}

/** Has the engine bring the open plan's settings into line with its accounts
 * (#202, #227). Comes before both the projection and the save, so the plan
 * that is shown, projected and saved is one and the same; the save then does
 * it for the other scenarios.
 *
 * False if an edit was made meanwhile, which leaves the plan as edited and
 * still to be settled. */
async function settleOpenPlan(set: SetState, get: GetState): Promise<boolean> {
  const { plan } = get();
  if (!plan || !stored || !lastSettled) return true;
  try {
    let next = plan;
    const changed: string[] = [];
    const settleAgainst = async (before: Plan) => {
      const settled = await settleAccounts(next, before);
      if (settled.changed.length === 0) return;
      next = settled.plan;
      changed.push(...settled.changed);
    };
    // Against the plan these settings were last right for. Going by the saved
    // one alone would see no difference in an account changed and changed back
    // while it couldn't be saved, and leave what followed the first change.
    if (accountsDiffer(lastSettled, plan)) await settleAgainst(lastSettled);
    // Then against the saved one, as the save will, so that it has nothing
    // left to do and what it writes is what is on screen.
    if (accountsDiffer(stored, plan) && accountsDiffer(stored, lastSettled)) {
      await settleAgainst(stored);
    }
    if (get().plan !== plan) return false;
    lastSettled = next;
    if (changed.length === 0) return true;
    resultsOwed = true;
    const scenarios = [plan.name];
    set({ plan: next });
    tellEffects(set, get, {
      changed: changed.map((what) => ({ what, scenarios })),
      left: [],
    });
  } catch {
    // The projection and the save say what is wrong with the plan as it is.
  }
  return true;
}

/** The action now leaving or replacing the open plan, if there is one.
 *
 * Until it opens the next plan, edits still show on screen but no timer saves
 * them: a save landing after a refresh or a restore would undo it. They
 * collect in `edits`, and the action decides where they go. */
let leaving: { edits: Edit[]; over: Promise<void>; end: () => void } | undefined;

/** The work `besideThePlan` is running, if any. Never rejects. */
let rewriting: Promise<void> | undefined;

/** Runs `work`, which rewrites a household file but leaves the open plan
 * alone: deleting a scenario that isn't open, or restoring a file that isn't
 * the open plan's own. Until it is over, whatever leaves the plan waits, and
 * so does the next of these. The caller has waited for both kinds itself. */
function besideThePlan(work: () => Promise<void>): Promise<void> {
  const done = work();
  const over = () => {
    rewriting = undefined;
  };
  rewriting = done.then(over, over);
  return done;
}

/** Goes up each time the app moves to another storage folder, which can hold
 * a different plan under the same id. */
let folderChanges = 0;

const QUIT = "quit";

/** True from being asked to quit until the app does or the user stays. */
let quitting = false;

const ANOTHER_OPENED =
  "Another scenario opened before this could be done, so nothing was changed. Open the one you meant and try again.";

const TOO_SLOW =
  "Saving is taking far too long. The disk your plans are on may not be responding.";

/** Writes the open plan, after any save before it. Resolves to why it failed,
 * or null if it was saved. */
function save(set: SetState, get: GetState, plan: Plan): Promise<string | null> {
  const previous = lastSave;
  const attempt = async () => {
    set({ saveState: "saving" });
    const slow = setTimeout(() => set({ error: TOO_SLOW }), SLOW_SAVE_MS);
    let failure: string | null = null;
    try {
      await previous;
      const effects = await savePlan(plan);
      const was = stored?.id === plan.id ? stored : null;
      if (was) stored = plan;
      if (!was || householdFacts(was) !== householdFacts(plan)) set(rewritten(get));
      tellEffects(set, get, effects);
      void dropWhatIsPutRight(set, get);
    } catch (e) {
      failure = String(e);
    }
    clearTimeout(slow);
    // Not stuck any more, unless a later save still is.
    if (lastSave === saving && get().error === TOO_SLOW) set({ error: failure });
    // An edit made meanwhile has its own save to wait for.
    if (get().plan === plan) {
      set({ saveState: failure === null ? "saved" : "failed" });
      if (failure === null) void rereadHousehold(set, get, plan);
    }
    // The switcher shows names, so keep it in sync after a rename.
    const listed = get().scenarios.find((s) => s.id === plan.id);
    if (failure === null && listed && listed.name !== plan.name) {
      listPlans()
        .then((scenarios) => set({ scenarios }))
        .catch(() => {});
    }
    return failure;
  };
  const saving = attempt();
  lastSave = saving;
  return saving;
}

/** What the engine makes of `plan`: its projection, or why there is none. */
async function project(
  plan: Plan,
): Promise<Pick<PlanStore, "projection" | "projectionError">> {
  try {
    return { projection: await runProjection(plan), projectionError: null };
  } catch (e) {
    return { projection: null, projectionError: String(e) };
  }
}

/** What to set for a projection begun under the `figures` revision, once
 * whatever was waited for with it is done. Nothing if the tax figures have
 * changed since: `taxFiguresChanged` projects the plan again, and this must not
 * land over that. */
function projectedUnder(
  get: GetState,
  figures: number,
  projected: Awaited<ReturnType<typeof project>>,
): Partial<PlanStore> {
  return get().taxFiguresRevision === figures ? { ...projected, projecting: false } : {};
}

/** Reads the household again after a save, which may have re-dated a balance
 * or changed who is in it. After every save rather than only those: it is one
 * small file, and nothing waits for it.
 *
 * An answer is dropped unless `saved` is still the plan on screen: after
 * another scenario opens it is the wrong household, and after another edit
 * that edit's own save reads a newer one. A failed read keeps what is there. */
async function rereadHousehold(set: SetState, get: GetState, saved: Plan) {
  try {
    const household = await getHousehold(saved.id);
    if (get().plan === saved) set({ household });
  } catch {}
}

/** Re-projects the plan on screen if an edit has moved what it is worked out
 * from, and saves it if it has an edit waiting.
 *
 * The two are judged apart: a projection that worked is shown even when the
 * save didn't. `keepError` leaves a message already up in place, for a plan
 * whose user has just been told why it was not left. */
async function projectAndSave(
  set: SetState,
  get: GetState,
  keepError = false,
): Promise<void> {
  const mine = ++turn;
  if (needsSettling(get)) {
    const id = get().plan?.id;
    settling++;
    await settleOpenPlan(set, get);
    settling--;
    // Another edit has a turn of its own, begun or coming, and so does another
    // plan. An action now leaving this one saves it, and projects it if it
    // stays.
    const later = turn !== mine || debounceTimer !== undefined;
    if (later || leaving || get().plan?.id !== id) return;
  }
  const { plan, saveState } = get();
  if (!plan) return;
  const owed = resultsOwed;
  resultsOwed = false;
  // Off to the side, so the tiles below update at projection speed however
  // many paths the user has asked for. The previous success rate stays on
  // screen until the new one lands.
  if (owed && !onDemand(get())) void startMonteCarlo(set, get, plan);
  const figures = get().taxFiguresRevision;
  const [projected, unsaved] = await Promise.all([
    owed ? project(plan) : null,
    saveState === "waiting" ? save(set, get, plan) : null,
  ]);
  const kept = keepError ? get().error : null;
  set({
    // An edit that moves a number, or another plan, has its own results on the
    // way. A rename meanwhile has not, and these are still its figures.
    ...(projected && sameResults(get().plan, plan)
      ? projectedUnder(get, figures, projected)
      : {}),
    // Any edit meanwhile has its own save, and its own word on it.
    ...(get().plan === plan ? { error: unsaved ?? kept } : {}),
  });
}

/** Resolves once something that should take milliseconds must be stuck. */
type Limit = Promise<typeof TOO_SLOW>;

function tooSlow(): Limit {
  return new Promise((resolve) => {
    setTimeout(() => resolve(TOO_SLOW), SLOW_SAVE_MS);
  });
}

/** `work`, or `TOO_SLOW` if there is a limit and it comes first. */
function inTime<T>(work: Promise<T>, limit: Limit | null) {
  return limit ? Promise.race([work, limit]) : work;
}

/** Gets the open plan's edits onto disk, or the user's word that they can go.
 * False means the user chose to stay.
 *
 * With nothing unsaved it does nothing at all. With a `limit`, a save still
 * running when it is reached counts as one that failed. */
async function settleEdits(
  set: SetState,
  get: GetState,
  action: string,
  limit: Limit | null = null,
): Promise<boolean> {
  while (get().plan && get().saveState !== "saved") {
    // One already on its way must not land after what comes next.
    const stuck = (await inTime(lastSave, limit)) === TOO_SLOW;
    // Again for an edit made meanwhile, which has no turn of its own now.
    while (needsSettling(get)) {
      if ((await inTime(settleOpenPlan(set, get), limit)) !== false) break;
    }
    const { plan, saveState } = get();
    if (!plan || saveState === "saved") break;
    // Tried again even if it failed before: the cause may have gone away.
    const reason = stuck ? TOO_SLOW : await inTime(save(set, get, plan), limit);
    if (get().plan !== plan) continue;
    if (reason === null) break;
    // One question at a time, and the quit's is the one worth asking.
    const givesWay = quitting && action !== QUIT;
    // The user may take longer than the backend waits.
    if (action === QUIT) void answerQuit(false);
    const choice = givesWay
      ? "stay"
      : await new Promise<"stay" | "discard">((resolve) => {
          const answer = (given: "stay" | "discard") => {
            set({ unsavedPrompt: null });
            resolve(given);
          };
          set({ unsavedPrompt: { planName: plan.name, reason, action, answer } });
        });
    if (choice === "stay") {
      // A stuck save may have ended while the question was up, either way.
      const stillStuck: Limit = Promise.resolve(TOO_SLOW);
      set({ error: reason === TOO_SLOW ? await inTime(lastSave, stillStuck) : reason });
      return false;
    }
    // Discarding on the way out is the last word. The plan may be a new object
    // by now, because a number field saves its value again when it loses focus
    // to the question.
    if (action === QUIT || get().plan === plan) break;
  }
  return true;
}

/** Runs `go`, which leaves or replaces the open plan, once that plan's edits
 * are settled. Every action that does so comes through here, one at a time.
 *
 * `go` is given the edits made since it began, and has left the plan once it
 * calls `activate`. If it never does, because the user stayed or something
 * failed, the plan carries on with every edit it had.
 *
 * `about` says whether what was asked for is about the scenario open at the
 * time. If so, and another one opened while this waited its turn, it rejects
 * with `ANOTHER_OPENED` before anything is asked, saved or done. */
async function leavePlan(
  set: SetState,
  get: GetState,
  action: string,
  about: "this scenario" | "any scenario",
  go: (late: Edit[]) => Promise<void>,
): Promise<void> {
  const asked = { id: get().plan?.id, folder: folderChanges };
  // Only a quit gives up on what is stuck. Nothing comes after it, while
  // anything else could be undone by a save, a delete or a restore landing
  // late. One limit for all of it, because the backend counts from when it
  // asked.
  const limit = action === QUIT ? tooSlow() : null;
  while (leaving || rewriting) {
    if (leaving) await leaving.over;
    else if (rewriting && (await inTime(rewriting, limit)) === TOO_SLOW) break;
  }
  const moved = get().plan?.id !== asked.id || folderChanges !== asked.folder;
  if (about === "this scenario" && moved) throw ANOTHER_OPENED;

  let end = () => {};
  const over = new Promise<void>((resolve) => {
    end = resolve;
  });
  const mine = { edits: [] as Edit[], over, end };
  leaving = mine;

  const before = get().plan;
  const interrupted = debounceTimer !== undefined || settling > 0;
  clearTimeout(debounceTimer);
  debounceTimer = undefined;
  try {
    if (!(await settleEdits(set, get, action, limit))) return;
    mine.edits.length = 0;
    await go(mine.edits);
  } finally {
    if (leaving === mine) {
      hasLeft();
      // Still here, so what was interrupted is still owed. With no
      // plan left open there is nothing to do.
      if (interrupted || get().plan !== before) void projectAndSave(set, get, true);
    }
  }
}

/** The next plan is on screen: edits are about it, and save as usual. */
function hasLeft() {
  leaving?.end();
  leaving = undefined;
}

/** Opens `next`, another scenario. An edit made while it was being fetched or
 * created belongs to the one being left, so it is saved there first; `next` is
 * then read again, since the two may share the balance that was edited. */
async function openOther(
  set: SetState,
  get: GetState,
  action: string,
  late: Edit[],
  next: Plan,
): Promise<void> {
  let opening = next;
  while (late.length > 0) {
    late.length = 0;
    if (!(await settleEdits(set, get, action))) return;
    opening = await loadPlanNamed(opening.id);
  }
  await activate(set, get, opening);
}

const LATE_EDIT_LOST =
  "A change you made while the plan was being replaced couldn't be kept. Make it again if you still want it.";

/** Opens `next`, a newer version of the plan on screen. An edit made while it
 * was being written is made again on top of it. */
async function openReplacement(
  set: SetState,
  get: GetState,
  late: Edit[],
  next: Plan,
): Promise<void> {
  const sameScenario = get().plan?.id === next.id;
  const opened = activate(set, get, next);
  let lost = late.length > 0 && !sameScenario;
  if (sameScenario) {
    for (const edit of late) {
      try {
        get().updatePlan(edit);
      } catch {
        // It was about something a restore has taken away.
        lost = true;
      }
    }
    const { plan } = get();
    if (plan) set({ realDollars: plan.sim_config.display_real_dollars });
  }
  await opened;
  if (lost) set({ error: LATE_EDIT_LOST });
}

/** Why there is no plan to open although nothing went wrong looking: files
 * that can't be read, or null when there are simply no plans (#242). */
async function onlyUnreadable(): Promise<LoadFailure | null> {
  const files = (await listUnreadableFiles()) ?? [];
  if (files.length === 0) return null;
  const reason =
    "There are plan files in the plans folder, but none of them can be opened.";
  return { reason, files, missingFolder: null };
}

/** What stopped the plans being read, given what a command said about it. */
async function whyNotRead(error: unknown): Promise<LoadFailure> {
  let missingFolder: string | null = null;
  try {
    const info = await getStorageInfo();
    if (info.missing) missingFolder = info.effective_dir;
  } catch {
    // Whatever stopped the plans being read stopped this too.
  }
  return { reason: String(error), files: [], missingFolder };
}

/** Names an account across households, which can use the same account ids. */
function accountKey(state: PlanStore, accountId: string): string {
  const open = state.plan?.id;
  const scenario = state.scenarios.find((s) => s.id === open);
  return JSON.stringify([scenario?.household_id ?? open, accountId]);
}

/** Leaves no plan open. The next action still waits for this one to end, which
 * after a change of folder is when the new folder's plan has opened. */
function closePlan(set: SetState) {
  set({
    plan: null,
    saveState: "saved",
    household: null,
    projection: null,
    projectionError: null,
    projecting: false,
    monteCarlo: null,
    monteCarloKey: null,
    monteCarloStale: false,
    accountEffects: null,
    // Whatever is opened next may use the same ids for other accounts.
    allocationsBeforeSavings: {},
    error: null,
  });
}

/** Whether edits should mark the result stale rather than re-run. */
function onDemand(state: PlanStore): boolean {
  const paths = state.monteCarloPaths;
  return paths !== null && !withinAutoRun(paths, state.monteCarloLimits);
}

/** Starts a Monte Carlo run for `plan` and attaches the result when it
 * lands. Any run already in flight is superseded: the backend cancels it,
 * and whatever it resolves to is ignored here by run id.
 *
 * Deliberately not awaited alongside the projection: the user can ask for
 * 100,000 paths, and holding every deterministic number back behind a ~1.4s
 * run would make editing feel stalled. Never rejects — a Monte Carlo failure
 * must not blank a good projection, and the headline tile degrades to "—" on
 * its own. */
async function startMonteCarlo(set: SetState, get: GetState, plan: Plan): Promise<void> {
  const n_paths = get().monteCarloPaths;
  if (n_paths === null) return;
  const figures = get().taxFiguresRevision;
  const config = { n_paths, seed: get().monteCarloSeed };
  const ending = await planRunner.start([plan], config, (run) =>
    set({ monteCarloRun: run }),
  );

  // A newer run owns the slot and this outcome is nobody's.
  if (ending.ended === "replaced") return;

  if (ending.ended === "cancelled") {
    // Usually the user pressed Cancel, which has already marked the previous
    // result stale. The What-if sandbox and the comparison view wait for this
    // run, so one taking the backend's single run slot from it is a rare
    // race. Either way what is on screen is not what was asked for, so say so
    // rather than leave a figure looking current.
    set({ monteCarloStale: get().monteCarlo !== null, monteCarloRun: null });
    return;
  }

  // It can finish before a cancel reaches it, with an answer for tax figures
  // that are no longer in force.
  if (get().taxFiguresRevision !== figures) {
    set({ monteCarloRun: null });
    return;
  }

  const outcome = ending.outcomes[0];
  if (outcome === undefined || outcome === "failed") {
    set({
      monteCarlo: null,
      monteCarloKey: null,
      monteCarloStale: false,
      monteCarloRun: null,
    });
  } else if (sameResults(get().plan, plan)) {
    set({
      monteCarlo: outcome,
      monteCarloKey: answerKey(resultInputs(plan), config, figures),
      monteCarloStale: false,
      monteCarloRun: null,
    });
  } else {
    // An edit landed during the run and, in auto mode, is about to start
    // another. Drop this result rather than show it against the wrong plan.
    set({ monteCarloRun: null });
  }
}

/** Copies the active scenario to `newName`, optionally modified, and switches
 * to it. Either way it is one write, so a refused one leaves nothing behind
 * (#248). */
async function branch(
  set: SetState,
  get: GetState,
  action: string,
  newName: string,
  mutate?: Edit,
): Promise<void> {
  try {
    await leavePlan(set, get, action, "this scenario", async (late) => {
      const current = get().plan;
      if (!current) return;
      let changes: Plan | undefined;
      if (mutate) {
        // Read again rather than taken from the screen, which still shows an
        // edit the user has just chosen to discard.
        changes = await loadPlanNamed(current.id);
        mutate(changes);
      }
      const plan = await duplicatePlan(current.id, newName, changes);
      set({ scenarios: await listPlans() });
      await openOther(set, get, action, late, plan);
    });
  } catch (e) {
    set({ error: String(e) });
  }
}

/** Makes `plan` the displayed scenario: projects it, records it as the one
 * to load on next launch, and adopts its own real-dollars preference. */
async function activate(set: SetState, get: GetState, plan: Plan): Promise<void> {
  hasLeft();
  const sameScenario = get().plan?.id === plan.id;
  stored = plan;
  lastSettled = plan;
  // Projected below. An edit made again on top of it says so itself.
  resultsOwed = false;
  const householdOf = (id: string | undefined) =>
    get().scenarios.find((s) => s.id === id)?.household_id;
  set({
    plan,
    // Still worth reading in the household's other scenarios, which is where
    // the user goes to see what changed.
    ...(householdOf(plan.id) === householdOf(get().plan?.id)
      ? {}
      : { accountEffects: null }),
    // Another scenario's figures must never stand under this one's name, not
    // even until its own arrive (#246). A newer version of the same scenario
    // keeps them until then, as an edit does.
    ...(sameScenario ? {} : { projection: null, projectionError: null }),
    saveState: "saved",
    projecting: true,
    // Cleared here and not once projected, so a message raised meanwhile
    // stays: an action that waited for this plan to open may be refused.
    error: null,
    realDollars: plan.sim_config.display_real_dollars,
    // Cleared rather than left standing: this is a different scenario, so the
    // outgoing success rate would be wrong, not merely stale. An *edit* keeps
    // the previous value (see `updatePlan`), since it is still the same plan.
    monteCarlo: null,
    monteCarloKey: null,
    monteCarloStale: false,
    // Session-only: always starts off, regardless of the persisted plan
    // value, so it never surprises with stale state from a prior session.
    showMonteCarloBand: false,
    // Cleared for the same reason as `monteCarlo`: the outgoing household's
    // as-of dates belong to a different scenario's screen.
    household: null,
  });
  // Regardless of the on-demand threshold: opening a scenario is one run,
  // and it is what the path-count setting means. Cancel bounds the cost of
  // switching again mid-run.
  void startMonteCarlo(set, get, plan);
  // Never rejects into the caller: a household fetch failing must not sour
  // the projection, the same contract as Monte Carlo above. The as-of cue
  // and the Accounts pane's per-account dates just stay unset.
  getHousehold(plan.id)
    .then((household) => {
      // Superseded by a later switch while this was in flight, or by an edit
      // whose own save reads it again.
      if (sameResults(get().plan, plan)) set({ household });
    })
    .catch(() => {});
  // Recorded even if it turns out not to project: the shell opens on such a
  // scenario, so the next launch can still fix it or switch away.
  const figures = get().taxFiguresRevision;
  const [projected] = await Promise.all([
    project(plan),
    setActivePlan(plan.id).catch(() => {}),
  ]);
  // An edit that moves a number, or another switch, brings its own results.
  if (sameResults(get().plan, plan)) set(projectedUnder(get, figures, projected));
}

export const usePlanStore = create<PlanStore>((set, get) => ({
  scenarios: [],
  plan: null,
  household: null,
  initialized: false,
  loadFailure: null,
  presets: null,
  projection: null,
  projectionError: null,
  monteCarlo: null,
  monteCarloKey: null,
  projecting: false,
  monteCarloPaths: null,
  monteCarloLimits: null,
  monteCarloSeed: INITIAL_MC_SEED,
  monteCarloStale: false,
  monteCarloRun: null,
  taxFiguresRevision: 0,
  householdRevision: 0,
  error: null,
  saveState: "saved",
  accountEffects: null,
  unsavedPrompt: null,
  realDollars: false,
  showMonteCarloBand: false,

  init: async () => {
    set({ initialized: false, loadFailure: null });
    try {
      const [scenarios, plan, presets, monteCarloPaths, monteCarloLimits] =
        await Promise.all([
          listPlans(),
          loadPlan(),
          getPresets(),
          getMonteCarloPaths(),
          getMonteCarloLimits(),
        ]);
      // Set before activating: `activate` starts the first Monte Carlo run.
      set({ scenarios, presets, monteCarloPaths, monteCarloLimits });
      // No plan is a fresh install, not a failure — the welcome screen takes
      // it from here, unless there were files that couldn't be read. Presets
      // are still loaded, because the new-plan form needs them the moment the
      // user starts filling it in.
      if (plan) await activate(set, get, plan);
      else set({ loadFailure: await onlyUnreadable() });
      set({ initialized: true });
    } catch (e) {
      set({ loadFailure: await whyNotRead(e), initialized: true });
    }
  },

  changeStorageDir: async (path) => {
    let change = null as StorageChange | null;
    await leavePlan(
      set,
      get,
      "change the storage folder",
      "any scenario",
      async (late) => {
        change = await setStorageDirApi(path);
        if (change === "unchanged") {
          // Picked again after it had gone missing, say: worth another look.
          if (get().loadFailure) await get().init();
          return;
        }
        folderChanges++;
        const lost = late.length > 0;
        // Back to how the store starts, so no screen keeps anything it worked
        // out from the old folder: the two can hold plans with the same ids.
        closePlan(set);
        set({ scenarios: [], initialized: false });
        await get().init();
        if (lost) set({ error: LATE_EDIT_LOST });
      },
    );
    return change;
  },

  restoreUnreadableFile: async (file, timestamp) => {
    const folder = folderChanges;
    // Lets a change of folder finish, so the file is in the one meant.
    while (leaving || rewriting) await (leaving?.over ?? rewriting);
    try {
      if (folderChanges !== folder) throw ANOTHER_OPENED;
      const { plan, household } = get();
      if (!plan) {
        await besideThePlan(async () => {
          await restoreUnreadableFileApi(file, timestamp);
          set({ error: null });
          await get().init();
        });
        return;
      }
      // A file that can be restored is named after its household. While the
      // open plan's isn't known, the file may be its own.
      const itsOwn =
        !household || file.toLowerCase() === `${household.id.toLowerCase()}.yaml`;
      if (!itsOwn) {
        await besideThePlan(async () => {
          await restoreUnreadableFileApi(file, timestamp);
          set({
            error: null,
            scenarios: await listPlans(),
            allocationsBeforeSavings: {},
            ...rewritten(get),
          });
        });
        return;
      }
      const action = "restore the snapshot";
      await leavePlan(set, get, action, "this scenario", async (late) => {
        await restoreUnreadableFileApi(file, timestamp);
        set({ allocationsBeforeSavings: {} });
        // What is on screen is not what is on disk any more, and the next edit
        // would write it there. So one way or the other it has to go.
        let restored: Plan | null = null;
        try {
          const scenarios = await listPlans();
          set({ scenarios, ...rewritten(get) });
          // One branched since the snapshot is not in it.
          const next =
            scenarios.find((s) => s.id === plan.id) ??
            scenarios.find((s) => s.household_id === household?.id);
          if (next) restored = await loadPlanNamed(next.id);
        } catch {
          // Opening again as at launch says what is wrong.
        }
        if (restored) {
          await openReplacement(set, get, late, restored);
          return;
        }
        const lost = late.length > 0;
        closePlan(set);
        await get().init();
        if (lost) set({ error: LATE_EDIT_LOST });
      });
    } catch (e) {
      set({ error: String(e) });
    }
  },

  createPlan: async (name, people) => {
    const action = "create a plan";
    try {
      await leavePlan(set, get, action, "any scenario", async (late) => {
        const plan = await createPlanApi(name, people);
        set({ scenarios: await listPlans(), error: null });
        await openOther(set, get, action, late, plan);
      });
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  loadSample: async () => {
    const action = "open the example";
    try {
      await leavePlan(set, get, action, "any scenario", async (late) => {
        const plan = await createSamplePlanApi();
        set({ scenarios: await listPlans(), error: null });
        await openOther(set, get, action, late, plan);
      });
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  updatePlan: (mutate) => {
    const current = get().plan;
    if (!current) return;
    const draft: Plan = structuredClone(current);
    mutate(draft);
    set({ plan: draft, saveState: "waiting" });

    // A rename or a change of dollar basis moves no number, so every result,
    // and every one on its way, stands.
    if (!sameResults(current, draft)) {
      resultsOwed = true;
      set({ projecting: true });
      // On demand: the result is stale from this keystroke, not from when the
      // debounce fires, and a run in flight is now computing a plan the user
      // has left — stop it rather than let it land and be dropped.
      if (onDemand(get())) {
        set({ monteCarloStale: true });
        get().cancelMonteCarlo();
      }
    }

    if (leaving) {
      leaving.edits.push(mutate);
      return;
    }
    clearTimeout(debounceTimer);
    // A change to an account is one click, not typing, and until the engine
    // has settled what depends on it the screen shows settings that don't fit.
    const pause = accountsDiffer(current, draft) ? 0 : DEBOUNCE_MS;
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void projectAndSave(set, get);
    }, pause);
  },

  dismissAccountEffects: () => set({ accountEffects: null }),

  allocationsBeforeSavings: {},

  allocationBeforeSavings: (accountId) =>
    get().allocationsBeforeSavings[accountKey(get(), accountId)] ?? null,

  setAllocationBeforeSavings: (accountId, allocation) => {
    const key = accountKey(get(), accountId);
    const { [key]: _, ...others } = get().allocationsBeforeSavings;
    set({
      allocationsBeforeSavings: allocation ? { ...others, [key]: allocation } : others,
    });
  },

  setRealDollars: (real) => {
    set({ realDollars: real });
    get().updatePlan((draft) => {
      draft.sim_config.display_real_dollars = real;
    });
  },

  setMonteCarloPaths: async (paths) => {
    await persistMonteCarloPaths(paths);
    set({ monteCarloPaths: paths });
    const plan = get().plan;
    if (plan) void startMonteCarlo(set, get, plan);
  },

  taxFiguresChanged: async () => {
    // Before anything is awaited: what is computed from here on has the new
    // figures, and nothing from before may pass for current. The Plan run goes
    // first so that the screens that wait for its slot see it taken.
    set({ taxFiguresRevision: get().taxFiguresRevision + 1 });
    const running = get().plan;
    if (running && onDemand(get())) {
      set({ monteCarloStale: true });
      get().cancelMonteCarlo();
    } else if (running) {
      void startMonteCarlo(set, get, running);
    }
    try {
      set({ presets: await getPresets() });
    } catch {
      // The old presets stay. The plan is still projected, which whatever was
      // projecting it under the old figures now leaves to this.
    }
    const plan = get().plan;
    if (!plan) return;
    set({ projecting: true });
    const projected = await project(plan);
    // Dropped if an edit that moves a number, or a switch, landed meanwhile;
    // that run has the new figures too.
    if (sameResults(get().plan, plan)) set({ ...projected, projecting: false });
  },

  runMonteCarloNow: () => {
    const plan = get().plan;
    if (plan) void startMonteCarlo(set, get, plan);
  },

  cancelMonteCarlo: () => {
    if (get().monteCarloRun === null) return;
    // Stale as of the cancel, not as of the result arriving: whatever is on
    // screen is now known to be not what was asked for. The in-flight state
    // clears when the backend confirms with a null result.
    if (get().monteCarlo !== null) set({ monteCarloStale: true });
    planRunner.cancel();
  },

  rerollSeed: () => {
    set({ monteCarloSeed: freshSeed(get().monteCarloSeed) });
    get().runMonteCarloNow();
  },

  setShowMonteCarloBand: (show) => {
    // Not persisted to the plan — this is a session-only display
    // preference that always resets to off on next launch.
    set({ showMonteCarloBand: show });
  },

  quit: async () => {
    const { unsavedPrompt } = get();
    if (quitting) {
      // Still saving, and the answer is on its way; or already asking, and
      // the question stays up until the user has answered it.
      if (unsavedPrompt) await answerQuit(false);
      return;
    }
    quitting = true;
    // Whatever the user was being asked about gives way: the edits stay, and
    // the quit asks about them itself.
    unsavedPrompt?.answer("stay");
    try {
      await leavePlan(set, get, QUIT, "any scenario", () => answerQuit(true));
    } finally {
      quitting = false;
    }
  },

  switchScenario: async (id) => {
    const current = get().plan;
    if (!current || id === current.id) return;
    const action = "switch scenario";
    try {
      await leavePlan(set, get, action, "any scenario", async (late) => {
        await openOther(set, get, action, late, await loadPlanNamed(id));
      });
    } catch (e) {
      set({ error: String(e) });
    }
  },

  duplicateActive: (newName) => branch(set, get, "duplicate the scenario", newName),

  promoteToScenario: (newName, mutate) =>
    branch(set, get, "save the What-if as a scenario", newName, mutate),

  deleteScenario: async (id) => {
    const folder = folderChanges;
    // Lets a switch under way finish, so which plan is open is known.
    while (leaving || rewriting) await (leaving?.over ?? rewriting);
    try {
      if (folderChanges !== folder) throw ANOTHER_OPENED;
      if (get().plan?.id !== id) {
        // The open plan stays open, and so do its edits.
        await besideThePlan(async () => {
          await deletePlan(id);
          set({ scenarios: await listPlans() });
        });
        void dropWhatIsPutRight(set, get);
        return;
      }
      // Its own edits matter even now: a balance among them belongs to the
      // whole household, and one edit that can't be saved holds back the rest.
      const action = "delete the scenario";
      await leavePlan(set, get, action, "this scenario", async () => {
        await deletePlan(id);
        const scenarios = await listPlans();
        set({ scenarios });
        if (scenarios[0]) {
          await activate(set, get, await loadPlanNamed(scenarios[0].id));
          void dropWhatIsPutRight(set, get);
          return;
        }
        // That was the last one. Back to the welcome screen rather than
        // resurrecting a plan the user just deleted — deleting the last
        // scenario used to be refused outright (#103), which left anyone
        // handed the example household unable to get rid of it. Files that
        // can't be read are still plans, though, and are named instead.
        const loadFailure = await onlyUnreadable().catch(() => null);
        get().cancelMonteCarlo();
        closePlan(set);
        set({ loadFailure });
      });
    } catch (e) {
      set({ error: String(e) });
    }
  },

  refreshHousehold: async (request) => {
    try {
      await leavePlan(set, get, "update the balances", "this scenario", async (late) => {
        const current = get().plan;
        if (!current) return;
        const refreshed = await refreshHouseholdApi({
          ...request,
          scenario_id: current.id,
        });
        set({ error: null, ...rewritten(get) });
        // `activate` re-fetches the household, so the as-of cue and the
        // Accounts pane's per-account dates land on the new ledger.
        await openReplacement(set, get, late, refreshed);
      });
    } catch (e) {
      // The form this came from went with its scenario, so the banner has to
      // say it.
      if (e === ANOTHER_OPENED) {
        set({ error: ANOTHER_OPENED });
        return;
      }
      // Deliberately not stored as `error`: the screen has the request the
      // user typed and is the right place to say what was refused, without
      // a banner over every other screen they navigate to.
      throw new Error(String(e));
    }
  },

  // Rejects rather than setting `error`: Settings says why beside the button
  // that asked, and a banner behind it would outlast the dialog (#281).
  restoreSnapshot: (timestamp) =>
    leavePlan(set, get, "restore the snapshot", "this scenario", async (late) => {
      const current = get().plan;
      if (!current) return;
      const restored = await restoreSnapshotApi(current.id, timestamp);
      // The switcher is refreshed before activating, not after: restoring a
      // household restores its scenario *list* too, so one branched since
      // the snapshot is gone and one deleted since is back.
      // What edits to accounts had changed is as it was, too.
      const scenarios = await listPlans();
      set({
        scenarios,
        accountEffects: null,
        allocationsBeforeSavings: {},
        ...rewritten(get),
      });
      await openReplacement(set, get, late, restored);
    }),
}));
