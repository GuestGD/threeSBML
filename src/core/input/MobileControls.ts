import { detectDevice, type DeviceInfo } from "./deviceInfo";
import { MobileGate, type MobileGateOptions } from "./MobileGate";
import { TouchLookPad, type TouchLookPadOptions } from "./TouchLookPad";
import {
  VirtualJoystick,
  type VirtualJoystickOptions,
} from "./VirtualJoystick";

export interface MobileControlsCallbacks {
  onPauseChange?: (paused: boolean) => void;
  onMove?: (strafe: number, forward: number) => void;
  onLook?: (dx: number, dy: number) => void;
}

export interface MobileControlsOptions {
  readonly device?: DeviceInfo;
  readonly requireFullscreen?: boolean;
  readonly fullscreenNavigationUI?: FullscreenNavigationUI;
  readonly lockOrientation?: string;
  readonly portraitMediaQuery?: string;
  readonly gate?: Omit<MobileGateOptions, "canRequestFullscreen">;
  readonly joystick?: VirtualJoystickOptions;
  readonly lookPad?: TouchLookPadOptions;
}

export class MobileControls {
  public readonly device: DeviceInfo;
  public readonly enabled: boolean;

  private readonly gate: MobileGate | null = null;
  private readonly joystick: VirtualJoystick | null = null;
  private readonly lookPad: TouchLookPad | null = null;
  private readonly portraitQuery: MediaQueryList | null = null;
  private readonly fullscreenNavigationUI: FullscreenNavigationUI;
  private readonly lockOrientationMode: string;

  private gameActive = false;
  private paused = false;
  private needsFullscreen: boolean;

  private readonly onViewportChangeBound: () => void;
  private readonly onFullscreenChangeBound: () => void;

  constructor(
    parent: HTMLElement,
    private readonly callbacks: MobileControlsCallbacks = {},
    options: MobileControlsOptions = {},
  ) {
    this.device = options.device ?? detectDevice();
    this.enabled = this.device.isTouch;
    this.fullscreenNavigationUI = options.fullscreenNavigationUI ?? "hide";
    this.lockOrientationMode = options.lockOrientation ?? "landscape";
    this.needsFullscreen =
      (options.requireFullscreen ?? true) &&
      this.device.isTouch &&
      !this.device.isIOS &&
      this.device.supportsElementFullscreen;

    if (!this.enabled) {
      this.onViewportChangeBound = () => {};
      this.onFullscreenChangeBound = () => {};
      return;
    }

    this.gate = new MobileGate(parent, {
      ...options.gate,
      canRequestFullscreen: this.needsFullscreen,
    });
    this.gate.onActivate = () => this.requestFullscreen();

    this.joystick = new VirtualJoystick(parent, options.joystick);
    this.joystick.onMove = (strafe, forward) =>
      this.callbacks.onMove?.(strafe, forward);

    this.lookPad = new TouchLookPad(parent, options.lookPad);
    this.lookPad.onLook = (dx, dy) => this.callbacks.onLook?.(dx, dy);

    this.portraitQuery = window.matchMedia(
      options.portraitMediaQuery ?? "(orientation: portrait)",
    );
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
  public get isBlocked(): boolean {
    return this.enabled && this.paused;
  }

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
        navigationUI: this.fullscreenNavigationUI,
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
        disableFullscreenRequirement();
      });
  }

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
      const result = orientation.lock(this.lockOrientationMode);
      if (result) void result.catch(() => {});
    } catch {
      /* ignore */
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