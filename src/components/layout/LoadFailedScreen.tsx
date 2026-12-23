import { type LoadFailure, usePlanStore } from "../../store/planStore";

// What the app opens on when it could not read the plans at all (#246): an
// unreadable settings file, or a plans folder it can't look into. Not the
// welcome screen, which tells someone with plans that they have none, and
// offers to start again.

export function LoadFailedScreen(props: {
  failure: LoadFailure;
  onOpenSettings: () => void;
}) {
  const init = usePlanStore((s) => s.init);
  // Something else that has to be said, such as an edit that was lost.
  const error = usePlanStore((s) => s.error);

  return (
    <main className="page welcome">
      <div className="welcome-inner">
        <header className="welcome-header">
          <h1>Your plans couldn't be opened</h1>
          <p className="welcome-lede">
            The app couldn't read them, which doesn't mean they are gone.
          </p>
        </header>

        <p role="alert" className="banner critical">
          {props.failure.reason}
        </p>
        {error && (
          <p role="alert" className="banner critical">
            {error}
          </p>
        )}

        <div className="welcome-actions">
          <button
            type="button"
            className="welcome-secondary"
            onClick={props.onOpenSettings}
          >
            Open Settings
          </button>
          <button type="button" className="welcome-primary" onClick={() => void init()}>
            Try again
          </button>
        </div>
      </div>
    </main>
  );
}
