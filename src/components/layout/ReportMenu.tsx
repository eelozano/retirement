import { useState } from "react";
import { exportTextFile } from "../../lib/api";
import { buildProjectionCsv, projectionCsvFilename } from "../../lib/csvExport";
import { exportBlock, NO_FIGURES } from "../../lib/exportGuard";
import { usePlanStore } from "../../store/planStore";
import { Modal } from "./Modal";

// Entry point for both of #68's deliverables — a CSV escape hatch for
// spreadsheet work, and the full printable report — behind one rail button
// rather than two, since they share the same "get the projection out of the
// app" intent and the CSV is one click either way.

export function ReportMenu(props: {
  open: boolean;
  onClose: () => void;
  onOpenReport: () => void;
}) {
  const plan = usePlanStore((s) => s.plan);
  // Why the figures can't be exported right now, or null. Read from the store
  // again when the file is made, too: the menu may be drawn from older figures.
  const blocked = usePlanStore((s) => exportBlock(s));

  const [exporting, setExporting] = useState(false);
  const [exportedTo, setExportedTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleExportCsv = async () => {
    const now = usePlanStore.getState();
    const reason = exportBlock(now);
    if (reason || !now.plan || !now.projection) {
      setError(reason ?? NO_FIGURES);
      return;
    }
    setExporting(true);
    setError(null);
    setExportedTo(null);
    try {
      const csv = buildProjectionCsv(now.plan, now.projection, now.realDollars);
      const name = projectionCsvFilename(now.plan, now.realDollars);
      const dest = await exportTextFile(name, csv);
      if (dest) setExportedTo(dest);
    } catch (e) {
      setError(String(e));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Modal open={props.open} onClose={props.onClose} title="Report & export">
      {error && (
        <p role="alert" className="banner critical">
          {error}
        </p>
      )}
      <p className="storage-badge">
        Get this projection's numbers out of the app — as a spreadsheet, or as a printable
        document with the assumptions and charts behind them.
      </p>
      {plan && blocked && <p className="storage-badge">{blocked}</p>}
      <div className="storage-actions">
        <button
          type="button"
          onClick={handleExportCsv}
          disabled={exporting || !plan || blocked !== null}
        >
          {exporting ? "Exporting…" : "Export CSV…"}
        </button>
        <button
          type="button"
          onClick={props.onOpenReport}
          disabled={!plan || blocked !== null}
        >
          Open printable report
        </button>
      </div>
      {exportedTo && <p className="storage-badge">Exported to {exportedTo}</p>}
    </Modal>
  );
}
