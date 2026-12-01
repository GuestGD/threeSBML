export type EnemyId = "mutant" | "soldier" | "zombie";

export type EnemyAnimState = "dance" | "chase" | "attack";

export interface EnemyDef {
  readonly id: EnemyId;
  readonly label: string;
  readonly glbPath: string;
  /** Layer index inside enemiesDiffuseArray.ktx2 */
  readonly texLayer: number;
  readonly attackSoundPath: string;
  readonly targetHeight: number;
  /** Distance thresholds (meters) switching LOD0 -> LOD1 -> LOD2 */
  readonly lodDistances: readonly [number, number];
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
    id: "mutant",
    label: "Mutant",
    glbPath: "assets/enemies/mutant.glb",
    texLayer: 0,
    attackSoundPath: "assets/sounds/mutantAttack.mp3",
    targetHeight: 1.95,
    lodDistances: [16, 48],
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
    id: "soldier",
    label: "Soldier",
    glbPath: "assets/enemies/soldier.glb",
    texLayer: 1,
    attackSoundPath: "assets/sounds/soldierAttack.mp3",
    targetHeight: 1.85,
    lodDistances: [16, 48],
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
    id: "zombie",
    label: "Zombie",
    glbPath: "assets/enemies/zombie.glb",
    texLayer: 2,
    attackSoundPath: "assets/sounds/zombieAttack.mp3",
    targetHeight: 1.85,
    lodDistances: [16, 48],
    clipAliases: {
      dance: ["dance", "idle"],
      chase: ["run", "walk"],
      attack: ["attack", "bite", "swipe"],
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
    max: 1000,
    default: 100,
    step: 10,
  },
  animation: {
    bakeFps: 30,
    crossfadeDuration: 0.18,
  },
  grid: {
    /** Distance between neighboring enemies in meters */
    spacing: 3.2,
    /** Extra walkable ground margin around the enemy square */
    groundMargin: 45,
    /** UV repeat per meter for groundDiff / groundNorm */
    groundTextureRepeatPerMeter: 0.25,
    /** Normal map scale for ground material */
    groundNormalScale: 1.2,
  },
  player: {
    eyeHeight: 1.65,
    walkSpeed: 8.0,
    sprintSpeed: 15.0,
    mouseSensitivity: 0.0022,
    spawnPaddingFromGrid: 12.0,
  },
  ai: {
    aggroRadius: 14.0,
    deaggroRadius: 22.0,
    attackRange: 2.1,
    chaseSpeed: 3.8,
    turnSpeed: 8.5,
    attackCooldown: 1.1,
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
} as const;