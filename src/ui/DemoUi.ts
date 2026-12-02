import { DEMO_CONFIG, ENEMY_DEFS } from "../config/demoConfig";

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

    const title = document.createElement("div");
    title.className = "startup-title";
    title.textContent = "threeSBML — Skinned BatchedMesh LOD";

    const subtitle = document.createElement("div");
    subtitle.className = "startup-subtitle";
    subtitle.textContent =
      "Per-LOD THREE.BatchedMesh • 3 Enemy Types • Baked Quaternion Skinning • Texture2DArray • Auto LOD";

    const sliderBlock = document.createElement("div");
    sliderBlock.className = "slider-block";

    const sliderHeader = document.createElement("div");
    sliderHeader.className = "slider-header";

    const sliderLabel = document.createElement("span");
    sliderLabel.textContent = "Enemies per type";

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
    this.startBtn.textContent = "START DEMO";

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

    this.hudActions = document.createElement("div");
    this.hudActions.className = "hud-actions hidden";

    this.restartBtn = document.createElement("button");
    this.restartBtn.className = "hud-btn";
    this.restartBtn.type = "button";
    this.restartBtn.textContent = "Menu / Change Count";
    this.hudActions.appendChild(this.restartBtn);

    this.hudHint = document.createElement("div");
    this.hudHint.className = "hud-hint hidden";
    this.hudHint.textContent = this.isTouch
      ? "Left stick to move • Drag the right side to look"
      : "Click scene to lock mouse • WASD / Arrows to move • Shift to sprint • Esc to unlock";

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
    const typeCount = ENEMY_DEFS.length;
    const total = this.enemiesPerType * typeCount;
    const groupsPerRow = Math.max(
      1,
      Math.round(Math.sqrt(total) / typeCount),
    );
    const cols = groupsPerRow * typeCount;
    const rows = Math.ceil(total / cols);

    this.sliderValueEl.textContent = `${this.enemiesPerType} / type (${total} total)`;
    this.gridPreviewEl.textContent = `Grid: ${cols} cols × ${rows} rows (${groupsPerRow} triplets per row)`;
  }

  public setLoading(loading: boolean, statusText = ""): void {
    this.startBtn.disabled = loading;
    this.sliderInput.disabled = loading;
    this.startBtn.textContent = loading ? "LOADING..." : "START DEMO";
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
    const lodBreakdown = stats.lodCounts
      .map((count, level) => `<b>LOD${level}:</b> ${count}`)
      .join(" | ");
    this.hudOverlay.innerHTML =
      `<div><b>FPS:</b> ${stats.fps.toFixed(1)} | <b>Calls:</b> ${stats.calls} | <b>Tris:</b> ${stats.triangles.toLocaleString()}</div>` +
      `<div><b>Enemies:</b> ${stats.totalEnemies} (${stats.cols}×${stats.rows}) | <b>Ground:</b> ${stats.groundSize.toFixed(0)}×${stats.groundSize.toFixed(0)}m</div>` +
      `<div>${lodBreakdown}</div>`;
  }

  public dispose(): void {
    this.startupOverlay.remove();
    this.hudOverlay.remove();
    this.hudActions.remove();
    this.hudHint.remove();
  }
}
