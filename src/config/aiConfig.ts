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
  /** Spatial hash table size for O(N) separation (must be power of 2) */
  separationHashSize: 2048,
  /** Minimum squared distance before falling back to golden-angle separation */
  minSeparationDistSq: 1e-6,
  /** Golden-angle fallback step (radians) when two enemies share exact coordinates */
  separationFallbackGoldenAngle: Math.PI * (3 - Math.sqrt(5)),
  /** Spatial hash prime multipliers for integer cell coordinates (X, Z) */
  separationHashPrimeX: 73856093,
  separationHashPrimeZ: 19349663,
} as const;

if (
  (AI_CONFIG.separationHashSize & (AI_CONFIG.separationHashSize - 1)) !== 0
) {
  throw new Error(
    `AI_CONFIG.separationHashSize must be a power of 2, got ${AI_CONFIG.separationHashSize}`,
  );
}
