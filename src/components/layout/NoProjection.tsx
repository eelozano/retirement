import { usePlanStore } from "../../store/planStore";

// What stands in for a screen's figures when the open plan has none (#246).
//
// `Dashboard` decides which destinations need a projection and puts this in
// their place, so no screen has to know. The reason itself is in the shell's
// banner, which stays in sight on the screens where it can be put right.

export function NoProjection(props: { onOpenInputs: () => void }) {
  const name = usePlanStore((s) => s.plan?.name);
  const failed = usePlanStore((s) => s.projectionError !== null);

  if (!failed) {
    return (
      <main className="charts">
        <p className="empty-state empty-state-late">Projecting…</p>
      </main>
    );
  }
  return (
    <main className="charts">
      <section className="card no-projection" aria-label="No figures">
        <h2>No figures to show for “{name}”</h2>
        <p>
          The message above says why this scenario can't be projected. Fix it in Inputs
          and the figures will appear here, or switch to another scenario.
        </p>
        <button type="button" className="welcome-primary" onClick={props.onOpenInputs}>
          Open Inputs
        </button>
      </section>
    </main>
  );
}
