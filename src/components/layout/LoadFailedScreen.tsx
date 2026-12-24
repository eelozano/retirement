import { type LoadFailure, usePlanStore } from "../../store/planStore";
import { UnreadableFiles } from "./UnreadableFiles";

// What the app opens on when it could not read the plans at all: an
// unreadable settings file or a plans folder it can't look into (#246), a
// folder that has gone missing, or one where no plan file can be read (#242).
// Not the welcome screen, which tells someone with plans that they have none,
// and offers to start again.

export function LoadFailedScreen(props: {
  failure: LoadFailure;
  onOpenSettings: () => void;
}) {
  const init = usePlanStore((s) => s.init);
  // Something else that has to be said, such as an edit that was lost.
  const error = usePlanStore((s) => s.error);
  const { reason, files, missingFolder } = props.failure;

  return (
    <main className="page welcome">
      <div className="welcome-inner">
        <header className="welcome-header">
          <h1>
            {missingFolder
              ? "Your plans folder is missing"
              : "Your plans couldn't be opened"}
          </h1>
          <p className="welcome-lede">
            {missingFolder
              ? "Connect the drive or put the folder back, then try again. If it was moved or renamed, choose where it is now in Settings."
              : "The app couldn't read them, which doesn't mean they are gone."}
          </p>
        </header>

        <p role="alert" className="banner critical">
          {reason}
        </p>
        {error && (
          <p role="alert" className="banner critical">
            {error}
          </p>
        )}

        {files.length > 0 && (
          <section className="card welcome-card" aria-labelledby="unreadable-files">
            <h2 id="unreadable-files">Files that can't be opened</h2>
            <UnreadableFiles files={files} />
          </section>
        )}

        <div className="welcome-actions">
          <button
            type="button"
            className="welcome-secondary"
            onClick={props.onOpenSettings}
          >
            {missingFolder ? "Choose a folder in Settings" : "Open Settings"}
          </button>
          <button type="button" className="welcome-primary" onClick={() => void init()}>
            Try again
          </button>
        </div>
      </div>
    </main>
  );
}
