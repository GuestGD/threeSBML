import * as THREE from "three";
import { DEMO_CONFIG, ENEMY_DEFS } from "./config/demoConfig";
import { loadAllDemoAssets, type LoadedAssets } from "./loaders/AssetLoader";
import {
  bakeCombinedEnemyAnimations,
  type CombinedBakedAnimations,
} from "./animation/SkeletonAnimationBaker";
import { SkinnedBatchedMeshLod } from "./meshes/SkinnedBatchedMeshLod";
import { createDemoScene, type DemoSceneHandle } from "./world/SceneSetup";
import { PlayerController } from "./systems/PlayerController";
import { AudioPoolManager } from "./audio/AudioPoolManager";
import { EnemySystem } from "./systems/EnemySystem";
import { DemoUi } from "./ui/DemoUi";
import { createHillShape } from "./world/Terrain";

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

  private cachedAssets: LoadedAssets | null = null;
  private session: ActiveSession | null = null;
  private startToken = 0;
  private rafId = 0;
  private lastTime = 0;
  private frameCount = 0;
  private fpsAccum = 0;
  private currentFps = 0;
  private disposed = false;

  private readonly onResizeBound: () => void;

  constructor(private readonly container: HTMLElement) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "demo-canvas";
    this.container.appendChild(this.canvas);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure =
      DEMO_CONFIG.renderer.toneMappingExposure;

    this.ui = new DemoUi(
      this.container,
      (enemiesPerType) => {
        void this.startSession(enemiesPerType);
      },
      () => {
        this.stopSession();
        this.ui.showStartup();
      },
    );

    this.onResizeBound = () => {
      if (this.session) {
        this.session.sceneHandle.resize(window.innerWidth, window.innerHeight);
      } else {
        this.renderer.setSize(window.innerWidth, window.innerHeight, false);
      }
    };
    window.addEventListener("resize", this.onResizeBound);
  }

  private async startSession(enemiesPerType: number): Promise<void> {
    if (this.disposed) return;

    this.stopSession();
    const token = ++this.startToken;

    try {
      if (!this.cachedAssets) {
        this.ui.setLoading(true, "Loading assets...");
        const loaded = await loadAllDemoAssets(
          this.renderer,
          (done, total, label) => {
            if (token !== this.startToken || this.disposed) return;
            this.ui.setLoading(true, `Loading ${label} (${done}/${total})`);
          },
        );
        if (token !== this.startToken || this.disposed) {
          loaded.dispose();
          return;
        }
        this.cachedAssets = loaded;
      }

      this.ui.setLoading(true, "Baking skeletal animations...");
      // Yield one frame so the loading text paints before synchronous baking
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (token !== this.startToken || this.disposed) return;

      const assets = this.cachedAssets;
      const baked = bakeCombinedEnemyAnimations(
        ENEMY_DEFS,
        assets.enemyGlbs,
        DEMO_CONFIG.animation.bakeFps,
      );

      const batchedMesh = new SkinnedBatchedMeshLod(
        baked,
        assets.enemiesDiffuseArray,
        enemiesPerType,
        DEMO_CONFIG.grid.spacing,
      );

      const playerSpawnZ =
        batchedMesh.gridInfo.gridDepth * 0.5 +
        DEMO_CONFIG.player.spawnPaddingFromGrid;
      const hill = createHillShape(playerSpawnZ);

      const sceneHandle = createDemoScene(
        this.renderer,
        assets,
        batchedMesh.gridInfo,
        hill,
      );
      sceneHandle.scene.add(batchedMesh);

      const playerController = new PlayerController(
        sceneHandle.camera,
        this.canvas,
        sceneHandle.groundSize,
        playerSpawnZ,
        sceneHandle.terrainHeight,
      );

      const audioPool = new AudioPoolManager(
        sceneHandle.camera,
        assets.attackSounds,
      );

      const enemySystem = new EnemySystem(
        batchedMesh,
        baked,
        audioPool,
        sceneHandle.terrainHeight,
      );

      // Warm up shaders before entering the render loop
      batchedMesh.updateLodAndSync(sceneHandle.camera.position);
      this.renderer.compile(sceneHandle.scene, sceneHandle.camera);

      this.session = {
        sceneHandle,
        baked,
        batchedMesh,
        playerController,
        audioPool,
        enemySystem,
      };

      this.ui.showHud();
      this.startLoop();
    } catch (err) {
      console.error("[DemoApp] Failed to start session:", err);
      this.stopSession();
      this.ui.setLoading(
        false,
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private startLoop(): void {
    cancelAnimationFrame(this.rafId);
    this.lastTime = performance.now();
    this.frameCount = 0;
    this.fpsAccum = 0;
    this.currentFps = 0;

    const tick = (now: number): void => {
      if (!this.session || this.disposed) return;
      this.rafId = requestAnimationFrame(tick);

      let dt = (now - this.lastTime) / 1000;
      this.lastTime = now;
      if (dt <= 0) dt = 1 / 60;
      if (dt > 0.1) dt = 0.1;

      const {
        sceneHandle,
        batchedMesh,
        playerController,
        audioPool,
        enemySystem,
      } = this.session;

      playerController.update(dt);
      enemySystem.update(dt, sceneHandle.camera.position);
      batchedMesh.updateLodAndSync(sceneHandle.camera.position);
      audioPool.update(dt);

      this.renderer.render(sceneHandle.scene, sceneHandle.camera);

      this.frameCount++;
      this.fpsAccum += dt;
      if (this.fpsAccum >= 0.25) {
        this.currentFps = this.frameCount / this.fpsAccum;
        this.frameCount = 0;
        this.fpsAccum = 0;

        this.ui.updateHud({
          fps: this.currentFps,
          calls: this.renderer.info.render.calls,
          triangles: this.renderer.info.render.triangles,
          totalEnemies: batchedMesh.totalEnemies,
          cols: batchedMesh.gridInfo.cols,
          rows: batchedMesh.gridInfo.rows,
          groundSize: sceneHandle.groundSize,
          lodCounts: Array.from(batchedMesh.lodCounts),
        });
      }
    };

    this.rafId = requestAnimationFrame(tick);
  }

  private stopSession(): void {
    this.startToken++;
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;

    const active = this.session;
    this.session = null;
    if (!active) return;

    active.playerController.dispose();
    active.audioPool.dispose();
    active.batchedMesh.dispose();
    active.baked.dispose();
    active.sceneHandle.dispose();
    this.renderer.renderLists.dispose();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.stopSession();
    window.removeEventListener("resize", this.onResizeBound);

    if (this.cachedAssets) {
      this.cachedAssets.dispose();
      this.cachedAssets = null;
    }

    this.ui.dispose();
    this.renderer.dispose();
    this.canvas.remove();
  }
}
