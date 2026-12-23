import { create } from "zustand";
import {
  createPlan as createPlanApi,
  createSamplePlan as createSamplePlanApi,
  deletePlan,
  duplicatePlan,
  getHousehold,
  getMonteCarloLimits,
  getMonteCarloPaths,
  getPresets,
  listPlans,
  loadPlan,
  loadPlanNamed,
  type MonteCarloLimits,
  type NewPerson,
  type PlanSummary,
  setMonteCarloPaths as persistMonteCarloPaths,
  type RefreshRequest,
  refreshHousehold as refreshHouseholdApi,
  restoreSnapshot as restoreSnapshotApi,
  runProjection,
  type StorageChange,
  savePlan,
  setActivePlan,
  setStorageDir as setStorageDirApi,
} from "../lib/api";
import {
  createMonteCarloRunner,
  type MonteCarloRun,
  withinAutoRun,
} from "../lib/monteCarloRunner";
import type { Household } from "../types/generated/Household";
import type { MonteCarloResult } from "../types/generated/MonteCarloResult";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

// Inputs (plan) and results (projection) are kept separate so a stale
// projection is detectable; edits debounce into re-project + save, and the
// previous projection is held on screen while the new one computes.
//
// Only the active scenario's plan/projection are held in memory —
// `scenarios` is just the id/name list for the switcher. Switching,
// duplicating, or deleting a scenario always round-trips through the
// backend rather than caching every scenario, since plans and annual
// projections are both tiny.

const DEBOUNCE_MS = 300;

// Monte Carlo runs off to the side rather than in front of the deterministic
// projection, and — above a path count the backend decides — on demand
// rather than after every edit.
//
// The path count is a user setting (Settings → Simulation), because the
// success rate is only as precise as the sample behind it: at 1,000 paths the
// standard error near a 90% success rate is about a percentage point. Higher
// counts cost real time — 100,000 paths is ~3s against the seed plan, where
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

interface PlanStore {
  scenarios: PlanSummary[];
  /** The open plan, or null when the user has none.
   *
   * Null is a real destination, not a loading state — `initialized`
   * separates the two. A fresh install has no plan and shows the welcome
   * screen; the app does not invent a household so the charts have
   * something to draw (#103). */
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
  /** State-tax bracket prefills and other Rust-side defaults, fetched once
   * at startup so the frontend never duplicates them. */
  presets: Presets | null;
  projection: Projection | null;
  /** Percentile fan + success rate for the active plan. Null only before the
   * first run, or if a Monte Carlo run failed while the projection succeeded. */
  monteCarlo: MonteCarloResult | null;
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
  error: string | null;
  realDollars: boolean;
  showMonteCarloBand: boolean;

  init: () => Promise<void>;
  /** Points the app at another storage folder and reloads everything from
   * it, as at launch. An unsaved edit is saved to the current folder first.
   *
   * Rejects without having switched when that save fails or the folder is
   * refused, so the settings window can say why. */
  changeStorageDir: (path: string) => Promise<StorageChange>;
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
  switchScenario: (id: string) => Promise<void>;
  /** Branches the active scenario off into a new one under `newName`, and
   * switches to it. */
  duplicateActive: (newName: string) => Promise<void>;
  /** Branches, with the copy modified on the way out: duplicate, apply
   * `mutate`, persist, switch. The one path by which a What-if hypothetical
   * reaches disk — asked for by name, never on the sandbox's own edit path
   * (see `src/lib/whatIf.ts`). */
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

let debounceTimer: ReturnType<typeof setTimeout> | undefined;

/** The last plan sent to disk, and whether it got there. A plan just opened
 * counts, being what the disk already has. */
let lastSave: { plan: Plan; saved: Promise<boolean> } | undefined;

/** True while the storage folder is being changed. An edit made then would
 * be saved into the new folder, so `updatePlan` ignores it. */
let changingStorage = false;

function save(plan: Plan): Promise<void> {
  const saving = savePlan(plan);
  lastSave = {
    plan,
    saved: saving.then(
      () => true,
      () => false,
    ),
  };
  return saving;
}

/** Cancels any pending debounced save and persists it immediately. Called
 * before switching away from or duplicating the active scenario, so an
 * in-flight edit is never silently dropped or duplicated from a stale
 * on-disk copy. */
async function flushPendingSave(get: () => PlanStore) {
  if (debounceTimer === undefined) return;
  clearTimeout(debounceTimer);
  debounceTimer = undefined;
  const latest = get().plan;
  if (latest) {
    await save(latest).catch(() => {});
  }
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
 * 100,000 paths, and holding every deterministic number back behind a ~3s
 * run would make editing feel stalled. Never rejects — a Monte Carlo failure
 * must not blank a good projection, and the headline tile degrades to "—" on
 * its own. */
async function startMonteCarlo(
  set: (partial: Partial<PlanStore>) => void,
  get: () => PlanStore,
  plan: Plan,
): Promise<void> {
  const n_paths = get().monteCarloPaths;
  if (n_paths === null) return;
  const ending = await planRunner.start(
    [plan],
    { n_paths, seed: get().monteCarloSeed },
    (run) => set({ monteCarloRun: run }),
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

  const outcome = ending.outcomes[0];
  if (outcome === undefined || outcome === "failed") {
    set({ monteCarlo: null, monteCarloStale: false, monteCarloRun: null });
  } else if (get().plan === plan) {
    set({ monteCarlo: outcome, monteCarloStale: false, monteCarloRun: null });
  } else {
    // An edit landed during the run and, in auto mode, is about to start
    // another. Drop this result rather than show it against the wrong plan.
    set({ monteCarloRun: null });
  }
}

/** Copies the active scenario to `newName`, optionally modifying the copy
 * before it is written, and switches to it.
 *
 * Shared by `duplicateActive` and `promoteToScenario` because the two differ
 * only in that one step: a plain duplicate is already on disk as the backend
 * wrote it, while a promoted hypothetical needs one save of the mutated copy
 * before it is activated. */
async function branch(
  set: (partial: Partial<PlanStore>) => void,
  get: () => PlanStore,
  newName: string,
  mutate?: (draft: Plan) => void,
): Promise<void> {
  const current = get().plan;
  if (!current) return;
  await flushPendingSave(get);
  try {
    const copy = await duplicatePlan(current.id, newName);
    let plan = copy;
    if (mutate) {
      plan = structuredClone(copy);
      mutate(plan);
      // The copy's identity belongs to the file the backend just wrote.
      // `mutate` is a recipe over plan *content* and has no business moving
      // the plan it is applied to.
      plan.id = copy.id;
      plan.name = copy.name;
      await savePlan(plan);
    }
    set({ scenarios: await listPlans() });
    await activate(set, get, plan);
  } catch (e) {
    set({ error: String(e) });
  }
}

/** Makes `plan` the displayed scenario: projects it, records it as the one
 * to load on next launch, and adopts its own real-dollars preference. */
async function activate(
  set: (partial: Partial<PlanStore>) => void,
  get: () => PlanStore,
  plan: Plan,
): Promise<void> {
  lastSave = { plan, saved: Promise.resolve(true) };
  set({
    plan,
    projecting: true,
    realDollars: plan.sim_config.display_real_dollars,
    // Cleared rather than left standing: this is a different scenario, so the
    // outgoing success rate would be wrong, not merely stale. An *edit* keeps
    // the previous value (see `updatePlan`), since it is still the same plan.
    monteCarlo: null,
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
      // Superseded by a later switch while this was in flight.
      if (get().plan === plan) set({ household });
    })
    .catch(() => {});
  try {
    const [projection] = await Promise.all([
      runProjection(plan),
      setActivePlan(plan.id).catch(() => {}),
    ]);
    set({ projection, projecting: false, error: null });
  } catch (e) {
    set({ error: String(e), projecting: false });
  }
}

export const usePlanStore = create<PlanStore>((set, get) => ({
  scenarios: [],
  plan: null,
  household: null,
  initialized: false,
  presets: null,
  projection: null,
  monteCarlo: null,
  projecting: false,
  monteCarloPaths: null,
  monteCarloLimits: null,
  monteCarloSeed: INITIAL_MC_SEED,
  monteCarloStale: false,
  monteCarloRun: null,
  error: null,
  realDollars: false,
  showMonteCarloBand: false,

  init: async () => {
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
      // it from here. Presets are still loaded, because the new-plan form
      // needs them the moment the user starts filling it in.
      if (plan) await activate(set, get, plan);
      set({ initialized: true });
    } catch (e) {
      set({ error: String(e), initialized: true });
    }
  },

  changeStorageDir: async (path) => {
    const editPending = debounceTimer !== undefined;
    let switched = false;
    changingStorage = true;
    try {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
      // Waits for a save already on its way, so it can't arrive after the
      // folder has changed. Unlike `flushPendingSave`, an edit whose save
      // failed earlier is tried again, and a failure stops the switch.
      const saved = await lastSave?.saved;
      const { plan } = get();
      if (plan && !(saved && lastSave?.plan === plan)) await save(plan);

      const change = await setStorageDirApi(path);
      if (change === "unchanged") return change;
      switched = true;
      // Back to how the store starts, so no screen keeps anything it worked
      // out from the old folder: the two can hold plans with the same ids.
      set({
        scenarios: [],
        plan: null,
        household: null,
        initialized: false,
        projection: null,
        projecting: false,
        monteCarlo: null,
        monteCarloStale: false,
        error: null,
      });
      await get().init();
      return change;
    } finally {
      changingStorage = false;
      // Staying put, the edit whose timer was cleared above still needs its
      // projection.
      if (editPending && !switched) get().updatePlan(() => {});
    }
  },

  createPlan: async (name, people) => {
    try {
      const plan = await createPlanApi(name, people);
      set({ scenarios: await listPlans(), error: null });
      await activate(set, get, plan);
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  loadSample: async () => {
    try {
      const plan = await createSamplePlanApi();
      set({ scenarios: await listPlans(), error: null });
      await activate(set, get, plan);
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  updatePlan: (mutate) => {
    const current = get().plan;
    if (!current || changingStorage) return;
    const draft: Plan = structuredClone(current);
    mutate(draft);
    const nameChanged = draft.name !== current.name;
    set({ plan: draft, projecting: true });

    // On demand: the result is stale from this keystroke, not from when the
    // debounce fires, and a run in flight is now computing a plan the user
    // has left — stop it rather than let it land and be dropped.
    const demand = onDemand(get());
    if (demand) {
      set({ monteCarloStale: true });
      get().cancelMonteCarlo();
    }

    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      debounceTimer = undefined;
      const latest = get().plan;
      if (!latest) return;
      try {
        // Off to the side, so the tiles below update at projection speed
        // however many paths the user has asked for. The previous success
        // rate stays on screen until the new one lands.
        if (!demand) void startMonteCarlo(set, get, latest);
        const [projection] = await Promise.all([runProjection(latest), save(latest)]);
        // Drop stale results if another edit landed meanwhile.
        if (get().plan === latest) {
          set({ projection, projecting: false, error: null });
        }
        // The switcher shows names, so keep it in sync after a rename.
        if (nameChanged) {
          listPlans()
            .then((scenarios) => set({ scenarios }))
            .catch(() => {});
        }
      } catch (e) {
        set({ error: String(e), projecting: false });
      }
    }, DEBOUNCE_MS);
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
    const presets = await getPresets();
    set({ presets });
    const plan = get().plan;
    if (!plan) return;
    if (onDemand(get())) {
      set({ monteCarloStale: true });
      get().cancelMonteCarlo();
    } else {
      void startMonteCarlo(set, get, plan);
    }
    set({ projecting: true });
    try {
      const projection = await runProjection(plan);
      // Dropped if an edit or a switch landed meanwhile; that run has the
      // new figures too.
      if (get().plan === plan) set({ projection, projecting: false, error: null });
    } catch (e) {
      set({ error: String(e), projecting: false });
    }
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

  switchScenario: async (id) => {
    const current = get().plan;
    if (!current || id === current.id) return;
    await flushPendingSave(get);
    try {
      const plan = await loadPlanNamed(id);
      await activate(set, get, plan);
    } catch (e) {
      set({ error: String(e) });
    }
  },

  duplicateActive: (newName) => branch(set, get, newName),

  promoteToScenario: (newName, mutate) => branch(set, get, newName, mutate),

  deleteScenario: async (id) => {
    try {
      await deletePlan(id);
      const scenarios = await listPlans();
      set({ scenarios });
      const current = get().plan;
      if (!current || current.id !== id) return;
      if (scenarios[0]) {
        await activate(set, get, await loadPlanNamed(scenarios[0].id));
        return;
      }
      // That was the last one. Back to the welcome screen rather than
      // resurrecting a plan the user just deleted — deleting the last
      // scenario used to be refused outright (#103), which left anyone
      // handed the example household unable to get rid of it.
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
      get().cancelMonteCarlo();
      set({
        plan: null,
        projection: null,
        projecting: false,
        monteCarlo: null,
        monteCarloStale: false,
        error: null,
      });
    } catch (e) {
      set({ error: String(e) });
    }
  },

  refreshHousehold: async (request) => {
    const current = get().plan;
    if (!current) return;
    // A debounced edit still in flight is about the *pre*-refresh plan, and
    // would land after the refresh with the old start on it. Flush it first,
    // exactly as switching and duplicating do.
    await flushPendingSave(get);
    try {
      const refreshed = await refreshHouseholdApi({
        ...request,
        scenario_id: current.id,
      });
      set({ error: null });
      // `activate` re-fetches the household, so the as-of cue and the
      // Accounts pane's per-account dates land on the new ledger.
      await activate(set, get, refreshed);
    } catch (e) {
      // Deliberately not stored as `error`: the screen has the request the
      // user typed and is the right place to say what was refused, without
      // a banner over every other screen they navigate to.
      throw new Error(String(e));
    }
  },

  restoreSnapshot: async (timestamp) => {
    const current = get().plan;
    if (!current) return;
    // Flushes and cancels any pending debounced save first, so it can't
    // fire after the restore with a stale draft and clobber it.
    await flushPendingSave(get);
    try {
      const restored = await restoreSnapshotApi(current.id, timestamp);
      // The switcher is refreshed before activating, not after: restoring a
      // household restores its scenario *list* too, so one branched since
      // the snapshot is gone and one deleted since is back.
      set({ scenarios: await listPlans() });
      await activate(set, get, restored);
    } catch (e) {
      set({ error: String(e) });
    }
  },
}));
