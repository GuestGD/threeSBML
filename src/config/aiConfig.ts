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
  /** Concentric tactical surround rings around the player (16 slots × 3 rings = 48) */
  surroundRings: {
    slotsPerRing: 16,
    /** Ring 0 sits inside mutant (2.0 m) & zombie (2.7 m) attack ranges */
    radii: [1.65, 3.1, 4.6] as readonly number[],
    /** Angular stagger per ring in slot fractions (0.5 = half-sector stagger) */
    ringAngleStagger: 0.5,
    /** Max distance from assigned Ring 0 slot to start attacking (prevents stopping on wrong side) */
    ring0AttackArrivalRadius: 0.75,
    /** Distance threshold from Ring 1/2 or perimeter hold point to stop running */
    slotArrivalRadius: 0.45,
    /** Hysteresis distance from waiting point to resume chasing */
    slotLeaveRadius: 0.85,
    /** Alignment cosine below which a unit detours tangentially around the player to flank */
    flankAlignCos: 0.25,
    /** Radial clearance beyond Ring 0 while flanking around the player */
    flankDetourClearance: 1.35,
    /** Distance from player within which melee enemies claim ring slots */
    slotClaimRadius: 8.5,
    /** Max distance beyond a ring's own radius before releasing that ring slot to closer peers */
    ringReleaseMargin: 2.8,
    /** Max attackRange eligible for melee ring slots (ranged units stay at range) */
    maxMeleeRangeForSlots: 4.5,
    /** Tighter separation radius used for enemies anchored in ring slots */
    slotSeparationRadius: 0.58,
    /** Holding perimeter radius for overflow enemies when all 48 slots are occupied */
    overflowHoldRadius: 6.4,
  },
} as const;

if (
  (AI_CONFIG.separationHashSize & (AI_CONFIG.separationHashSize - 1)) !== 0
) {
  throw new Error(
    `AI_CONFIG.separationHashSize must be a power of 2, got ${AI_CONFIG.separationHashSize}`,
  );
}
