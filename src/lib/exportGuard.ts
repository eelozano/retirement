import type { Projection } from "../types/generated/Projection";

// Whether the figures on screen may be written to a file: the projection CSV,
// the printable report and the History ledger. Each is made from the
// projection, which is out of step with the plan while a recalculation runs
// (the previous figures stay up until the new ones land) and after one that
// failed. A save that was refused is not a reason to block: the figures are
// still the plan's (#275).

export interface ExportState {
  projection: Projection | null;
  projecting: boolean;
  projectionError: string | null;
}

export const NOT_PROJECTED =
  "This scenario can't be projected, so there is nothing to export.";
export const RECALCULATING =
  "The figures are being recalculated. Export is available once they are up to date.";
export const NO_FIGURES = "There are no figures to export yet.";

/** Why the figures can't be written to a file right now, or null if they can. */
export function exportBlock(state: ExportState): string | null {
  if (state.projectionError !== null) return NOT_PROJECTED;
  if (state.projecting) return RECALCULATING;
  if (state.projection === null) return NO_FIGURES;
  return null;
}

export const REPLAYING =
  "This start year is being recalculated. Export is available once it is up to date.";
export const REPLAY_FAILED =
  "This start year couldn't be replayed, so there is nothing to export.";

/** Why a start year's ledger can't be written: its replay is running again, or
 * the last one failed. The figures held meanwhile are the previous replay's
 * (#275). */
export function replayBlock(replay: {
  loading: boolean;
  error: string | null;
}): string | null {
  if (replay.error !== null) return REPLAY_FAILED;
  if (replay.loading) return REPLAYING;
  return null;
}
