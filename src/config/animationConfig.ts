export const INSTANCE_DATA_TEX_WIDTH = 256;
if ((INSTANCE_DATA_TEX_WIDTH & (INSTANCE_DATA_TEX_WIDTH - 1)) !== 0) {
  throw new Error(
    `INSTANCE_DATA_TEX_WIDTH must be a power of 2, got ${INSTANCE_DATA_TEX_WIDTH}`,
  );
}
export const INSTANCE_DATA_TEX_SHIFT = Math.log2(INSTANCE_DATA_TEX_WIDTH);
export const INSTANCE_DATA_TEX_MASK = INSTANCE_DATA_TEX_WIDTH - 1;

export const LOCAL_BONE_STRIDE = 10; // quat(4) + pos(3) + scale(3)
export const BONE_TEXELS_PER_BONE = 2;
export const BONE_TEX_FLOATS_PER_BONE = BONE_TEXELS_PER_BONE * 4;
export const WORLD_MATRIX_STRIDE = 12;
export const INVERSE_BIND_MATRIX_STRIDE = 16;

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
   * bone texture. Used by the CPU pose blender for near-LOD crossfades.
   */
  dynamicPoseRows: 64,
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
