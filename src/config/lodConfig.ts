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

const STANDARD_PBR_DEFAULTS = {
  roughness: 0.78,
  metalness: 0.08,
  envMapIntensity: 0.9,
} as const;

export const LOD_CONFIG = {
  /** Size of spatial chunk in meters (culling + AI broadphase) */
  chunkSize: 20,
  /** Minimum Y of spatial chunk AABB, in meters */
  chunkMinY: -1,
  /** Height margin above the hill when building chunk AABB, in meters */
  maxEnemyHeightMargin: 6,
  /** Bonus (multiplier < 1) to distSq for enemies already at <= current LOD to prevent flickering */
  hysteresisFactor: 0.82,
  /** Safety lower bound for hysteresisFactor */
  minHysteresisFactor: 0.05,
  /** Extra squared-distance margin beyond the furthest compact LOD threshold */
  compactDistMarginSq: 1,
  /** Resource name prefixes used by SkinnedBatchedMeshLod */
  names: {
    compactInstanceTexPrefix: "compactInstanceDataLod",
    bgInstanceTex: "bgInstanceDataTexture",
    batchedEnemyPrefix: "enemyLod",
  },
  /** Declarative description of LOD levels (last applies to all higher levels) */
  tiers: [
    {
      desktopBudget: 48,
      mobileBudget: 16,
      material: "standard",
      influences: 4,
      crossfade: true,
      ...STANDARD_PBR_DEFAULTS,
    },
    {
      desktopBudget: 180,
      mobileBudget: 64,
      material: "standard",
      influences: 2,
      crossfade: false,
      ...STANDARD_PBR_DEFAULTS,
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
} as const;
