import {
  DEMO_CONFIG,
  ENEMY_DEFS,
  computeEnemyGridDimensions,
} from "../config/demoConfig";

export interface HudStats {
  fps: number;
  calls: number;
  triangles: number;
  totalEnemies: number;
  cols: number;
  rows: number;
  groundSize: number;
  /** Visible instance count per LOD level, index 0 = highest detail */
  lodCounts: readonly number[];
}

export class DemoUi {
  private readonly startupOverlay: HTMLDivElement;
  private readonly sliderInput: HTMLInputElement;
  private readonly sliderValueEl: HTMLSpanElement;
  private readonly gridPreviewEl: HTMLDivElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly statusEl: HTMLDivElement;

  private readonly hudOverlay: HTMLDivElement;
  private readonly hudActions: HTMLDivElement;
  private readonly restartBtn: HTMLButtonElement;
  private readonly hudHint: HTMLDivElement;

  private readonly hudFpsEl: HTMLSpanElement;
  private readonly hudCallsEl: HTMLSpanElement;
  private readonly hudTrisEl: HTMLSpanElement;
  private readonly hudEnemiesEl: HTMLSpanElement;
  private readonly hudGroundEl: HTMLSpanElement;
  private readonly lodRowsEl: HTMLDivElement;

  private enemiesPerType: number = DEMO_CONFIG.enemiesPerType.default;

  constructor(
    root: HTMLElement,
    private readonly isTouch: boolean,
    onStart: (enemiesPerType: number) => void,
    onRestart: () => void,
  ) {
    if (this.isTouch) {
      this.enemiesPerType = DEMO_CONFIG.enemiesPerType.mobileDefault;
    }
    // --- Startup Overlay ---
    this.startupOverlay = document.createElement("div");
    this.startupOverlay.className = "startup-overlay";

    const card = document.createElement("div");
    card.className = "startup-card";

    const strings = DEMO_CONFIG.ui.strings;

    const title = document.createElement("div");
    title.className = "startup-title";
    title.textContent = strings.title;

    const subtitle = document.createElement("div");
    subtitle.className = "startup-subtitle";
    subtitle.textContent = strings.subtitle;

    const sliderBlock = document.createElement("div");
    sliderBlock.className = "slider-block";

    const sliderHeader = document.createElement("div");
    sliderHeader.className = "slider-header";

    const sliderLabel = document.createElement("span");
    sliderLabel.textContent = strings.enemiesPerTypeLabel;

    this.sliderValueEl = document.createElement("span");
    this.sliderValueEl.className = "slider-value";

    sliderHeader.append(sliderLabel, this.sliderValueEl);

    this.sliderInput = document.createElement("input");
    this.sliderInput.className = "slider-input";
    this.sliderInput.type = "range";
    this.sliderInput.min = String(DEMO_CONFIG.enemiesPerType.min);
    this.sliderInput.max = String(
      this.isTouch
        ? DEMO_CONFIG.enemiesPerType.mobileMax
        : DEMO_CONFIG.enemiesPerType.max,
    );
    this.sliderInput.step = String(DEMO_CONFIG.enemiesPerType.step);
    this.sliderInput.value = String(this.enemiesPerType);

    this.gridPreviewEl = document.createElement("div");
    this.gridPreviewEl.className = "startup-subtitle";

    sliderBlock.append(sliderHeader, this.sliderInput, this.gridPreviewEl);

    this.startBtn = document.createElement("button");
    this.startBtn.className = "start-btn";
    this.startBtn.type = "button";
    this.startBtn.textContent = strings.startButton;

    this.statusEl = document.createElement("div");
    this.statusEl.className = "startup-status";

    card.append(
      title,
      subtitle,
      sliderBlock,
      this.startBtn,
      this.statusEl,
    );
    this.startupOverlay.appendChild(card);

    // --- Runtime HUD ---
    this.hudOverlay = document.createElement("div");
    this.hudOverlay.className = "hud-overlay hidden";

    this.hudFpsEl = document.createElement("span");
    this.hudCallsEl = document.createElement("span");
    this.hudTrisEl = document.createElement("span");
    this.hudEnemiesEl = document.createElement("span");
    this.hudGroundEl = document.createElement("span");

    const sep = DEMO_CONFIG.ui.hudSeparator;
    const hudLine1 = document.createElement("div");
    hudLine1.appendChild(this.hudFpsEl);
    hudLine1.appendChild(document.createTextNode(sep));
    hudLine1.appendChild(this.hudCallsEl);
    hudLine1.appendChild(document.createTextNode(sep));
    hudLine1.appendChild(this.hudTrisEl);
    this.hudOverlay.appendChild(hudLine1);

    const hudLine2 = document.createElement("div");
    hudLine2.appendChild(this.hudEnemiesEl);
    hudLine2.appendChild(document.createTextNode(sep));
    hudLine2.appendChild(this.hudGroundEl);
    this.hudOverlay.appendChild(hudLine2);

    this.lodRowsEl = document.createElement("div");
    this.hudOverlay.appendChild(this.lodRowsEl);

    this.hudActions = document.createElement("div");
    this.hudActions.className = "hud-actions hidden";

    this.restartBtn = document.createElement("button");
    this.restartBtn.className = "hud-btn";
    this.restartBtn.type = "button";
    this.restartBtn.textContent = strings.menuButton;
    this.hudActions.appendChild(this.restartBtn);

    this.hudHint = document.createElement("div");
    this.hudHint.className = "hud-hint hidden";
    this.hudHint.textContent = this.isTouch
      ? strings.touchHint
      : strings.desktopHint;

    root.append(
      this.startupOverlay,
      this.hudOverlay,
      this.hudActions,
      this.hudHint,
    );

    this.updateSliderPreview();

    this.sliderInput.addEventListener("input", () => {
      this.enemiesPerType = Number(this.sliderInput.value);
      this.updateSliderPreview();
    });

    this.startBtn.addEventListener("click", () => {
      onStart(this.enemiesPerType);
    });

    this.restartBtn.addEventListener("click", () => {
      onRestart();
    });
  }

  private updateSliderPreview(): void {
    const dims = computeEnemyGridDimensions(
      this.enemiesPerType,
      ENEMY_DEFS.length,
      DEMO_CONFIG.grid.spacing,
    );
    const total = this.enemiesPerType * ENEMY_DEFS.length;
    const s = DEMO_CONFIG.ui.strings;

    this.sliderValueEl.textContent =
      `${this.enemiesPerType} ${s.sliderUnitLabel} (${total} ${s.sliderTotalLabel})`;
    this.gridPreviewEl.textContent =
      `${s.gridPrefix} ${dims.cols} ${s.gridColsLabel} × ${dims.rows} ${s.gridRowsLabel} ` +
      `(${dims.groupsPerRow} ${s.gridGroupsPerRowLabel})`;
  }

  public setLoading(loading: boolean, statusText = ""): void {
    this.startBtn.disabled = loading;
    this.sliderInput.disabled = loading;
    this.startBtn.textContent = loading
      ? DEMO_CONFIG.ui.strings.loadingButton
      : DEMO_CONFIG.ui.strings.startButton;
    this.statusEl.textContent = statusText;
  }

  public showStartup(): void {
    this.startupOverlay.classList.remove("hidden");
    this.hudOverlay.classList.add("hidden");
    this.hudActions.classList.add("hidden");
    this.hudHint.classList.add("hidden");
    this.setLoading(false, "");
  }

  public showHud(): void {
    this.startupOverlay.classList.add("hidden");
    this.hudOverlay.classList.remove("hidden");
    this.hudActions.classList.remove("hidden");
    this.hudHint.classList.remove("hidden");
  }

  public updateHud(stats: HudStats): void {
    const ui = DEMO_CONFIG.ui;
    const s = ui.strings;
    const kv = ui.hudKeyValueSeparator;
    const gridSep = ui.hudGridSeparator;
    const groundDim = stats.groundSize.toFixed(ui.groundSizeDecimals);

    this.hudFpsEl.textContent = `${s.hudFpsLabel}${kv}${stats.fps.toFixed(ui.fpsDecimals)}`;
    this.hudCallsEl.textContent = `${s.hudCallsLabel}${kv}${stats.calls}`;
    this.hudTrisEl.textContent = `${s.hudTrisLabel}${kv}${stats.triangles.toLocaleString()}`;
    this.hudEnemiesEl.textContent =
      `${s.hudEnemiesLabel}${kv}${stats.totalEnemies} (${stats.cols}${gridSep}${stats.rows})`;
    this.hudGroundEl.textContent =
      `${s.hudGroundLabel}${kv}${groundDim}${gridSep}${groundDim}m`;

    const lodBreakdown = stats.lodCounts
      .map((count, level) => `${s.hudLodPrefix}${level}${kv}${count}`)
      .join(ui.hudSeparator);
    this.lodRowsEl.textContent = lodBreakdown;
  }

  public dispose(): void {
    this.startupOverlay.remove();
    this.hudOverlay.remove();
    this.hudActions.remove();
    this.hudHint.remove();
  }
}
