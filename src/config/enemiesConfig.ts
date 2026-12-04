export type EnemyId = "mutant" | "soldier" | "zombie";

export const ENEMY_ANIM_STATES = ["dance", "chase", "attack"] as const;

export type EnemyAnimState = (typeof ENEMY_ANIM_STATES)[number];

export const ANIM_STATE_COUNT = ENEMY_ANIM_STATES.length;

export const ANIM_STATE_INDEX: Readonly<Record<EnemyAnimState, number>> = {
  dance: 0,
  chase: 1,
  attack: 2,
};

export const ANIM_STATE_LOOP: Readonly<Record<EnemyAnimState, boolean>> = {
  dance: true,
  chase: true,
  attack: false,
};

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

/** Slider bounds: number of enemies PER type (total = countPerType * ENEMY_DEFS.length) */
export const ENEMIES_PER_TYPE_CONFIG = {
  min: 10,
  max: 10000,
  default: 100,
  step: 10,
  /** Preset used on touch devices: phones cannot carry the desktop crowd. */
  mobileDefault: 50,
  /** Upper bound offered by the slider on touch devices. */
  mobileMax: 10000,
} as const;
