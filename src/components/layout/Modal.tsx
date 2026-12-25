import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";

// Native <dialog> + showModal(), not a hand-rolled div backdrop.
//
// The previous implementation was a `.modal-backdrop` div with an onClick.
// It had a reachable Close button, but Escape did nothing, focus was never
// moved into the dialog or restored on close, and Tab walked straight out
// into the page behind it — which stayed fully interactive. showModal() gives
// all four behaviors, plus role="dialog"/aria-modal and the ::backdrop
// pseudo-element, from the platform.

export const Modal = forwardRef<
  HTMLDialogElement,
  {
    open: boolean;
    onClose: () => void;
    title: string;
    children: React.ReactNode;
    /** "lg" for content that outgrows the small settings-panel width — a
     * report full of charts and a year table, not a form. */
    size?: "sm" | "lg";
    /** What the closing button says: "Cancel" where `actions` holds the
     * thing being confirmed. */
    closeLabel?: string;
    /** Buttons after the closing one, which therefore keeps the focus
     * showModal() gives the first button: Enter closes rather than acts. */
    actions?: React.ReactNode;
  }
>(function Modal(props, forwardedRef) {
  const ref = useRef<HTMLDialogElement>(null);
  useImperativeHandle(forwardedRef, () => ref.current as HTMLDialogElement);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    // showModal() on an already-open dialog throws, hence the guards.
    if (props.open && !dialog.open) dialog.showModal();
    if (!props.open && dialog.open) dialog.close();
  }, [props.open]);

  // Where the last press began, on the backdrop or not. A click on the
  // backdrop closes the dialog only when the press began there too: a drag
  // that starts on a number and ends outside the dialog (selecting text)
  // reaches the dialog as a click, and must not throw away the edits (#280).
  const pressedOutside = useRef(false);
  const outside = (e: React.MouseEvent) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return false;
    return (
      e.clientX < box.left ||
      e.clientX > box.right ||
      e.clientY < box.top ||
      e.clientY > box.bottom
    );
  };

  const close = (
    <button type="button" className="modal-close" onClick={props.onClose}>
      {props.closeLabel ?? "Close"}
    </button>
  );

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: showModal() handles Escape natively; a key handler on the backdrop would be dead code
    <dialog
      ref={ref}
      className={`modal ${props.size === "lg" ? "modal-lg" : ""}`}
      aria-label={props.title}
      // Fires for Escape too, so React state stays in sync with the platform
      // closing the dialog out from under it.
      onClose={props.onClose}
      // A click landing on the dialog element itself came from ::backdrop —
      // clicks on the content hit a child and stop here.
      onMouseDown={(e) => {
        pressedOutside.current = outside(e);
      }}
      onClick={(e) => {
        const releasedOutside = outside(e);
        if (e.target === ref.current && pressedOutside.current && releasedOutside) {
          props.onClose();
        }
        pressedOutside.current = false;
      }}
    >
      <div className="modal-body">
        <h2>{props.title}</h2>
        {props.children}
        {props.actions ? (
          <div className="modal-actions">
            {close}
            {props.actions}
          </div>
        ) : (
          close
        )}
      </div>
    </dialog>
  );
});
