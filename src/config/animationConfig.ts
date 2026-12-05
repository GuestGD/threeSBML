import { FloatType, NearestFilter, RGBAFormat } from "three";
import { LOD_CONFIG } from "./lodConfig";

export const INSTANCE_DATA_TEX_WIDTH = 256;
if ((INSTANCE_DATA_TEX_WIDTH & (INSTANCE_DATA_TEX_WIDTH - 1)) !== 0) {
  throw new Error(
    `INSTANCE_DATA_TEX_WIDTH must be a power of 2, got ${INSTANCE_DATA_TEX_WIDTH}`,
  );
}
export const INSTANCE_DATA_TEX_SHIFT = Math.log2(INSTANCE_DATA_TEX_WIDTH);
export const INSTANCE_DATA_TEX_MASK = INSTANCE_DATA_TEX_WIDTH - 1;

export const MATRIX4_STRIDE = 16;
export const LOCAL_BONE_STRIDE = 10; // quat(4) + pos(3) + scale(3)
export const BONE_TEXELS_PER_BONE = 2;
export const BONE_TEX_FLOATS_PER_BONE = BONE_TEXELS_PER_BONE * 4;
export const WORLD_MATRIX_STRIDE = 12;
export const INVERSE_BIND_MATRIX_STRIDE = MATRIX4_STRIDE;

const CROSSFADE_MAX_BUDGET_SUM = LOD_CONFIG.tiers.reduce(
  (sum, tier) => sum + (tier.crossfade ? (Math.max(tier.desktopBudget ?? 0, tier.mobileBudget ?? 0)) : 0),
  0,
);
const MIN_DYNAMIC_POSE_ROWS = 64;
const DYNAMIC_POSE_ROW_HEADROOM = 16;

export const ANIMATION_CONFIG = {
  bakeFps: 30,
  crossfadeDuration: 0.18,
  minCrossfadeDurationSec: 0.01,
  minClipDurationSec: 0.001,
  minPlaybackDurationSec: 1e-5,
  /** Golden-ratio phase offset to desynchronize initial idle loops */
  phaseDesyncStep: 0.61803398875,
  /** Max simulation delta per frame, shared by CPU and GPU. */
  maxFrameDt: 0.05,
  /**
   * Extra rows reserved above the static baked frames inside the shared
   * bone texture. Scaled from crossfade tier budgets with headroom.
   */
  dynamicPoseRows: Math.max(
    MIN_DYNAMIC_POSE_ROWS,
    CROSSFADE_MAX_BUDGET_SUM + DYNAMIC_POSE_ROW_HEADROOM,
  ),
  /** W-component stored in the bone translation texel */
  translationTexelW: 1.0,
  /** Allowed deviation from unit scale on baked joint matrices */
  jointScaleEpsilon: 1e-3,
  lodMatrixCompareEpsilon: 1e-4,
  minSourceHeightEpsilon: 1e-5,
  skinWeightSumEpsilon: 1e-6,
  lodDistanceExtrapolation: {
    fallbackBase: 16,
    minRatio: 0.5,
    minStep: 1,
  },
  /** Fraction of max bounding-box extent added as padding for animated poses */
  boundsPaddingFactor: 0.5,
  boneTextureName: "combinedBoneTexture",
} as const;

export const DATA_TEXTURE_CONFIG = {
  format: RGBAFormat,
  type: FloatType,
  minFilter: NearestFilter,
  magFilter: NearestFilter,
  generateMipmaps: false,
  flipY: false,
} as const;

export const SKINNING_ATTRS = {
  position: "position",
  normal: "normal",
  uv: "uv",
  skinIndex: "skinIndex",
  skinWeight: "skinWeight",
} as const;

export const SKINNING_SHADER_CONFIG = {
  cacheKeyPrefix: "batched_skinned",
  uniforms: {
    boneTexture: "boneTexture",
    instanceDataTexture: "instanceDataTexture",
    time: "uTime",
    clipDesc: "uClipDesc",
  },
  defines: {
    useMapArray: "USE_MAP_ARRAY",
    skinInfluences: "SKIN_INFLUENCES",
    clipDescCount: "CLIP_DESC_COUNT",
    useDynamicPose: "USE_DYNAMIC_POSE",
    skinNormals: "SKIN_NORMALS",
  },
  varyings: {
    mapLayer: "vMapLayer",
  },
  minNormalLenSq: 1e-12,
  dynamicPoseSentinelThreshold: -0.5,
} as const;
