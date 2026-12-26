import { useCallback, useEffect, useRef } from "react";

/** On nothing, or still on a button of a dialog that has just closed: the
 * browser only moves it off there when it next draws. */
function focusIsLost(): boolean {
  const active = document.activeElement;
  return (
    !active || active === document.body || active.closest("dialog:not([open])") !== null
  );
}

/**
 * Puts keyboard focus back on the button that started something, once `busy`
 * is over.
 *
 * A button that is off while its work runs loses focus the moment it goes off,
 * and a dialog asked meanwhile can't hand focus back to it: closing the
 * unsaved-edits question left the keyboard at the top of the window.
 *
 * Returns what to call as the button is pressed, before anything turns it off.
 * Focus that has gone somewhere else by then stays there.
 */
export function useFocusReturn(busy: boolean): () => void {
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    if (busy) return;
    const button = opener.current;
    opener.current = null;
    if (focusIsLost() && button instanceof HTMLElement && button.isConnected)
      button.focus();
  }, [busy]);

  return useCallback(() => {
    opener.current = document.activeElement;
  }, []);
}
