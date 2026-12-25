import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Modal } from "./Modal";

// The dialog's box on screen, and points inside and outside it. jsdom has
// no layout, so the rectangle is given rather than measured.
const BOX = { left: 100, top: 100, right: 500, bottom: 400 } as DOMRect;
const INSIDE = { clientX: 200, clientY: 200 };
const OUTSIDE = { clientX: 20, clientY: 20 };

function setup() {
  const onClose = vi.fn();
  const { container } = render(
    <Modal open onClose={onClose} title="Tax figures">
      <input aria-label="Standard deduction" />
    </Modal>,
  );
  const dialog = container.querySelector("dialog") as HTMLDialogElement;
  vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue(BOX);
  return { onClose, dialog };
}

describe("Modal closing from the backdrop (#280)", () => {
  it("closes on a plain click outside the dialog", () => {
    const { onClose, dialog } = setup();
    fireEvent.mouseDown(dialog, OUTSIDE);
    fireEvent.click(dialog, OUTSIDE);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open when the press starts inside and the release lands outside", () => {
    // Selecting a number by dragging out of the dialog: the browser reports
    // the release as a click on the dialog itself.
    const { onClose, dialog } = setup();
    fireEvent.mouseDown(screen.getByLabelText("Standard deduction"), INSIDE);
    fireEvent.click(dialog, OUTSIDE);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open when the press starts outside and the release lands inside", () => {
    const { onClose, dialog } = setup();
    fireEvent.mouseDown(dialog, OUTSIDE);
    fireEvent.click(dialog, INSIDE);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not close on a click inside the dialog", async () => {
    const { onClose } = setup();
    await userEvent.click(screen.getByLabelText("Standard deduction"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still closes on Escape, which the platform reports as close", () => {
    const { onClose, dialog } = setup();
    fireEvent(dialog, new Event("close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("still closes from its close button", async () => {
    const { onClose } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
