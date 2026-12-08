import { fireEvent } from "@testing-library/react";

export function dragTrackerCard(openButton: HTMLElement, lane: HTMLElement) {
  const grip = openButton.closest("li")?.querySelector<HTMLElement>(".tracker-grip");
  if (!grip) throw new Error("This application has no drag grip.");
  const previous = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => lane });
  try {
    for (const type of ["pointerdown", "pointermove", "pointerup"]) {
      const event = new MouseEvent(type, { bubbles: true, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: type === "pointerdown" ? 100 : 180, clientY: 50 });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
      fireEvent(grip, event);
    }
  } finally {
    if (previous) Object.defineProperty(document, "elementFromPoint", previous);
    else Reflect.deleteProperty(document, "elementFromPoint");
  }
}
