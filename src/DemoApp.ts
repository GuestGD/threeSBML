import * as THREE from "three";
import { ANIMATION_CONFIG } from "./config/animationConfig";
import { PLAYER_CONFIG } from "./config/controlsConfig";
import { ENEMY_DEFS } from "./config/enemiesConfig";
import { RENDERER_CONFIG } from "./config/rendererConfig";
import { UI_CONFIG } from "./config/uiConfig";
import { GRID_CONFIG, computeEnemyGridDimensions } from "./config/worldConfig";
import { loadAllDemoAssets, type LoadedAssets } from "./loaders/AssetLoader";
import {
  bakeCombinedEnemyAnimations,
  type CombinedBakedAnimations,
} from "./animation/SkeletonAnimationBaker";
import {
  bakeImpostorAtlas,
  type BakedImpostorAtlas,
} from "./animation/ImpostorAtlasBaker";
import { SkinnedBatchedMeshLod } from "./meshes/SkinnedBatchedMeshLod";
import { createDemoScene, type DemoSceneHandle } from "./world/SceneSetup";
import { PlayerController } from "./systems/PlayerController";
import { AudioPoolManager } from "./audio/AudioPoolManager";
import { EnemySystem } from "./systems/EnemySystem";
import { DemoUi } from "./ui/DemoUi";
import { computeGroundSize, createHillShape } from "./world/Terrain";
import { detectDevice } from "./systems/deviceInfo";
import { MobileControls } from "./systems/MobileControls";

interface ActiveSession {
  sceneHandle: DemoSceneHandle;
  baked: CombinedBakedAnimations;
  batchedMesh: SkinnedBatchedMeshLod;
  playerController: PlayerController;
  audioPool: AudioPoolManager;
  enemySystem: EnemySystem;
}

export class DemoApp {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly ui: DemoUi;
  private readonly device = detectDevice();
  private mobileControls: MobileControls | null = null;

  private cachedAssets: LoadedAssets | null = null;
  private cachedBaked: CombinedBakedAnimations | null = null;
  private cachedImpostorAtlas: BakedImpostorAtlas | null = null;
  private session: ActiveSession | null = null;
  private startToken = 0;
  private rafId = 0;
  private lastTime = 0;
  private frameCount = 0;
  private fpsAccum = 0;
  private currentFps = 0;
  private paused = false;
  private disposed = false;
  private audioUnlockBound: (() => void) | null = null;

  private readonly onResizeBound: () => void;

  constructor(private readonly container: HTMLElement) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = RENDERER_CONFIG.canvasClass;
    this.container.appendChild(this.canvas);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: RENDERER_CONFIG.antialias,
      reversedDepthBuffer: RENDERER_CONFIG.reversedDepthBuffer,
      powerPreference: RENDERER_CONFIG.powerPreference,
    });
    // Phones gain little from 2x DPR on a 300k-triangle scene; cap lower there.
    const maxPixelRatio = this.device.isTouch
      ? RENDERER_CONFIG.maxPixelRatioMobile
      : RENDERER_CONFIG.maxPixelRatioDesktop;
    this.renderer.setPixelRatio(
      Math.min(window.devicePixelRatio || 1, maxPixelRatio),
    );
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.toneMapping = RENDERER_CONFIG.toneMapping;
    this.renderer.toneMappingExposure = RENDERER_CONFIG.toneMappingExposure;

    this.ui = new DemoUi(
      this.container,
      this.device.isTouch,
      (enemiesPerType) => {
        // The tap/click is a user gesture: resume WebAudio and request fullscreen synchronously.
        const audioCtx =
          THREE.AudioContext.getContext() as unknown as globalThis.AudioContext;
        if (audioCtx && audioCtx.state === "suspended") {
          void audioCtx.resume().catch(() => {});
        }
        this.mobileControls?.requestFullscreen();
        void this.startSession(enemiesPerType);
      },
      () => {
        this.stopSession();
        this.ui.showStartup();
      },
    );

    if (this.device.isTouch) {
      this.mobileControls = new MobileControls(
        this.container,
        {
          onPauseChange: (paused) => this.setPaused(paused),
          onMove: (strafe, forward) =>
            this.session?.playerController.setTouchMove(strafe, forward),
          onLook: (dx, dy) => this.session?.playerController.applyTouchLook(dx, dy),
        },
        this.device,
      );
    }

    this.onResizeBound = () => {
      if (this.session) {
        this.session.sceneHandle.resize(window.innerWidth, window.innerHeight);
        if (this.paused) {
          this.renderer.render(
            this.session.sceneHandle.scene,
            this.session.sceneHandle.camera,
          );
        }
      } else {
        this.renderer.setSize(window.innerWidth, window.innerHeight, false);
      }
    };
    window.addEventListener("resize", this.onResizeBound);
  }

  private syncHud(fps: number): void {
    if (!this.session) return;
    const { batchedMesh, sceneHandle } = this.session;
    this.ui.updateHud({
      fps,
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      totalEnemies: batchedMesh.totalEnemies,
      cols: batchedMesh.gridInfo.cols,
      rows: batchedMesh.gridInfo.rows,
      groundSize: sceneHandle.groundSize,
      lodCounts: Array.from(batchedMesh.lodCounts),
    });
  }

  private async startSession(enemiesPerType: number): Promise<void> {
    if (this.disposed) return;

    this.stopSession();
    const token = ++this.startToken;

    let currentBaked: CombinedBakedAnimations | null = this.cachedBaked;
    let currentBatchedMesh: SkinnedBatchedMeshLod | null = null;
    let currentSceneHandle: DemoSceneHandle | null = null;
    let currentPlayerController: PlayerController | null = null;
    let currentAudioPool: AudioPoolManager | null = null;

    try {
      if (!this.cachedAssets) {
        this.ui.setLoading(true, UI_CONFIG.strings.loadingAssetsStatus);
        const loaded = await loadAllDemoAssets(
          this.renderer,
          (done, total, label) => {
            if (token !== this.startToken || this.disposed) return;
            this.ui.setLoading(
              true,
              `${UI_CONFIG.strings.loadingProgressLabel} ${label} (${done}/${total})`,
            );
          },
        );
        if (token !== this.startToken || this.disposed) {
          loaded.dispose();
          return;
        }
        this.cachedAssets = loaded;
      }

      const assets = this.cachedAssets;
      let baked = this.cachedBaked;
      if (!baked) {
        this.ui.setLoading(true, UI_CONFIG.strings.bakingStatus);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        if (token !== this.startToken || this.disposed) return;

        baked = bakeCombinedEnemyAnimations(
          ENEMY_DEFS,
          assets.enemyGlbs,
          ANIMATION_CONFIG.bakeFps,
          ANIMATION_CONFIG.dynamicPoseRows,
        );
        this.cachedBaked = baked;
        assets.releaseEnemyGlbs();
      }
      currentBaked = baked;

      let impostorAtlas = this.cachedImpostorAtlas;
      if (!impostorAtlas) {
        this.ui.setLoading(true, UI_CONFIG.strings.bakingImpostorsStatus);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        if (token !== this.startToken || this.disposed) return;

        impostorAtlas = bakeImpostorAtlas(
          this.renderer,
          baked,
          assets.enemiesDiffuseArray,
        );
        this.cachedImpostorAtlas = impostorAtlas;
      }

      const gridDims = computeEnemyGridDimensions(
        enemiesPerType,
        ENEMY_DEFS.length,
        GRID_CONFIG.spacing,
      );
      const playerSpawnZ =
        gridDims.gridDepth * 0.5 + PLAYER_CONFIG.spawnPaddingFromGrid;
      const hill = createHillShape(playerSpawnZ);
      const groundSize = computeGroundSize(
        gridDims.gridWidth,
        gridDims.gridDepth,
        hill,
      );

      const batchedMesh = new SkinnedBatchedMeshLod(
        baked,
        assets.enemiesDiffuseArray,
        enemiesPerType,
        GRID_CONFIG.spacing,
        this.device.isTouch,
        groundSize,
        hill,
        impostorAtlas,
      );
      currentBatchedMesh = batchedMesh;

      const sceneHandle = createDemoScene(
        this.renderer,
        assets,
        groundSize,
        hill,
      );
      currentSceneHandle = sceneHandle;
      sceneHandle.scene.add(batchedMesh);

      const playerController = new PlayerController(
        sceneHandle.camera,
        this.canvas,
        sceneHandle.groundSize,
        playerSpawnZ,
        sceneHandle.terrainHeight,
        !this.device.isTouch,
      );
      currentPlayerController = playerController;
      playerController.setEnabled(!this.paused);

      const audioPool = new AudioPoolManager(
        sceneHandle.camera,
        assets.attackSounds,
      );
      currentAudioPool = audioPool;
      this.bindAudioUnlock(audioPool);

      const enemySystem = new EnemySystem(
        batchedMesh,
        baked,
        audioPool,
        sceneHandle.terrainHeight,
      );

      // Warm up shaders before entering the render loop
      batchedMesh.updateLodAndSync(sceneHandle.camera);
      this.renderer.compile(sceneHandle.scene, sceneHandle.camera);
      // Upload the static bone rows and initial instance data once, so the
      // per-frame partial uploads that follow never leave untouched data stale.
      batchedMesh.primeRender(this.renderer);

      this.session = {
        sceneHandle,
        baked,
        batchedMesh,
        playerController,
        audioPool,
        enemySystem,
      };

      this.ui.showHud();
      this.currentFps = 0;
      this.mobileControls?.setGameActive(true);
      this.startLoop();
    } catch (err) {
      console.error("[DemoApp] Failed to start session:", err);
      if (!this.session) {
        this.unbindAudioUnlock();
        currentPlayerController?.dispose();
        currentAudioPool?.dispose();
        currentBatchedMesh?.dispose();
        currentBaked?.boneTexture.clearUpdateRanges();
        currentSceneHandle?.dispose();
        this.renderer.renderLists.dispose();
      }
      this.stopSession();
      this.ui.setLoading(
        false,
        `${UI_CONFIG.strings.errorPrefix} ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private startLoop(): void {
    cancelAnimationFrame(this.rafId);
    this.lastTime = performance.now();
    this.frameCount = 0;
    this.fpsAccum = 0;

    // If paused at loop start, render one frame and exit without scheduling RAF.
    if (this.paused && this.session) {
      this.renderer.render(
        this.session.sceneHandle.scene,
        this.session.sceneHandle.camera,
      );
      this.syncHud(0);
      this.rafId = 0;
      return;
    }

    let needsInitialHud = true;

    const tick = (now: number): void => {
      if (!this.session || this.disposed || this.paused) {
        this.rafId = 0;
        return;
      }

      let rawDt = (now - this.lastTime) / 1000;
      this.lastTime = now;
      if (rawDt <= 0) rawDt = RENDERER_CONFIG.fallbackFrameDt;
      const simDt = Math.min(rawDt, ANIMATION_CONFIG.maxFrameDt);

      const {
        sceneHandle,
        batchedMesh,
        playerController,
        audioPool,
        enemySystem,
      } = this.session;

      playerController.update(simDt);
      batchedMesh.advanceTime(simDt);
      batchedMesh.updateLods(
        sceneHandle.camera,
        simDt,
        enemySystem.ringOccupancy,
      );
      enemySystem.update(simDt, sceneHandle.camera.position);
      batchedMesh.syncRenderData();
      audioPool.update(simDt);

      this.renderer.render(sceneHandle.scene, sceneHandle.camera);

      if (needsInitialHud) {
        needsInitialHud = false;
        this.syncHud(this.currentFps);
      }

      const hudInterval = UI_CONFIG.hudUpdateIntervalSec;
      this.frameCount++;
      this.fpsAccum += Math.min(rawDt, hudInterval);
      if (this.fpsAccum >= hudInterval) {
        this.currentFps = this.frameCount / this.fpsAccum;
        this.frameCount = 0;
        this.fpsAccum = 0;

        this.syncHud(this.currentFps);
      }

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  /**
   * Resumes the WebAudio context on the first in-game touch/click. Mobile
   * browsers keep it suspended otherwise, silencing every attack sound.
   */
  private bindAudioUnlock(audioPool: AudioPoolManager): void {
    this.unbindAudioUnlock();
    const unlock = (): void => {
      audioPool.unlock(() => {
        if (this.audioUnlockBound === unlock) {
          this.unbindAudioUnlock();
        }
      });
    };
    this.audioUnlockBound = unlock;
    window.addEventListener("pointerdown", unlock, { passive: true });
    window.addEventListener("touchend", unlock, { passive: true });
    window.addEventListener("keydown", unlock, { passive: true });
  }

  private unbindAudioUnlock(): void {
    if (!this.audioUnlockBound) return;
    window.removeEventListener("pointerdown", this.audioUnlockBound);
    window.removeEventListener("touchend", this.audioUnlockBound);
    window.removeEventListener("keydown", this.audioUnlockBound);
    this.audioUnlockBound = null;
  }

  /**
   * Freezes simulation while the mobile gate (rotate / fullscreen prompt) is
   * on screen. Rendering continues so the frozen world stays visible.
   */
  private setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.lastTime = performance.now();

    if (paused) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
      if (this.session) {
        this.renderer.render(
          this.session.sceneHandle.scene,
          this.session.sceneHandle.camera,
        );
      }
    } else if (this.session && !this.disposed && this.rafId === 0) {
      this.startLoop();
    }

    this.session?.playerController.setEnabled(!paused);
  }

  private stopSession(): void {
    this.startToken++;
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;

    this.mobileControls?.setGameActive(false);
    this.paused = this.mobileControls?.isBlocked ?? false;
    this.unbindAudioUnlock();

    const active = this.session;
    this.session = null;
    if (!active) return;

    active.playerController.dispose();
    active.audioPool.dispose();
    active.batchedMesh.dispose();
    active.baked.boneTexture.clearUpdateRanges();
    active.sceneHandle.dispose();
    this.renderer.renderLists.dispose();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.stopSession();
    window.removeEventListener("resize", this.onResizeBound);

    this.mobileControls?.dispose();
    this.mobileControls = null;

    if (this.cachedAssets) {
      this.cachedAssets.dispose();
      this.cachedAssets = null;
    }

    if (this.cachedImpostorAtlas) {
      this.cachedImpostorAtlas.dispose();
      this.cachedImpostorAtlas = null;
    }

    if (this.cachedBaked) {
      this.cachedBaked.dispose();
      this.cachedBaked = null;
    }

    this.ui.dispose();
    this.renderer.dispose();
    this.canvas.remove();
  }
}
