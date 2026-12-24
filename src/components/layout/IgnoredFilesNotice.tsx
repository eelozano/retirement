import { useEffect, useState } from "react";
import { type IgnoredFile, listIgnoredFiles } from "../../lib/api";
import { usePlanStore } from "../../store/planStore";

/** The household files the app is reading past (#241). */
export function useIgnoredFiles(): IgnoredFile[] {
  return usePlansFolder(listIgnoredFiles);
}

/** What `list` says about the files in the plans folder. Asked again whenever
 * the scenarios or the open one change, and when the window is returned to:
 * a file is duplicated or damaged outside the app, with it already open. */
export function usePlansFolder<T>(list: () => Promise<T[]>): T[] {
  const scenarios = usePlanStore((s) => s.scenarios);
  const planId = usePlanStore((s) => s.plan?.id);
  const [files, setFiles] = useState<T[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: neither is read here, but a change to either is when to look again
  useEffect(() => {
    let current = true;
    const read = async () => {
      try {
        const found = await list();
        if (current) setFiles(found ?? []);
      } catch {
        // The same folder is read for the plans, which reports the failure.
      }
    };
    void read();
    window.addEventListener("focus", read);
    return () => {
      current = false;
      window.removeEventListener("focus", read);
    };
  }, [list, scenarios, planId]);

  return files;
}

/** Names each file in the plans folder that the app is not using, so that a
 * copy is never passed over without a word. */
export function IgnoredFilesNotice() {
  const files = useIgnoredFiles();
  if (files.length === 0) return null;

  return (
    <div role="status" className="banner notice">
      {files.map(({ file, used, newer }) => (
        <p key={file}>
          Not using “{file}” in the plans folder: it holds the same household as “{used}”,
          which is the file the app reads and saves.
          {newer &&
            ` “${file}” was changed more recently, so it may hold newer balances. To use it instead, quit the app, move “${used}” out of the plans folder, and open the app again.`}
        </p>
      ))}
      <p>
        {files.some((f) => f.newer)
          ? "To clear this message, move the file you don't need out of the plans folder."
          : "To clear this message, move the extra file out of the plans folder."}
      </p>
    </div>
  );
}
