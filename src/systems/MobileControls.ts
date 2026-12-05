import { MOBILE_CONFIG } from "../config/controlsConfig";
import { MobileGate } from "../ui/MobileGate";
import { TouchLookPad } from "../ui/TouchLookPad";
import { VirtualJoystick } from "../ui/VirtualJoystick";
import { detectDevice, type DeviceInfo } from "./deviceInfo";

export interface MobileControlsCallbacks {
  /** Fired when the mobile gate blocks gameplay (rotation or fullscreen). */
  onPauseChange?: (paused: boolean) => void;
  /** Analog movement, both axes in -1..1, forward = up. */
  onMove?: (strafe: number, forward: number) => void;
  /** Camera drag delta in CSS pixels. */
  onLook?: (dx: number, dy: number) => void;
}

/**
 * Owns the touch-specific presentation layer:
 *
 * - a blocker that asks for landscape orientation and, where supported, for
 *   element fullscreen (the tap is the gesture that grants it);
 * - the virtual joystick and the right-hand look pad;
 * - the pause policy: gameplay is frozen while the blocker is visible, i.e. in
 *   portrait and, except on iOS, while the page is not in fullscreen.
 *
 * iOS cannot make an arbitrary element fullscreen, so the fullscreen rule is
 * skipped there: the demo stays playable in a Safari tab.
 */
export class MobileControls {
  public readonly device: DeviceInfo;
  public readonly enabled: boolean;

  private readonly gate: MobileGate | null = null;
  private readonly joystick: VirtualJoystick | null = null;
  private readonly lookPad: TouchLookPad | null = null;
  private readonly portraitQuery: MediaQueryList | null = null;

  private gameActive = false;
  private paused = false;
  private needsFullscreen: boolean;

  private readonly onViewportChangeBound: () => void;
  private readonly onFullscreenChangeBound: () => void;

  constructor(
    parent: HTMLElement,
    private readonly callbacks: MobileControlsCallbacks = {},
    device: DeviceInfo = detectDevice(),
  ) {
    this.device = device;
    this.enabled = this.device.isTouch;
    this.needsFullscreen =
      MOBILE_CONFIG.requireFullscreen &&
      this.device.isTouch &&
      !this.device.isIOS &&
      this.device.supportsElementFullscreen;

    if (!this.enabled) {
      this.onViewportChangeBound = () => {};
      this.onFullscreenChangeBound = () => {};
      return;
    }

    this.gate = new MobileGate(parent, this.needsFullscreen);
    this.gate.onActivate = () => this.requestFullscreen();

    this.joystick = new VirtualJoystick(parent);
    this.joystick.onMove = (strafe, forward) =>
      this.callbacks.onMove?.(strafe, forward);

    this.lookPad = new TouchLookPad(parent);
    this.lookPad.onLook = (dx, dy) => this.callbacks.onLook?.(dx, dy);

    this.portraitQuery = window.matchMedia(MOBILE_CONFIG.portraitMediaQuery);
    this.onViewportChangeBound = () => this.updateState();
    this.onFullscreenChangeBound = () => this.updateState();

    window.addEventListener("resize", this.onViewportChangeBound);
    window.addEventListener("orientationchange", this.onViewportChangeBound);
    this.portraitQuery.addEventListener("change", this.onViewportChangeBound);
    document.addEventListener(
      "fullscreenchange",
      this.onFullscreenChangeBound,
    );

    this.updateState();
  }

  /** True while the mobile gate blocks gameplay. */
  public get isBlocked(): boolean {
    return this.enabled && this.paused;
  }

  /**
   * Requests fullscreen from inside a user gesture handler (gate tap, start
   * button). No-op when fullscreen is unavailable, e.g. on iPhone.
   */
  public requestFullscreen(): void {
    if (!this.enabled || !this.needsFullscreen) return;
    if (document.fullscreenElement) return;

    const disableFullscreenRequirement = (): void => {
      this.needsFullscreen = false;
      this.gate?.setCanRequestFullscreen(false);
      this.updateState();
    };

    const target = document.documentElement;
    let request: Promise<void> | undefined;
    try {
      request = target.requestFullscreen?.({
        navigationUI: MOBILE_CONFIG.fullscreenNavigationUI,
      });
    } catch {
      disableFullscreenRequirement();
      return;
    }
    if (!request) {
      disableFullscreenRequirement();
      return;
    }

    request
      .then(() => {
        this.lockLandscape();
        this.updateState();
      })
      .catch(() => {
        // Blocked by iframe policy / WebView / browser restriction:
        // fall back to windowed landscape instead of soft-locking the gate.
        disableFullscreenRequirement();
      });
  }

  /** Shows or hides the gameplay controls. */
  public setGameActive(active: boolean): void {
    if (this.gameActive === active) return;
    this.gameActive = active;
    this.updateState();
  }

  private lockLandscape(): void {
    const orientation = (
      screen as Screen & {
        orientation?: { lock?: (mode: string) => Promise<void> };
      }
    ).orientation;
    if (!orientation?.lock) return;
    try {
      const result = orientation.lock(MOBILE_CONFIG.lockOrientation);
      if (result) void result.catch(() => {});
    } catch {
      // Orientation lock is best effort and often rejected; ignore.
    }
  }

  private isPortrait(): boolean {
    if (this.portraitQuery) return this.portraitQuery.matches;
    return window.innerHeight >= window.innerWidth;
  }

  private updateState(): void {
    if (!this.enabled || !this.gate) return;

    const portrait = this.isPortrait();
    const fullscreen = document.fullscreenElement !== null;
    const gateVisible = portrait || (this.needsFullscreen && !fullscreen);

    this.gate.setMode(portrait ? "rotate" : "fullscreen");
    this.gate.setVisible(gateVisible);

    const showControls = this.gameActive && !gateVisible;
    this.joystick?.setVisible(showControls);
    this.lookPad?.setVisible(showControls);

    if (gateVisible !== this.paused) {
      this.paused = gateVisible;
      if (gateVisible) {
        this.joystick?.reset();
      }
      this.callbacks.onPauseChange?.(gateVisible);
    }
  }

  public dispose(): void {
    if (!this.enabled) return;

    window.removeEventListener("resize", this.onViewportChangeBound);
    window.removeEventListener(
      "orientationchange",
      this.onViewportChangeBound,
    );
    this.portraitQuery?.removeEventListener(
      "change",
      this.onViewportChangeBound,
    );
    document.removeEventListener(
      "fullscreenchange",
      this.onFullscreenChangeBound,
    );

    this.joystick?.dispose();
    this.lookPad?.dispose();
    this.gate?.dispose();
  }
}
