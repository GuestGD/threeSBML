export type EnemyId = "mutant" | "soldier" | "zombie";

export type EnemyAnimState = "dance" | "chase" | "attack";

export type LodMaterialTier = "standard" | "lambert" | "basic";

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
  },
  grid: {
    /** Distance between neighboring enemies in meters */
    spacing: 3.2,
    /** Extra walkable ground margin around the enemy square */
    groundMargin: 58,
    /** Resolution (meters per sample) of the ground height LUT */
    groundHeightResolution: 0.5,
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
  },
  player: {
    eyeHeight: 1.65,
    walkSpeed: 8.0,
    sprintSpeed: 15.0,
    mouseSensitivity: 0.0022,
    spawnPaddingFromGrid: 12.0,
  },
  mobile: {
    /** Radius of the virtual joystick base, CSS pixels. */
    joystickRadius: 74,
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
  },
  renderer: {
    fov: 60,
    near: 0.1,
    far: 1200,
    toneMappingExposure: 1.0,
  },
  lod: {
    /** Размер пространственного чанка в метрах (куллинг + AI broadphase) */
    chunkSize: 20,
    /** Бюджеты одновременных инстансов для [LOD0, LOD1, LOD2] на десктопе (LOD3+ = безлимитный фон) */
    desktopBudgets: [48, 180, 900] as readonly number[],
    /** Бюджеты одновременных инстансов для [LOD0, LOD1, LOD2] на touch-устройствах */
    mobileBudgets: [16, 64, 320] as readonly number[],
    /** Бонус (множитель < 1) к distSq для врагов, уже находящихся на <= текущем LOD, чтобы не мигали */
    hysteresisFactor: 0.82,
    /** Тип материала для каждого LOD-уровня (последний применяется ко всем старшим уровням) */
    materialTiers: ["standard", "standard", "lambert", "basic"] as readonly LodMaterialTier[],
    /** Компенсирующий множитель яркости для unlit basic-материала (LOD3+) */
    basicLodColor: 0xc8c4be,
  },
} as const;
