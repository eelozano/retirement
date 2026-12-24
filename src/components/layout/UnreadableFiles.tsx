import { useState } from "react";
import { listUnreadableFiles, type UnreadableFile } from "../../lib/api";
import { formatSnapshotTimestamp } from "../../lib/snapshotTime";
import { usePlanStore } from "../../store/planStore";
import { usePlansFolder } from "./IgnoredFilesNotice";

// Plan files that can't be read (#242): named one by one, each with its latest
// snapshot to put in its place. `LoadFailedScreen` lists them when nothing
// else could be opened, and the shell's notice when something could.

export function UnreadableFiles(props: { files: UnreadableFile[] }) {
  const restore = usePlanStore((s) => s.restoreUnreadableFile);
  const [restoring, setRestoring] = useState<string | null>(null);

  const handleRestore = async (file: string, snapshot: string) => {
    setRestoring(file);
    // The store reports a failure in `error`, which both places show.
    await restore(file, snapshot);
    setRestoring(null);
  };

  return (
    <>
      <ul className="unreadable-files">
        {props.files.map(({ file, reason, used, snapshot }) => (
          <li key={file}>
            <p>
              “{file}” can't be read: {reason}.
            </p>
            {used && (
              <p>
                The app opened “{used}” instead, which holds the same household and may be
                older. Changes you make are saved in “{used}”, and stay there once “{file}
                ” can be read again.
              </p>
            )}
            {!used && !snapshot && (
              <p>
                No snapshot was found for it. Snapshots are found by the file's name, so
                if it was renamed, give it its old name back.
              </p>
            )}
            {snapshot && (
              <button
                type="button"
                className="welcome-secondary"
                disabled={restoring !== null}
                onClick={() => void handleRestore(file, snapshot)}
              >
                {restoring === file
                  ? "Restoring…"
                  : `Restore the snapshot from ${formatSnapshotTimestamp(snapshot)}`}
              </button>
            )}
          </li>
        ))}
      </ul>
      {props.files.some((f) => f.snapshot) && (
        <p>
          Restoring brings back the balances and every scenario as they were at that time.
          The damaged file is kept, in the .trash folder inside the plans folder.
        </p>
      )}
    </>
  );
}

/** Says which plan files were left out when the others opened. */
export function UnreadableFilesNotice() {
  const files = usePlansFolder(listUnreadableFiles);
  if (files.length === 0) return null;

  return (
    <div role="status" className="banner notice">
      <p>Some files in the plans folder couldn't be opened. They are still there.</p>
      <UnreadableFiles files={files} />
    </div>
  );
}
