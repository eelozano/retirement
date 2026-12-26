import { useState } from "react";
import { listUnreadableFiles, type UnreadableFile } from "../../lib/api";
import { formatSnapshotTimestamp } from "../../lib/snapshotTime";
import { usePlanStore } from "../../store/planStore";
import { usePlansFolder } from "./IgnoredFilesNotice";
import { useFocusReturn } from "./useFocusReturn";

// Plan files that can't be opened (#242): named one by one, and each damaged
// one with its latest snapshot to put in its place. `LoadFailedScreen` lists
// them when nothing else could be opened, and the shell's notice when
// something could.

/** What is wrong with a file, and what to do about it when that isn't
 * restoring it. */
function Problem({ file, problem, reason, used, old_name, snapshot }: UnreadableFile) {
  if (problem === "newer_version") {
    return (
      <p>
        “{file}” was saved by a newer version of the app. Nothing is wrong with it: update
        the app to open it.
      </p>
    );
  }
  if (problem === "no_access") {
    return (
      <p>
        “{file}” couldn't be read, which doesn't mean it is damaged: {reason}. Try again
        in a moment. If it still can't be read, check in Finder that you have permission
        to.
      </p>
    );
  }
  return (
    <>
      <p>
        “{file}” is damaged: {reason}.
      </p>
      {!used && !snapshot && (
        <p>
          {old_name
            ? `It was called “${old_name}” before it was renamed. Snapshots are found by the file's name, so give it that name back to look for them.`
            : "No snapshot was found for it. Snapshots are found by the file's name, so if you renamed it, give it its old name back, unless another file has that name now."}
        </p>
      )}
    </>
  );
}

export function UnreadableFiles(props: { files: UnreadableFile[] }) {
  const restore = usePlanStore((s) => s.restoreUnreadableFile);
  const [restoring, setRestoring] = useState<string | null>(null);
  const rememberFocus = useFocusReturn(restoring !== null);

  const handleRestore = async (file: string, snapshot: string) => {
    rememberFocus();
    setRestoring(file);
    // The store reports a failure in `error`, which both places show.
    await restore(file, snapshot);
    setRestoring(null);
  };

  return (
    <>
      <ul className="unreadable-files">
        {props.files.map((unreadable) => {
          const { file, used, snapshot } = unreadable;
          return (
            <li key={file}>
              <Problem {...unreadable} />
              {used && (
                <p>
                  The app opened “{used}” instead, which holds the same household and may
                  be older. Changes you make are saved in “{used}”, and stay there once “
                  {file}” can be opened again.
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
          );
        })}
      </ul>
      {props.files.some((f) => f.snapshot) && (
        <p>
          Restoring brings back the balances and every scenario as they were at that time.
          The damaged file is kept in the .trash folder inside the plans folder. So is its
          .bak, the save before the last, if there is one. It may be newer than the
          snapshot.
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
