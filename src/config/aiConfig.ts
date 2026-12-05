import type { EnemyAnimState } from "./enemiesConfig";

export const AI_CONFIG = {
  initialState: "dance" as EnemyAnimState,
  aggroRadius: 14.0,
  deaggroRadius: 22.0,
  chaseSpeed: 3.8,
  turnSpeed: 8.5,
  minAttackRange: 0.1,
  attackCompleteThreshold: 0.999,
  minTurnDistSq: 1e-6,
  /** Normalized progress (0..1) of the attack clip when the sound plays */
  attackSoundProgress: 0.35,
  /** Personal separation radius between active enemies in meters */
  separationRadius: 1.15,
  /** Repulsion speed in meters/sec used to prevent stacking/overdraw */
  separationSpeed: 2.6,
  /** Max peer checks per enemy across surrounding spatial hash cells (O(N)) */
  maxSeparationChecks: 12,
} as const;
