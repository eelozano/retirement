import { useEffect, useState } from "react";
import {
  chooseStorageDir,
  exportPlans,
  getStorageInfo,
  getTaxFigures,
  listSnapshots,
  revealStorageDir,
  type StorageChange,
  type StorageInfo,
  type TaxFiguresState,
} from "../../lib/api";
import { formatSnapshotTimestamp } from "../../lib/snapshotTime";
import { usePlanStore } from "../../store/planStore";
import { Modal } from "./Modal";
import { TaxFiguresEditor } from "./TaxFiguresEditor";

interface StorageSettingsProps {
  open: boolean;
  onClose: () => void;
  /** What the last change of folder did. Held by the shell, because the
   * change reloads everything and this window with it. */
  locationNotice: string | null;
  onLocationNotice: (notice: string | null) => void;
}

/** The offered path counts, and roughly what each costs.
 *
 * Presets rather than a free number: the meaningful axis is "how much
 * precision do you want", not an arbitrary integer, and each step here
 * meaningfully narrows the margin on the success rate.
 *
 * The timings are medians measured in release against the seed plan on an
 * Apple-silicon laptop. They are not exactly proportional to the path count,
 * so don't re-derive them from a per-path figure — and they will differ on other
 * machines, hence "approximately" wherever they are shown. The ceiling
 * matches `MAX_MONTE_CARLO_PATHS` in `src-tauri/src/settings.rs`, which
 * clamps regardless of what is sent. */
const PATH_PRESETS: { paths: number; label: string; cost: string }[] = [
  { paths: 1_000, label: "1,000", cost: "~40 ms" },
  { paths: 5_000, label: "5,000", cost: "~180 ms" },
  { paths: 10_000, label: "10,000", cost: "~380 ms" },
  { paths: 25_000, label: "25,000", cost: "~900 ms" },
  { paths: 50_000, label: "50,000", cost: "~1.8 s" },
  { paths: 100_000, label: "100,000", cost: "~3.3 s" },
];

/** What to say once the folder has changed, given the one just left, whether
 * the plans in the new one opened, and whether there were any in the old. */
function locationNotice(
  change: StorageChange,
  left: StorageInfo,
  opened: boolean,
  hadPlans: boolean,
): string {
  switch (change) {
    case "unchanged":
      return "That is the folder already in use, so nothing changed.";
    case "copied":
      return `Your plans were copied here, and edits are now saved only here. The copies in ${left.effective_dir} stay as they were.`;
    case "nothing_to_copy":
      return left.missing
        ? `This folder has no plans, and none could be copied, because ${left.effective_dir} is missing. If that folder comes back, choose it here to open its plans.`
        : "This folder has no plans, and there were none to copy.";
    case "opened_existing":
    case "opened_without_tax_figures": {
      const sentences = [
        opened
          ? "This folder already had plans, so the app opened those and copied nothing. Edits are now saved here, so if this is a backup, it will change as you work."
          : "This folder already had plans, but they couldn't be opened. Nothing was copied.",
        change === "opened_existing"
          ? "The tax figures now come from this folder too."
          : "It had no tax figures the app can use, so the built-in ones now apply.",
      ];
      if (hadPlans && !left.missing) {
        sentences.push(`The plans you were using are still in ${left.effective_dir}.`);
      }
      return sentences.join(" ");
    }
  }
}

export function StorageSettings({
  open,
  onClose,
  locationNotice: notice,
  onLocationNotice,
}: StorageSettingsProps) {
  const plan = usePlanStore((s) => s.plan);
  const loadFailed = usePlanStore((s) => s.loadFailure !== null);
  const restoreSnapshot = usePlanStore((s) => s.restoreSnapshot);
  const changeStorageDir = usePlanStore((s) => s.changeStorageDir);
  const monteCarloPaths = usePlanStore((s) => s.monteCarloPaths);
  const monteCarloLimits = usePlanStore((s) => s.monteCarloLimits);
  const setMonteCarloPaths = usePlanStore((s) => s.setMonteCarloPaths);

  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [taxFigures, setTaxFigures] = useState<TaxFiguresState | null>(null);
  const [editingTaxFigures, setEditingTaxFigures] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [snapshots, setSnapshots] = useState<string[]>([]);
  const [restoring, setRestoring] = useState<string | null>(null);

  const [exporting, setExporting] = useState(false);
  const [exportedTo, setExportedTo] = useState<string | null>(null);

  const [savingPaths, setSavingPaths] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    getStorageInfo()
      .then(setInfo)
      .catch((e) => setError(String(e)));
    // Re-read on every open: the file is edited outside the app, and this is
    // where a hand edit that could not be used is reported.
    getTaxFigures()
      .then(setTaxFigures)
      .catch((e) => setError(String(e)));
  }, [open]);

  useEffect(() => {
    if (!open || !plan) return;
    listSnapshots(plan.id)
      .then(setSnapshots)
      .catch((e) => setError(String(e)));
  }, [open, plan]);

  const handleChangeLocation = async () => {
    if (!info) return;
    setBusy(true);
    setError(null);
    onLocationNotice(null);
    try {
      const picked = await chooseStorageDir();
      if (picked) {
        const change = await changeStorageDir(picked);
        // Unless it was the same folder, this window has been reloaded by
        // now and has read the new location itself.
        const opened = usePlanStore.getState().loadFailure === null;
        if (change) onLocationNotice(locationNotice(change, info, opened, !noPlans));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleReveal = async () => {
    setError(null);
    try {
      await revealStorageDir();
    } catch (e) {
      setError(String(e));
    }
  };

  const handleRestore = async (timestamp: string) => {
    if (!plan) return;
    setRestoring(timestamp);
    setError(null);
    try {
      await restoreSnapshot(timestamp);
      setSnapshots(await listSnapshots(plan.id));
    } catch (e) {
      setError(String(e));
    } finally {
      setRestoring(null);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    setError(null);
    setExportedTo(null);
    try {
      const dest = await exportPlans();
      if (dest) setExportedTo(dest);
    } catch (e) {
      setError(String(e));
    } finally {
      setExporting(false);
    }
  };

  const handleChangePaths = async (paths: number) => {
    if (paths === monteCarloPaths) return;
    setSavingPaths(true);
    setError(null);
    try {
      // Through the store, not the API directly: it persists the choice and
      // starts a Monte Carlo run, so the headline behind this modal updates.
      // Resolves once saved; the run itself reports progress on the tile.
      await setMonteCarloPaths(paths);
    } catch (e) {
      setError(String(e));
    } finally {
      setSavingPaths(false);
    }
  };

  const handleEditorClosed = () => {
    setEditingTaxFigures(false);
    // A save changes the year and clears any error shown here.
    getTaxFigures()
      .then(setTaxFigures)
      .catch((e) => setError(String(e)));
  };

  // What has not been read yet, or will not be: with the plans unreadable
  // (#246), some of this is too, and the error above says why.
  const waiting = loadFailed ? "Not available until your plans open." : "Loading…";
  // This window only shows once the app has finished looking for plans.
  const noPlans = !plan && !loadFailed;

  return (
    <>
      <Modal open={open} onClose={onClose} title="Settings">
        {error && (
          <p role="alert" className="banner critical">
            {error}
          </p>
        )}
        <h3>Plan storage</h3>
        {info ? (
          <>
            <p className="storage-path">{info.effective_dir}</p>
            <p className="storage-badge">
              {info.is_default ? "Default location" : "Custom location"}
            </p>
            {notice && (
              <p role="status" className="storage-badge">
                {notice}
              </p>
            )}
            <p className="storage-badge">
              {info.missing
                ? "This folder isn't there now, so there is nothing to copy from it. Choose the folder your plans are in, or an empty one to start over."
                : "A folder that already has plans, such as a backup, is opened as it is: nothing is copied into it, and your edits are saved there. Otherwise your plans are copied there. Either way this folder keeps its files, so moving back to it later shows the plans as you left them here, without any changes made since."}
            </p>
            <div className="storage-actions">
              <button type="button" onClick={handleChangeLocation} disabled={busy}>
                Change location…
              </button>
              <button type="button" onClick={handleReveal} disabled={info.missing}>
                Reveal in Finder
              </button>
            </div>
          </>
        ) : (
          <p className="storage-badge">{waiting}</p>
        )}

        <h3>Tax figures</h3>
        {taxFigures ? (
          <>
            <p className="storage-badge">
              Every plan uses the {taxFigures.figures.tax_year} federal tax brackets,
              standard deduction and contribution limits in this file. Update them here or
              in the file when the IRS publishes a new year — each fall, and each spring
              for the HSA limits. A change applies at the next recalculation; delete the
              file to go back to the built-in figures.
            </p>
            <p className="storage-path">{taxFigures.path}</p>
            {taxFigures.error && (
              <p role="alert" className="banner critical">
                The file could not be used, so the built-in {taxFigures.figures.tax_year}{" "}
                figures are in force: {taxFigures.error}
              </p>
            )}
            <div className="storage-actions">
              <button type="button" onClick={() => setEditingTaxFigures(true)}>
                Edit figures…
              </button>
            </div>
          </>
        ) : (
          <p className="storage-badge">{waiting}</p>
        )}

        <h3>Simulation</h3>
        <p className="storage-badge">
          How many randomised paths each projection is tested against. More paths narrow
          the margin on the probability of success; they also take longer to run.
        </p>
        {/* A segmented control, like the dollar-basis toggle: these are mutually
          exclusive settings of one value, not four separate actions. */}
        <fieldset className="segmented">
          <legend className="visually-hidden">Monte Carlo paths</legend>
          {PATH_PRESETS.map((preset) => (
            <button
              key={preset.paths}
              type="button"
              aria-pressed={monteCarloPaths === preset.paths}
              disabled={savingPaths || monteCarloPaths === null}
              onClick={() => handleChangePaths(preset.paths)}
            >
              {preset.label}
            </button>
          ))}
        </fieldset>
        <p className="storage-badge">
          {savingPaths
            ? "Saving…"
            : monteCarloPaths === null
              ? waiting
              : `${PATH_PRESETS.find((p) => p.paths === monteCarloPaths)?.cost ?? "—"} per run, approximately.`}
        </p>
        {monteCarloLimits && (
          <p className="storage-badge">
            Up to {monteCarloLimits.auto_run_max_paths.toLocaleString()} paths, the
            simulation re-runs after every edit. Above that it runs on demand: an edit
            marks the last result as stale, and you run it from the Plan screen when
            ready.
          </p>
        )}

        <h3>Snapshot history</h3>
        {/* A snapshot is of the whole household — its balances and every one of
          its scenarios — because that is what one file holds since #109.
          Restoring one therefore brings all of them back as they were, and a
          scenario branched after the snapshot goes away again. Said here
          because it is a change from the per-plan restore this used to be. */}
        <p className="storage-badge">
          A snapshot covers the whole household: the balances and every scenario as they
          were at that moment. Restoring one brings all of them back — and, like every
          restore, snapshots the current state first, so it is itself undoable.
        </p>
        {plan && snapshots.length > 0 ? (
          <ul className="scenario-list">
            {snapshots.map((timestamp) => (
              <li key={timestamp}>
                <span className="scenario-name">
                  {formatSnapshotTimestamp(timestamp)}
                </span>
                <button
                  type="button"
                  disabled={restoring !== null}
                  onClick={() => handleRestore(timestamp)}
                >
                  {restoring === timestamp ? "Restoring…" : "Restore"}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="storage-badge">
            {plan
              ? "No snapshots of this household yet — one is captured the first time you edit any of its scenarios each session."
              : noPlans
                ? "There are no plans yet."
                : waiting}
          </p>
        )}

        <h3>Export</h3>
        <p className="storage-badge">
          Write a timestamped copy of every plan, with the tax figures, to a folder of
          your choice — an external drive or your own sync folder. To restore it, choose
          the backup under Change location…, or a copy of it if you want to keep the
          backup as it is.
        </p>
        <div className="storage-actions">
          <button
            type="button"
            onClick={handleExport}
            disabled={exporting || noPlans || info?.missing}
          >
            {exporting ? "Exporting…" : "Export all plans…"}
          </button>
        </div>
        {exportedTo && <p className="storage-badge">Exported to {exportedTo}</p>}
      </Modal>
      {/* A sibling, not a child: its own <dialog>, stacked over this one. */}
      <TaxFiguresEditor open={editingTaxFigures} onClose={handleEditorClosed} />
    </>
  );
}
