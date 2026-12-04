import { DEMO_CONFIG } from "../config/demoConfig";

export type MobileGateMode = "rotate" | "fullscreen";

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

/**
 * Full-screen blocker used on touch devices. It asks for landscape orientation
 * and, where element fullscreen is available, for fullscreen playback. The
 * overlay is clickable: a tap is the user gesture that grants fullscreen.
 */
export class MobileGate {
  private readonly root: HTMLDivElement;
  private readonly icon: HTMLDivElement;
  private readonly title: HTMLDivElement;
  private readonly text: HTMLDivElement;
  private readonly hint: HTMLDivElement;
  private readonly onActivateBound: () => void;
  private mode: MobileGateMode | null = null;

  public onActivate: (() => void) | null = null;

  constructor(
    parent: HTMLElement,
    private canRequestFullscreen = true,
  ) {
    this.root = document.createElement("div");
    this.root.className = "mobile-gate hidden";
    this.root.setAttribute("role", "button");
    this.root.setAttribute("tabindex", "-1");

    const card = document.createElement("div");
    card.className = "mobile-gate-card";

    this.icon = document.createElement("div");
    this.icon.className = "mobile-gate-icon";

    this.title = document.createElement("div");
    this.title.className = "mobile-gate-title";

    this.text = document.createElement("div");
    this.text.className = "mobile-gate-text";

    this.hint = document.createElement("div");
    this.hint.className = "mobile-gate-hint";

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

    const strings = DEMO_CONFIG.ui.strings.mobileGate;
    this.icon.innerHTML =
      mode === "rotate" ? ICON_ROTATE : ICON_FULLSCREEN;
    this.icon.classList.toggle("is-rotating", mode === "rotate");

    if (mode === "rotate") {
      this.title.textContent = strings.rotateTitle;
      this.text.textContent = strings.rotateText;
      this.hint.textContent = this.canRequestFullscreen
        ? strings.rotateHintFullscreen
        : strings.rotateHintBrowser;
    } else {
      this.title.textContent = strings.fullscreenTitle;
      this.text.textContent = strings.fullscreenText;
      this.hint.textContent = strings.fullscreenHint;
    }
  }

  public setCanRequestFullscreen(canRequest: boolean): void {
    if (this.canRequestFullscreen === canRequest) return;
    this.canRequestFullscreen = canRequest;
    if (this.mode === "rotate") {
      const strings = DEMO_CONFIG.ui.strings.mobileGate;
      this.hint.textContent = canRequest
        ? strings.rotateHintFullscreen
        : strings.rotateHintBrowser;
    }
  }

  public setVisible(visible: boolean): void {
    this.root.classList.toggle("hidden", !visible);
  }

  public dispose(): void {
    this.root.removeEventListener("click", this.onActivateBound);
    this.root.remove();
  }
}
