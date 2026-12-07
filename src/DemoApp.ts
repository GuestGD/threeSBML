import * as THREE from "three";
import { ANIMATION_CONFIG } from "./config/animationConfig";
import { AUDIO_CONFIG } from "./config/audioConfig";
import { MOBILE_CONFIG, PLAYER_CONFIG } from "./config/controlsConfig";
import {
  ANIM_STATE_LOOP,
  ENEMY_ANIM_STATES,
  ENEMY_DEFS,
  type EnemyId,
} from "./config/enemiesConfig";
import { IMPOSTOR_CONFIG } from "./config/impostorConfig";
import { LOD_CONFIG } from "./config/lodConfig";
import { RENDERER_CONFIG } from "./config/rendererConfig";
import { UI_CONFIG } from "./config/uiConfig";
import {
  GRID_CONFIG,
  SCENE_CONFIG,
  computeEnemyGridDimensions,
} from "./config/worldConfig";
import { AudioPoolManager } from "./core/audio";
import {
  bakeImpostorAtlas,
  type BakedImpostorAtlas,
} from "./core/impostors";
import {
  detectDevice,
  MobileControls,
  PlayerController,
} from "./core/input";
import {
  SkinnedBatchedMeshLod,
  type SkinnedLodTierConfig,
} from "./core/lod";
import {
  bakeCombinedAnimations,
  type CombinedBakedAnimations,
} from "./core/skinning";
import { loadAllDemoAssets, type LoadedAssets } from "./loaders/AssetLoader";
import { EnemySystem } from "./systems/EnemySystem";
import { DemoUi } from "./ui/DemoUi";
import { createDemoScene, type DemoSceneHandle } from "./world/SceneSetup";
import { computeGroundSize, createHillShape } from "./world/Terrain";

interface ActiveSession {
  sceneHandle: DemoSceneHandle;
  baked: CombinedBakedAnimations;
  batchedMesh: SkinnedBatchedMeshLod;
  playerController: PlayerController;
  audioPool: AudioPoolManager<EnemyId>;
  enemySystem: EnemySystem;
  gridCols: number;
  gridRows: number;
}

export class DemoApp {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly ui: DemoUi;
  private readonly device = detectDevice({
    coarsePointerMediaQuery: MOBILE_CONFIG.coarsePointerMediaQuery,
    iosPattern: MOBILE_CONFIG.userAgentPatterns.ios,
    mobilePattern: MOBILE_CONFIG.userAgentPatterns.mobile,
    iPadDesktopPattern: MOBILE_CONFIG.userAgentPatterns.iPadDesktop,
  });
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
          onLook: (dx, dy) =>
            this.session?.playerController.applyTouchLook(dx, dy),
        },
        {
          device: this.device,
          requireFullscreen: MOBILE_CONFIG.requireFullscreen,
          fullscreenNavigationUI: MOBILE_CONFIG.fullscreenNavigationUI,
          lockOrientation: MOBILE_CONFIG.lockOrientation,
          portraitMediaQuery: MOBILE_CONFIG.portraitMediaQuery,
          gate: {
            strings: UI_CONFIG.strings.mobileGate,
            classes: {
              root: UI_CONFIG.classes.mobileGate,
              card: UI_CONFIG.classes.mobileGateCard,
              icon: UI_CONFIG.classes.mobileGateIcon,
              title: UI_CONFIG.classes.mobileGateTitle,
              text: UI_CONFIG.classes.mobileGateText,
              hint: UI_CONFIG.classes.mobileGateHint,
              rotating: UI_CONFIG.classes.mobileGateRotating,
              hidden: UI_CONFIG.classes.hidden,
            },
          },
          joystick: {
            radius: MOBILE_CONFIG.joystickRadius,
            knobRatio: MOBILE_CONFIG.joystickKnobRatio,
            deadZone: MOBILE_CONFIG.joystickDeadZone,
            classes: {
              zone: UI_CONFIG.classes.joystickZone,
              base: UI_CONFIG.classes.joystickBase,
              knob: UI_CONFIG.classes.joystickKnob,
              active: UI_CONFIG.classes.joystickActive,
              hidden: UI_CONFIG.classes.hidden,
            },
          },
          lookPad: {
            classes: {
              zone: UI_CONFIG.classes.lookZone,
              hidden: UI_CONFIG.classes.hidden,
            },
          },
        },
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
    const { batchedMesh, sceneHandle, gridCols, gridRows } = this.session;
    this.ui.updateHud({
      fps,
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      totalEnemies: batchedMesh.activeCount,
      cols: gridCols,
      rows: gridRows,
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
    let currentAudioPool: AudioPoolManager<EnemyId> | null = null;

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

        const rigInputs = ENEMY_DEFS.map((def) => {
          const gltf = assets.enemyGlbs.get(def.id);
          if (!gltf || !gltf.scene) {
            throw new Error(`[DemoApp] Missing GLTF for "${def.id}"`);
          }
          return {
            id: def.id,
            root: gltf.scene,
            animations: gltf.animations ?? [],
            texLayer: def.texLayer,
            targetHeight: def.targetHeight,
            clips: ENEMY_ANIM_STATES.map((state) => ({
              name: state,
              aliases: def.clipAliases[state],
              loop: ANIM_STATE_LOOP[state],
              speed: def.clipSpeeds[state],
            })),
          };
        });

        baked = bakeCombinedAnimations(rigInputs, {
          fps: ANIMATION_CONFIG.bakeFps,
          dynamicRowCount: ANIMATION_CONFIG.dynamicPoseRows,
          lodInfluences: LOD_CONFIG.tiers.map((t) => t.influences),
          jointScaleEpsilon: ANIMATION_CONFIG.jointScaleEpsilon,
          lodMatrixCompareEpsilon: ANIMATION_CONFIG.lodMatrixCompareEpsilon,
          minClipDurationSec: ANIMATION_CONFIG.minClipDurationSec,
          minSourceHeightEpsilon: ANIMATION_CONFIG.minSourceHeightEpsilon,
          skinWeightSumEpsilon: ANIMATION_CONFIG.skinWeightSumEpsilon,
          boundsPaddingFactor: ANIMATION_CONFIG.boundsPaddingFactor,
          translationTexelW: ANIMATION_CONFIG.translationTexelW,
          boneTextureName: ANIMATION_CONFIG.boneTextureName,
        });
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

        impostorAtlas = bakeImpostorAtlas(this.renderer, baked, {
          diffuseMap: assets.enemiesDiffuseArray,
          useMapArray: true,
          cellSize: IMPOSTOR_CONFIG.cellSize,
          maxAtlasSize: IMPOSTOR_CONFIG.maxAtlasSize,
          azimuthCount: IMPOSTOR_CONFIG.azimuthCount,
          elevationsDeg: IMPOSTOR_CONFIG.elevationsDeg,
          framesPerClip: IMPOSTOR_CONFIG.framesPerState,
          quadSizeFactor: IMPOSTOR_CONFIG.quadSizeFactor,
          bakeCameraDistance: IMPOSTOR_CONFIG.bakeCameraDistance,
          bakeCameraNear: IMPOSTOR_CONFIG.bakeCameraNear,
          bakeCameraFar: IMPOSTOR_CONFIG.bakeCameraFar,
          bakeSourceLod: IMPOSTOR_CONFIG.bakeSourceLod,
          bakeClearColor: IMPOSTOR_CONFIG.bakeClearColor,
          minPlaybackDurationSec: ANIMATION_CONFIG.minPlaybackDurationSec,
          atlasTextureName: IMPOSTOR_CONFIG.names.atlasTexture,
          lighting: {
            hemiLight: SCENE_CONFIG.hemiLight,
            dirLight: SCENE_CONFIG.dirLight,
          },
        });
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

      const totalEnemies = enemiesPerType * ENEMY_DEFS.length;
      const halfWorld = Math.max(
        Math.max(gridDims.gridWidth, gridDims.gridDepth) * 0.5 +
          GRID_CONFIG.chunkBoundsPadding,
        groundSize * 0.5,
      );
      const hillRadiusSq = hill.radius > 0 ? hill.radius * hill.radius : 0;

      const tiers: SkinnedLodTierConfig[] = LOD_CONFIG.tiers.map((t) => ({
        budget: this.device.isTouch ? t.mobileBudget : t.desktopBudget,
        material: t.material,
        influences: t.influences,
        crossfade: t.crossfade,
        color: t.color,
        roughness: t.roughness,
        metalness: t.metalness,
        envMapIntensity: t.envMapIntensity,
      }));

      const batchedMesh = new SkinnedBatchedMeshLod({
        maxInstances: totalEnemies,
        baked,
        tiers,
        diffuseMap: assets.enemiesDiffuseArray,
        useMapArray: true,
        lodDistancesByType: ENEMY_DEFS.map((d) => d.lodDistances),
        impostorAtlas,
        impostorMaterialOptions: {
          elevationSwitchDeg: IMPOSTOR_CONFIG.elevationSwitchDeg,
          alphaTest: IMPOSTOR_CONFIG.alphaTest,
          mipBias: IMPOSTOR_CONFIG.mipBias,
          atlasTexelPad: IMPOSTOR_CONFIG.atlasTexelPad,
        },
        chunkGrid: {
          chunkSize: LOD_CONFIG.chunkSize,
          halfWorldSize: halfWorld,
          defaultMinY: LOD_CONFIG.chunkMinY,
          defaultMaxY: LOD_CONFIG.maxEnemyHeightMargin,
          getChunkMaxY: (minX, maxX, minZ, maxZ) => {
            if (hillRadiusSq <= 0) return LOD_CONFIG.maxEnemyHeightMargin;
            const dx =
              hill.centerX < minX
                ? minX - hill.centerX
                : hill.centerX > maxX
                  ? hill.centerX - maxX
                  : 0;
            const dz =
              hill.centerZ < minZ
                ? minZ - hill.centerZ
                : hill.centerZ > maxZ
                  ? hill.centerZ - maxZ
                  : 0;
            const dSq = dx * dx + dz * dz;
            if (dSq >= hillRadiusSq) return LOD_CONFIG.maxEnemyHeightMargin;
            const t = 1 - Math.sqrt(dSq) / hill.radius;
            return (
              hill.height * t * t * (3 - 2 * t) +
              LOD_CONFIG.maxEnemyHeightMargin
            );
          },
        },
        hysteresisFactor: LOD_CONFIG.hysteresisFactor,
        minHysteresisFactor: LOD_CONFIG.minHysteresisFactor,
        compactDistMarginSq: LOD_CONFIG.compactDistMarginSq,
        maxFrameDt: ANIMATION_CONFIG.maxFrameDt,
        minPlaybackDurationSec: ANIMATION_CONFIG.minPlaybackDurationSec,
        adaptiveLod: LOD_CONFIG.adaptiveLod,
        names: {
          compactInstanceTexPrefix: LOD_CONFIG.names.compactInstanceTexPrefix,
          batchedEnemyPrefix: LOD_CONFIG.names.batchedEnemyPrefix,
          impostorMesh: IMPOSTOR_CONFIG.names.impostorMesh,
        },
      });
      currentBatchedMesh = batchedMesh;

      const halfCols = (gridDims.cols - 1) * 0.5;
      const halfRows = (gridDims.rows - 1) * 0.5;
      const typeCount = ENEMY_DEFS.length;
      for (let i = 0; i < totalEnemies; i++) {
        const col = i % gridDims.cols;
        const row = Math.floor(i / gridDims.cols);
        const typeIdx = col % typeCount;
        const x = (col - halfCols) * GRID_CONFIG.spacing;
        const z = (row - halfRows) * GRID_CONFIG.spacing;
        batchedMesh.spawnInstance(i, typeIdx, x, 0, z, 0);
      }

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
        {
          groundSize: sceneHandle.groundSize,
          spawnX: PLAYER_CONFIG.spawnX,
          spawnZ: playerSpawnZ,
          terrainHeight: sceneHandle.terrainHeight,
          pointerLockEnabled: !this.device.isTouch,
          eyeHeight: PLAYER_CONFIG.eyeHeight,
          walkSpeed: PLAYER_CONFIG.walkSpeed,
          sprintSpeed: PLAYER_CONFIG.sprintSpeed,
          mouseSensitivity: PLAYER_CONFIG.mouseSensitivity,
          touchLookSensitivity: MOBILE_CONFIG.touchLookSensitivity,
          initialPitch: PLAYER_CONFIG.initialPitch,
          pitchClampMargin: PLAYER_CONFIG.pitchClampMargin,
          boundaryPadding: PLAYER_CONFIG.boundaryPadding,
          minHalfBound: PLAYER_CONFIG.minHalfBound,
          cameraRotationOrder: RENDERER_CONFIG.cameraRotationOrder,
          keys: PLAYER_CONFIG.keys,
        },
      );
      currentPlayerController = playerController;
      playerController.setEnabled(!this.paused);

      const audioPool = new AudioPoolManager<EnemyId>(
        sceneHandle.camera,
        assets.attackSounds,
        {
          maxVoicesPerType: AUDIO_CONFIG.maxVoicesPerType,
          minIntervalSec: AUDIO_CONFIG.minIntervalSec,
          volume: AUDIO_CONFIG.volume,
          playbackRateMin: AUDIO_CONFIG.playbackRateMin,
          playbackRateRange: AUDIO_CONFIG.playbackRateRange,
          voiceVolumeMin: AUDIO_CONFIG.voiceVolumeMin,
          voiceVolumeRange: AUDIO_CONFIG.voiceVolumeRange,
        },
      );
      currentAudioPool = audioPool;
      this.bindAudioUnlock(audioPool);

      const enemySystem = new EnemySystem(
        batchedMesh,
        baked,
        audioPool,
        sceneHandle.terrainHeight,
        ENEMY_DEFS,
      );

      batchedMesh.updateLodAndSync(sceneHandle.camera);
      this.renderer.compile(sceneHandle.scene, sceneHandle.camera);
      batchedMesh.primeRender(this.renderer);

      this.session = {
        sceneHandle,
        baked,
        batchedMesh,
        playerController,
        audioPool,
        enemySystem,
        gridCols: gridDims.cols,
        gridRows: gridDims.rows,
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

  private bindAudioUnlock(audioPool: AudioPoolManager<EnemyId>): void {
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
