export type MobileGateMode = "rotate" | "fullscreen";

export interface MobileGateStrings {
  readonly rotateTitle?: string;
  readonly rotateText?: string;
  readonly rotateHintFullscreen?: string;
  readonly rotateHintBrowser?: string;
  readonly fullscreenTitle?: string;
  readonly fullscreenText?: string;
  readonly fullscreenHint?: string;
}

export interface MobileGateOptions {
  readonly canRequestFullscreen?: boolean;
  readonly strings?: MobileGateStrings;
  readonly classes?: {
    readonly root?: string;
    readonly card?: string;
    readonly icon?: string;
    readonly title?: string;
    readonly text?: string;
    readonly hint?: string;
    readonly rotating?: string;
    readonly hidden?: string;
  };
}

const ICON_ROTATE = `<svg viewBox="0 0 64 64" aria-hidden="true">
  <rect x="21" y="10" width="22" height="40" rx="4" fill="none" stroke="currentColor" stroke-width="3"/>
  <line x1="28" y1="45" x2="36" y2="45" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
  <path d="M50 26a18 18 0 0 1-4 20" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
  <path d="M52 38l-6 8-9-4" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const ICON_FULLSCREEN = `<svg viewBox="0 0 64 64" aria-hidden="true">
  <path d="M12 24V14a2 2 0 0 1 2-2h10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
  <path d="M52 24V14a2 2 0 0 0-2-2H40" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
  <path d="M12 40v10a2 2 0 0 0 2 2h10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
  <path d="M52 40v10a2 2 0 0 1-2 2H40" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
</svg>`;

export class MobileGate {
  private readonly root: HTMLDivElement;
  private readonly icon: HTMLDivElement;
  private readonly title: HTMLDivElement;
  private readonly text: HTMLDivElement;
  private readonly hint: HTMLDivElement;
  private readonly onActivateBound: () => void;
  private readonly rotatingClass: string;
  private readonly hiddenClass: string;
  private readonly strings: Required<MobileGateStrings>;
  private canRequestFullscreen: boolean;
  private mode: MobileGateMode | null = null;

  public onActivate: (() => void) | null = null;

  constructor(parent: HTMLElement, options: MobileGateOptions = {}) {
    this.canRequestFullscreen = options.canRequestFullscreen ?? true;
    const s = options.strings;
    this.strings = {
      rotateTitle: s?.rotateTitle ?? "Rotate your device",
      rotateText: s?.rotateText ?? "This demo is played in landscape orientation.",
      rotateHintFullscreen: s?.rotateHintFullscreen ?? "Tap to enter fullscreen",
      rotateHintBrowser: s?.rotateHintBrowser ?? "Rotate your screen to continue",
      fullscreenTitle: s?.fullscreenTitle ?? "Fullscreen required",
      fullscreenText:
        s?.fullscreenText ?? "The game is paused while the browser UI is visible.",
      fullscreenHint: s?.fullscreenHint ?? "Tap to go fullscreen",
    };

    const cls = options.classes;
    this.rotatingClass = cls?.rotating ?? "is-rotating";
    this.hiddenClass = cls?.hidden ?? "hidden";

    this.root = document.createElement("div");
    this.root.className = `${cls?.root ?? "mobile-gate"} ${this.hiddenClass}`;
    this.root.setAttribute("role", "button");
    this.root.setAttribute("tabindex", "-1");

    const card = document.createElement("div");
    card.className = cls?.card ?? "mobile-gate-card";

    this.icon = document.createElement("div");
    this.icon.className = cls?.icon ?? "mobile-gate-icon";

    this.title = document.createElement("div");
    this.title.className = cls?.title ?? "mobile-gate-title";

    this.text = document.createElement("div");
    this.text.className = cls?.text ?? "mobile-gate-text";

    this.hint = document.createElement("div");
    this.hint.className = cls?.hint ?? "mobile-gate-hint";

    card.append(this.icon, this.title, this.text, this.hint);
    this.root.appendChild(card);
    parent.appendChild(this.root);

    this.onActivateBound = () => this.onActivate?.();
    this.root.addEventListener("click", this.onActivateBound);

    this.setMode("rotate");
  }

  public setMode(mode: MobileGateMode): void {
    if (this.mode === mode) return;
    this.mode = mode;

    this.icon.innerHTML = mode === "rotate" ? ICON_ROTATE : ICON_FULLSCREEN;
    this.icon.classList.toggle(this.rotatingClass, mode === "rotate");

    if (mode === "rotate") {
      this.title.textContent = this.strings.rotateTitle;
      this.text.textContent = this.strings.rotateText;
      this.hint.textContent = this.canRequestFullscreen
        ? this.strings.rotateHintFullscreen
        : this.strings.rotateHintBrowser;
    } else {
      this.title.textContent = this.strings.fullscreenTitle;
      this.text.textContent = this.strings.fullscreenText;
      this.hint.textContent = this.strings.fullscreenHint;
    }
  }

  public setCanRequestFullscreen(canRequest: boolean): void {
    if (this.canRequestFullscreen === canRequest) return;
    this.canRequestFullscreen = canRequest;
    if (this.mode === "rotate") {
      this.hint.textContent = canRequest
        ? this.strings.rotateHintFullscreen
        : this.strings.rotateHintBrowser;
    }
  }

  public setVisible(visible: boolean): void {
    this.root.classList.toggle(this.hiddenClass, !visible);
  }

  public dispose(): void {
    this.root.removeEventListener("click", this.onActivateBound);
    this.root.remove();
  }
}