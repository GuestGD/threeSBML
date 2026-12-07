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

export const DEFAULT_SKINNING_ATTRS = {
  position: "position",
  normal: "normal",
  uv: "uv",
  skinIndex: "skinIndex",
  skinWeight: "skinWeight",
} as const;

export const DEFAULT_BAKE_CONFIG = {
  bakeFps: 30,
  minClipDurationSec: 0.001,
  minPlaybackDurationSec: 1e-5,
  translationTexelW: 1.0,
  jointScaleEpsilon: 1e-3,
  lodMatrixCompareEpsilon: 1e-4,
  minSourceHeightEpsilon: 1e-5,
  skinWeightSumEpsilon: 1e-6,
  boundsPaddingFactor: 0.5,
  boneTextureName: "combinedBoneTexture",
  lodInfluences: [4, 2, 1] as readonly (1 | 2 | 4)[],
} as const;

export const DEFAULT_SKINNING_SHADER_CONFIG = {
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