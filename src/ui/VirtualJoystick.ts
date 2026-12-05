import { MOBILE_CONFIG } from "../config/controlsConfig";
import { UI_CONFIG } from "../config/uiConfig";

interface JoystickPointerState {
  pointerId: number;
  originClientX: number;
  originClientY: number;
}

/**
 * Analog thumb stick shown on touch devices. A touch anywhere inside the left
 * half of the screen spawns the stick under the finger, which keeps the input
 * usable without looking at a fixed widget.
 *
 * Emits `onMove(strafe, forward)` with both components in -1..1, forward being
 * "push the stick up". Values are zero when the stick is released.
 */
export class VirtualJoystick {
  private readonly zone: HTMLDivElement;
  private readonly base: HTMLDivElement;
  private readonly knob: HTMLDivElement;
  private readonly radius: number;
  private readonly deadZone: number;
  private readonly knobRadius: number;

  private pointer: JoystickPointerState | null = null;
  private strafe = 0;
  private forward = 0;

  public onMove: ((strafe: number, forward: number) => void) | null = null;

  constructor(parent: HTMLElement) {
    this.radius = MOBILE_CONFIG.joystickRadius;
    this.deadZone = MOBILE_CONFIG.joystickDeadZone;
    this.knobRadius = Math.round(
      this.radius * MOBILE_CONFIG.joystickKnobRatio,
    );

    const classes = UI_CONFIG.classes;
    this.zone = document.createElement("div");
    this.zone.className = `${classes.joystickZone} ${classes.hidden}`;

    this.base = document.createElement("div");
    this.base.className = classes.joystickBase;
    this.base.style.width = `${this.radius * 2}px`;
    this.base.style.height = `${this.radius * 2}px`;
    this.base.style.marginLeft = `${-this.radius}px`;
    this.base.style.marginTop = `${-this.radius}px`;

    this.knob = document.createElement("div");
    this.knob.className = classes.joystickKnob;
    this.knob.style.width = `${this.knobRadius * 2}px`;
    this.knob.style.height = `${this.knobRadius * 2}px`;
    this.knob.style.marginLeft = `${-this.knobRadius}px`;
    this.knob.style.marginTop = `${-this.knobRadius}px`;

    this.base.appendChild(this.knob);
    this.zone.appendChild(this.base);
    parent.appendChild(this.zone);

    this.zone.addEventListener("pointerdown", this.handlePointerDownBound);
    this.zone.addEventListener("pointermove", this.handlePointerMoveBound);
    this.zone.addEventListener("pointerup", this.handlePointerUpBound);
    this.zone.addEventListener("pointercancel", this.handlePointerUpBound);
    this.zone.addEventListener("lostpointercapture", this.handlePointerUpBound);
  }

  private readonly handlePointerDownBound = (e: PointerEvent): void => {
    if (this.pointer !== null) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    const rect = this.zone.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    this.pointer = {
      pointerId: e.pointerId,
      originClientX: e.clientX,
      originClientY: e.clientY,
    };
    try {
      this.zone.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already gone (synthetic or cancelled touch); drag still works.
    }
    this.zone.classList.add(UI_CONFIG.classes.joystickActive);
    this.base.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    this.knob.style.transform = "translate3d(0, 0, 0)";
    e.preventDefault();
  };

  private readonly handlePointerMoveBound = (e: PointerEvent): void => {
    const state = this.pointer;
    if (!state || state.pointerId !== e.pointerId) return;

    let dx = e.clientX - state.originClientX;
    let dy = e.clientY - state.originClientY;

    const distance = Math.hypot(dx, dy);
    if (distance > this.radius) {
      const scale = this.radius / distance;
      dx *= scale;
      dy *= scale;
    }

    this.knob.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;

    // Normalize, apply the dead zone and rescale the remainder back to 0..1 so
    // small movements stay precise while the full range still reaches 1.
    const nx = dx / this.radius;
    const ny = dy / this.radius;
    const magnitude = Math.min(1, Math.hypot(nx, ny));
    let output = 0;
    if (magnitude > this.deadZone) {
      output = (magnitude - this.deadZone) / (1 - this.deadZone);
    }
    const inverse = magnitude > 0 ? output / magnitude : 0;

    this.strafe = nx * inverse;
    this.forward = -ny * inverse;
    this.onMove?.(this.strafe, this.forward);
    e.preventDefault();
  };

  private readonly handlePointerUpBound = (e: PointerEvent): void => {
    if (!this.pointer || this.pointer.pointerId !== e.pointerId) return;
    this.releasePointer();
  };

  private releasePointer(): void {
    this.pointer = null;
    this.zone.classList.remove(UI_CONFIG.classes.joystickActive);
    this.knob.style.transform = "translate3d(0, 0, 0)";
    if (this.strafe !== 0 || this.forward !== 0) {
      this.strafe = 0;
      this.forward = 0;
      this.onMove?.(0, 0);
    }
  }

  /** Drops an active drag and reports a neutral input. */
  public reset(): void {
    this.releasePointer();
  }

  public setVisible(visible: boolean): void {
    this.zone.classList.toggle(UI_CONFIG.classes.hidden, !visible);
    if (!visible) this.reset();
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
    this.reset();
    this.onMove = null;
    this.zone.remove();
  }
}
