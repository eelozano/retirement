import { usePlanStore } from "../../store/planStore";
import { Modal } from "./Modal";

// Asked when something is about to leave or replace the open plan and its
// edits can't be saved (#245). Closing it any other way — Escape, a click
// outside — means stay, the answer that loses nothing.
//
// Rendered beside the shell rather than inside it, so the question can be
// asked whatever the shell is showing.

export function UnsavedEditsDialog() {
  const prompt = usePlanStore((s) => s.unsavedPrompt);

  return (
    <Modal
      open={prompt !== null}
      onClose={() => prompt?.answer("stay")}
      title={prompt ? `Changes to “${prompt.planName}” can't be saved` : ""}
      actions={
        <div className="storage-actions">
          <button type="button" onClick={() => prompt?.answer("stay")}>
            Stay and fix it
          </button>
          <button type="button" onClick={() => prompt?.answer("discard")}>
            Discard changes
          </button>
        </div>
      }
    >
      {prompt && (
        <>
          <p role="alert" className="banner critical unsaved-reason">
            {prompt.reason}
          </p>
          <p className="storage-badge">
            To {prompt.action}, either stay and fix this first, or discard everything you
            changed in “{prompt.planName}” since it was last saved. Discarded changes
            can't be brought back.
          </p>
        </>
      )}
    </Modal>
  );
}
