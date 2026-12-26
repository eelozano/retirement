import type { ReactNode } from "react";
import type { MonteCarloBatch } from "../../store/useMonteCarloBatch";

// The end of the row above a comparison chart, on What-if and in the scenario
// comparison: the path count and Cancel while a batch runs, Run while it is the
// user's move, and otherwise nothing.

interface Props {
  batch: Pick<MonteCarloBatch, "progress" | "cancel" | "waiting">;
  /** Whether to offer Run when no batch is running. */
  offerRun: boolean;
  /** What stands beside Run, saying how much it would run. */
  note: ReactNode;
  onRun: () => void;
}

export function MonteCarloRunControl({ batch, offerRun, note, onRun }: Props) {
  // The two returns have the same shape on purpose: React then keeps the one
  // button as Run turns into Cancel, and keyboard focus stays on it.
  if (batch.progress) {
    return (
      <span className="compare-run">
        <span
          role="progressbar"
          aria-label="Monte Carlo progress"
          aria-valuenow={batch.progress.completed}
          aria-valuemin={0}
          aria-valuemax={batch.progress.total}
        >
          {batch.progress.completed.toLocaleString()} of{" "}
          {batch.progress.total.toLocaleString()} paths
        </span>
        <button type="button" className="tile-button" onClick={batch.cancel}>
          Cancel
        </button>
      </span>
    );
  }
  if (!offerRun) return null;
  return (
    <span className="compare-run">
      <span>{note}</span>
      <button
        type="button"
        className="tile-button"
        disabled={batch.waiting}
        onClick={onRun}
      >
        Run
      </button>
    </span>
  );
}
