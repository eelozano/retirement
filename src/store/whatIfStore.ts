import { create } from "zustand";
import {
  BASELINE,
  isBaseline,
  type WhatIfFit,
  type WhatIfOverrides,
} from "../lib/whatIf";
import { usePlanStore } from "./planStore";

// What the What-if screen keeps while the user is on another one (#306).
//
// A store of its own, in memory only. It imports no command, and nothing in it
// is part of a plan, so nothing here can reach `savePlan`: an edit to the plan
// store is on disk 300 ms later, and What-if must never save anything by
// itself. Quitting the app forgets it all.
//
// It holds the settings of one scenario, the open one. Answers worked out from
// them are not kept here: the screen works them out again, so what it shows is
// never older than the settings.

interface WhatIfState {
  overrides: WhatIfOverrides;
  /** The name typed for the scenario to save, or null for the suggested one. */
  name: string | null;
  showBand: boolean;
  /** `resultInputs` of the plan the knobs were last shown against. */
  basis: string | null;
  /** Set when that plan has changed under knobs off their rest position, and
   * says whether all of them could be kept. */
  drift: "kept" | "moved" | null;
  /** True while Save is writing. Here so that leaving the screen and coming
   * back doesn't offer it a second time. */
  saving: boolean;

  setOverrides: (next: (current: WhatIfOverrides) => WhatIfOverrides) => void;
  /** Says which plan the screen is showing, and the knobs as they fit it. */
  follow: (basis: string, fit: WhatIfFit) => void;
  save: (write: () => Promise<void>) => Promise<void>;
}

/** What another scenario starts with. */
const UNTOUCHED = {
  overrides: BASELINE,
  name: null,
  showBand: false,
  basis: null,
  drift: null,
};

export const useWhatIfStore = create<WhatIfState>((set, get) => ({
  ...UNTOUCHED,
  saving: false,

  setOverrides: (next) =>
    set((state) => ({ overrides: next(state.overrides), drift: null })),

  follow: (basis, fit) => {
    const was = get();
    if (was.basis === basis) return;
    const changedUnderThem = was.basis !== null && !isBaseline(was.overrides);
    set({
      basis,
      overrides: fit.overrides,
      // A knob pulled back stays said until one is moved by hand: a later change
      // that moves nothing has still not put it where it was.
      ...(changedUnderThem
        ? { drift: fit.moved || was.drift === "moved" ? "moved" : "kept" }
        : {}),
    });
  },

  save: async (write) => {
    set({ saving: true });
    try {
      await write();
    } finally {
      set({ saving: false });
    }
  },
}));

// Watched here and not by the screen, which may not be there when the scenario
// changes: switching away and back again has to reset too. A scenario's id
// names its household as well (#302), and a change of folder closes the plan
// first, so neither can pass another's settings on.
usePlanStore.subscribe((state, before) => {
  if (state.plan?.id !== before.plan?.id) useWhatIfStore.setState(UNTOUCHED);
});
