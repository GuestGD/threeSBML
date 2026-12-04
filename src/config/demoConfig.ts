export type EnemyId = "mutant" | "soldier" | "zombie";

export const ENEMY_ANIM_STATES = ["dance", "chase", "attack"] as const;

export type EnemyAnimState = (typeof ENEMY_ANIM_STATES)[number];

export const ANIM_STATE_COUNT = ENEMY_ANIM_STATES.length;

export const ANIM_STATE_INDEX: Readonly<Record<EnemyAnimState, number>> = {
  dance: 0,
  chase: 1,
  attack: 2,
};

export type LodMaterialTier = "standard" | "lambert" | "basic";

export interface LodTierConfig {
  /** Maximum instances for LOD on desktop (`null` = unlimited background LOD) */
  readonly desktopBudget: number | null;
  /** Maximum instances for LOD on touch devices (`null` = unlimited background LOD) */
  readonly mobileBudget: number | null;
  readonly material: LodMaterialTier;
  readonly influences: 1 | 2 | 4;
  readonly crossfade: boolean;
  readonly color?: number;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly envMapIntensity?: number;
}

export interface GridDimensions {
  cols: number;
  rows: number;
  groupsPerRow: number;
  gridWidth: number;
  gridDepth: number;
}

export function computeEnemyGridDimensions(
  enemiesPerType: number,
  typeCount: number,
  spacing: number,
): GridDimensions {
  const total = enemiesPerType * typeCount;
  const groupsPerRow = Math.max(1, Math.round(Math.sqrt(total) / typeCount));
  const cols = groupsPerRow * typeCount;
  const rows = Math.ceil(total / cols);
  const gridWidth = Math.max(0, (cols - 1) * spacing);
  const gridDepth = Math.max(0, (rows - 1) * spacing);
  return { cols, rows, groupsPerRow, gridWidth, gridDepth };
}

export interface EnemyDef {
  readonly id: EnemyId;
  readonly label: string;
  readonly glbPath: string;
  /** Layer index inside enemiesDiffuseArray.ktx2 */
  readonly texLayer: number;
  readonly attackSoundPath: string;
  readonly targetHeight: number;
  /** Attack range in meters. Melee enemies use short ranges, ranged use long. */
  readonly attackRange: number;
  /**
   * Distance thresholds in meters for switching to the next LOD.
   * The baker derives the LOD count from the GLB meshes: configured entries
   * are used first, missing entries are extrapolated, extras are ignored.
   */
  readonly lodDistances: readonly number[];
  /** Clip name substrings matched case-insensitively against GLB clips */
  readonly clipAliases: Readonly<Record<EnemyAnimState, readonly string[]>>;
  readonly clipSpeeds: Readonly<Record<EnemyAnimState, number>>;
}

export const DECODER_PATHS = {
  basis: "basis/",
  draco: "draco/gltf/",
} as const;

export const SHARED_ASSETS = {
  enemiesDiffuseArray: "assets/enemies/enemiesDiffuseArray.ktx2",
  groundDiff: "assets/groundDiff.ktx2",
  groundNorm: "assets/groundNorm.ktx2",
  skyboxHdr: "assets/hdrSkybox/skybox1k.hdr",
} as const;

export const ENEMY_DEFS: readonly EnemyDef[] = [
  {
    id: "soldier",
    label: "Soldier",
    glbPath: "assets/enemies/soldier.glb",
    texLayer: 0,
    attackSoundPath: "assets/sounds/soldierAttack.mp3",
    targetHeight: 1.85,
    attackRange: 12.0,
    lodDistances: [14, 28, 46, 70],
    clipAliases: {
      dance: ["dance", "idle"],
      chase: ["run", "walk"],
      attack: ["attack", "shoot", "fire", "punch"],
    },
    clipSpeeds: {
      dance: 1.0,
      chase: 1.15,
      attack: 1.2,
    },
  },
  {
    id: "mutant",
    label: "Mutant",
    glbPath: "assets/enemies/mutant.glb",
    texLayer: 1,
    attackSoundPath: "assets/sounds/mutantAttack.mp3",
    targetHeight: 1.95,
    attackRange: 2.0,
    lodDistances: [12, 24, 40, 62],
    clipAliases: {
      dance: ["dance", "idle"],
      chase: ["run", "walk"],
      attack: ["attack", "hit", "punch", "slash"],
    },
    clipSpeeds: {
      dance: 1.0,
      chase: 1.15,
      attack: 1.2,
    },
  },

  {
    id: "zombie",
    label: "Zombie",
    glbPath: "assets/enemies/zombie.glb",
    texLayer: 2,
    attackSoundPath: "assets/sounds/zombieAttack.mp3",
    targetHeight: 1.85,
    attackRange: 2.7,
    lodDistances: [11, 22, 38, 58],
    clipAliases: {
      dance: ["dance", "idle"],
      chase: ["run", "walk"],
      attack: ["attack", "bite", "swipe", "punch"],
    },
    clipSpeeds: {
      dance: 1.0,
      chase: 1.15,
      attack: 1.2,
    },
  },
] as const;

export const DEMO_CONFIG = {
  /** Slider bounds: number of enemies PER type (total = countPerType * 3) */
  enemiesPerType: {
    min: 10,
    max: 10000,
    default: 100,
    step: 10,
    /** Preset used on touch devices: phones cannot carry the desktop crowd. */
    mobileDefault: 30,
    /** Upper bound offered by the slider on touch devices. */
    mobileMax: 300,
  },
  animation: {
    bakeFps: 30,
    crossfadeDuration: 0.18,
    /** Max simulation delta per frame, shared by CPU and GPU. */
    maxFrameDt: 0.05,
    /**
     * Extra rows reserved above the static baked frames inside the shared
     * bone texture. Used by the CPU pose blender for near-LOD crossfades.
     */
    dynamicPoseRows: 64,
    /** Allowed deviation from unit scale on baked joint matrices */
    jointScaleEpsilon: 1e-3,
    /** Fraction of max bounding-box extent added as padding for animated poses */
    boundsPaddingFactor: 0.5,
  },
  grid: {
    /** Distance between neighboring enemies in meters */
    spacing: 3.2,
    /** Extra walkable ground margin around the enemy square */
    groundMargin: 58,
    /** Minimum margin between the vantage hill outer edge and the ground edge */
    hillEdgeMargin: 4,
    /** Extra padding around the spawn grid for the spatial chunk bounds, in meters */
    chunkBoundsPadding: 128,
    /** UV repeat per meter for groundDiff / groundNorm */
    groundTextureRepeatPerMeter: 0.25,
    /** Normal map scale for ground material */
    groundNormalScale: 1.2,
  },
  hill: {
    /** Height of the vantage hill behind the player spawn, in meters */
    height: 10,
    /** Base radius of the hill, in meters */
    radius: 18,
    /** Distance from the player spawn to the hill center, in meters */
    distanceBehindSpawn: 24,
    /** Radial mesh resolution of the hill */
    segments: 96,
    rings: 40,
  },
  scene: {
    hemiLight: {
      skyColor: 0xdbe8ff,
      groundColor: 0x3b332b,
      intensity: 1.1,
    },
    dirLight: {
      color: 0xfff4e0,
      intensity: 2.2,
      position: [40, 70, 35] as readonly [number, number, number],
    },
    groundMaterial: {
      roughness: 0.88,
      metalness: 0.04,
      hillPolygonOffsetFactor: -2,
      hillPolygonOffsetUnits: -2,
    },
  },
  player: {
    eyeHeight: 1.65,
    walkSpeed: 8.0,
    sprintSpeed: 15.0,
    mouseSensitivity: 0.0022,
    spawnPaddingFromGrid: 12.0,
    initialPitch: -0.05,
    pitchClampMargin: 0.05,
    boundaryPadding: 2.0,
    keys: {
      forward: ["KeyW", "ArrowUp"] as readonly string[],
      backward: ["KeyS", "ArrowDown"] as readonly string[],
      left: ["KeyA", "ArrowLeft"] as readonly string[],
      right: ["KeyD", "ArrowRight"] as readonly string[],
      sprint: ["ShiftLeft", "ShiftRight"] as readonly string[],
    },
  },
  mobile: {
    /** Radius of the virtual joystick base, CSS pixels. */
    joystickRadius: 74,
    /** Knob radius relative to joystick base radius. */
    joystickKnobRatio: 0.42,
    /** Fraction of the stick travel ignored around the center. */
    joystickDeadZone: 0.14,
    /** Camera rotation in radians per CSS pixel of touch drag. */
    touchLookSensitivity: 0.005,
  },
  ai: {
    aggroRadius: 14.0,
    deaggroRadius: 22.0,
    chaseSpeed: 3.8,
    turnSpeed: 8.5,
    /** Normalized progress (0..1) of the attack clip when the sound plays */
    attackSoundProgress: 0.35,
  },
  audio: {
    maxVoicesPerType: 4,
    minIntervalSec: 0.12,
    volume: 0.55,
    playbackRateMin: 0.92,
    playbackRateRange: 0.16,
    voiceVolumeMin: 0.75,
    voiceVolumeRange: 0.25,
  },
  renderer: {
    fov: 60,
    near: 0.1,
    far: 1200,
    toneMappingExposure: 1.0,
    maxPixelRatioDesktop: 2,
    maxPixelRatioMobile: 1.5,
    maxAnisotropy: 8,
  },
  lod: {
    /** Size of spatial chunk in meters (culling + AI broadphase) */
    chunkSize: 20,
    /** Height margin above the hill when building chunk AABB, in meters */
    maxEnemyHeightMargin: 6,
    /** Bonus (multiplier < 1) to distSq for enemies already at <= current LOD to prevent flickering */
    hysteresisFactor: 0.82,
    /** Declarative description of LOD levels (last applies to all higher levels) */
    tiers: [
      {
        desktopBudget: 48,
        mobileBudget: 16,
        material: "standard",
        influences: 4,
        crossfade: true,
        roughness: 0.78,
        metalness: 0.08,
        envMapIntensity: 0.9,
      },
      {
        desktopBudget: 180,
        mobileBudget: 64,
        material: "standard",
        influences: 2,
        crossfade: false,
        roughness: 0.78,
        metalness: 0.08,
        envMapIntensity: 0.9,
      },
      {
        desktopBudget: 900,
        mobileBudget: 320,
        material: "lambert",
        influences: 1,
        crossfade: false,
      },
      {
        desktopBudget: null,
        mobileBudget: null,
        material: "basic",
        influences: 1,
        crossfade: false,
        color: 0xc8c4be,
      },
    ] as readonly LodTierConfig[],
  },
  ui: {
    hudUpdateIntervalSec: 0.25,
    strings: {
      title: "threeSBML — Skinned BatchedMesh LOD",
      subtitle:
        "Per-LOD THREE.BatchedMesh • 3 Enemy Types • Baked Quaternion Skinning • Texture2DArray • Auto LOD",
      enemiesPerTypeLabel: "Enemies per type",
      startButton: "START DEMO",
      loadingButton: "LOADING...",
      menuButton: "Menu / Change Count",
      loadingAssetsStatus: "Loading assets...",
      bakingStatus: "Baking skeletal animations...",
      touchHint: "Left stick to move • Drag the right side to look",
      desktopHint:
        "Click scene to lock mouse • WASD / Arrows to move • Shift to sprint • Esc to unlock",
    },
  },
} as const;
