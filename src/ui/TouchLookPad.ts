import { UI_CONFIG } from "../config/uiConfig";
/**
 * Right-hand touch area: dragging anywhere in it rotates the camera. Unlike the
 * joystick there is no visible widget, the whole right half acts as a look pad.
 */
export class TouchLookPad {
  private readonly zone: HTMLDivElement;
  private pointerId: number | null = null;
  private lastX = 0;
  private lastY = 0;

  public onLook: ((dx: number, dy: number) => void) | null = null;

  constructor(parent: HTMLElement) {
    const classes = UI_CONFIG.classes;
    this.zone = document.createElement("div");
    this.zone.className = `${classes.lookZone} ${classes.hidden}`;
    parent.appendChild(this.zone);

    this.zone.addEventListener("pointerdown", this.handlePointerDownBound);
    this.zone.addEventListener("pointermove", this.handlePointerMoveBound);
    this.zone.addEventListener("pointerup", this.handlePointerUpBound);
    this.zone.addEventListener("pointercancel", this.handlePointerUpBound);
    this.zone.addEventListener("lostpointercapture", this.handlePointerUpBound);
  }

  private readonly handlePointerDownBound = (e: PointerEvent): void => {
    if (this.pointerId !== null) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    this.pointerId = e.pointerId;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    try {
      this.zone.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already gone (synthetic or cancelled touch); drag still works.
    }
    e.preventDefault();
  };

  private readonly handlePointerMoveBound = (e: PointerEvent): void => {
    if (this.pointerId !== e.pointerId) return;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    if (dx !== 0 || dy !== 0) this.onLook?.(dx, dy);
    e.preventDefault();
  };

  private readonly handlePointerUpBound = (e: PointerEvent): void => {
    if (this.pointerId !== e.pointerId) return;
    this.pointerId = null;
  };

  public setVisible(visible: boolean): void {
    this.zone.classList.toggle(UI_CONFIG.classes.hidden, !visible);
    if (!visible) this.pointerId = null;
  }

  public dispose(): void {
    this.zone.removeEventListener("pointerdown", this.handlePointerDownBound);
    this.zone.removeEventListener("pointermove", this.handlePointerMoveBound);
    this.zone.removeEventListener("pointerup", this.handlePointerUpBound);
    this.zone.removeEventListener("pointercancel", this.handlePointerUpBound);
    this.zone.removeEventListener(
      "lostpointercapture",
      this.handlePointerUpBound,
    );
    this.onLook = null;
    this.zone.remove();
  }
}
