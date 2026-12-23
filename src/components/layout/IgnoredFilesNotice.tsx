import { useEffect, useState } from "react";
import { type IgnoredFile, listIgnoredFiles } from "../../lib/api";
import { usePlanStore } from "../../store/planStore";

/** The household files the app is reading past (#241). Read again whenever
 * the scenarios or the open one change, and when the window is returned to:
 * a file is duplicated in Finder, with the app already open. */
export function useIgnoredFiles(): IgnoredFile[] {
  const scenarios = usePlanStore((s) => s.scenarios);
  const planId = usePlanStore((s) => s.plan?.id);
  const [files, setFiles] = useState<IgnoredFile[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: neither is read here, but a change to either is when to look again
  useEffect(() => {
    let current = true;
    const read = async () => {
      try {
        const found = await listIgnoredFiles();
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
  }, [scenarios, planId]);

  return files;
}

/** Names each file in the plans folder that the app is not using, so that a
 * copy is never passed over without a word. */
export function IgnoredFilesNotice() {
  const files = useIgnoredFiles();
  if (files.length === 0) return null;

  return (
    <div role="status" className="banner notice">
      {files.map(({ file, used }) => (
        <p key={file}>
          Not using “{file}” in the plans folder: it holds the same household as “{used}”,
          which is the file the app reads and saves.
        </p>
      ))}
      <p>To clear this message, move the extra file out of the plans folder.</p>
    </div>
  );
}
