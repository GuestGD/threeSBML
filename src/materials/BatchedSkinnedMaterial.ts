import * as THREE from "three";
import {
  ANIMATION_CONFIG,
  BONE_TEXELS_PER_BONE,
  INSTANCE_DATA_TEX_MASK,
  INSTANCE_DATA_TEX_SHIFT,
  INSTANCE_DATA_TEX_WIDTH,
  SKINNING_ATTRS,
  SKINNING_SHADER_CONFIG,
} from "../config/animationConfig";
import type { LodMaterialTier } from "../config/lodConfig";

export { INSTANCE_DATA_TEX_WIDTH };

function toGlslFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

export interface BatchedSkinnedMaterialOptions {
  boneTexture: THREE.DataTexture;
  instanceDataTexture: THREE.DataTexture;
  influenceCount: 1 | 2 | 4;
  useDynamicPose: boolean;
  typeCount: number;
  stateCount: number;
  timeUniform: { value: number };
  clipDescUniform: { value: Float32Array };
  tier: LodMaterialTier;
  map?: THREE.Texture;
  color?: THREE.ColorRepresentation;
  roughness?: number;
  metalness?: number;
  envMapIntensity?: number;
}

export type BatchedSkinnedMaterial =
  | THREE.MeshStandardMaterial
  | THREE.MeshLambertMaterial
  | THREE.MeshBasicMaterial;

export function createBatchedSkinnedMaterial(
  options: BatchedSkinnedMaterialOptions,
): BatchedSkinnedMaterial {
  const {
    boneTexture,
    instanceDataTexture,
    influenceCount,
    useDynamicPose,
    typeCount,
    stateCount,
    timeUniform,
    clipDescUniform,
    tier,
    map,
    color,
    roughness,
    metalness,
    envMapIntensity,
  } = options;

  const declaredWidth = (options as { instanceDataTexWidth?: number }).instanceDataTexWidth;
  if (declaredWidth !== undefined && declaredWidth !== INSTANCE_DATA_TEX_WIDTH) {
    throw new Error(
      `instanceDataTexWidth must be ${INSTANCE_DATA_TEX_WIDTH}, got ${declaredWidth}`,
    );
  }

  let material: BatchedSkinnedMaterial;
  const skinNormals = tier !== "basic";

  if (tier === "standard") {
    const params: THREE.MeshStandardMaterialParameters = {};
    if (map !== undefined) params.map = map;
    if (color !== undefined) params.color = color;
    if (roughness !== undefined) params.roughness = roughness;
    if (metalness !== undefined) params.metalness = metalness;
    if (envMapIntensity !== undefined) params.envMapIntensity = envMapIntensity;
    material = new THREE.MeshStandardMaterial(params);
  } else if (tier === "lambert") {
    const params: THREE.MeshLambertMaterialParameters = {};
    if (map !== undefined) params.map = map;
    if (color !== undefined) params.color = color;
    material = new THREE.MeshLambertMaterial(params);
  } else {
    const params: THREE.MeshBasicMaterialParameters = {};
    if (map !== undefined) params.map = map;
    if (color !== undefined) params.color = color;
    material = new THREE.MeshBasicMaterial(params);
  }

  const sh = SKINNING_SHADER_CONFIG;
  const u = sh.uniforms;
  const d = sh.defines;
  const v = sh.varyings;
  const attrs = SKINNING_ATTRS;
  const minPlayDurGlsl = toGlslFloat(ANIMATION_CONFIG.minPlaybackDurationSec);
  const minNormLenSqGlsl = toGlslFloat(sh.minNormalLenSq);
  const dynThresholdGlsl = toGlslFloat(sh.dynamicPoseSentinelThreshold);

  material.defines = material.defines ?? {};
  material.defines[d.useMapArray] = 1;
  material.defines[d.skinInfluences] = influenceCount;
  const clipDescCount = Math.max(1, typeCount * stateCount);
  material.defines[d.clipDescCount] = clipDescCount;
  if (useDynamicPose) material.defines[d.useDynamicPose] = 1;
  if (skinNormals) material.defines[d.skinNormals] = 1;

  material.customProgramCacheKey = () =>
    `${sh.cacheKeyPrefix}_${tier}_${useDynamicPose ? "dyn" : "static"}_${influenceCount}_${clipDescCount}`;

  const _boneUniform = { value: boneTexture };
  const _instanceUniform = { value: instanceDataTexture };
  const _timeUniform = timeUniform;
  const _clipDescUniform = clipDescUniform;

  material.onBeforeCompile = (shader) => {
    shader.uniforms[u.boneTexture] = _boneUniform;
    shader.uniforms[u.instanceDataTexture] = _instanceUniform;
    shader.uniforms[u.time] = _timeUniform;
    shader.uniforms[u.clipDesc] = _clipDescUniform;

    shader.vertexShader = shader.vertexShader.replace(
      "#include <batching_pars_vertex>",
      `#include <batching_pars_vertex>

attribute vec4 ${attrs.skinIndex};
attribute vec4 ${attrs.skinWeight};

uniform highp sampler2D ${u.boneTexture};
uniform highp sampler2D ${u.instanceDataTexture};
uniform float ${u.time};
uniform vec4 ${u.clipDesc}[${d.clipDescCount}];

flat varying int ${v.mapLayer};

#ifdef ${d.skinNormals}
mat3 quatToMat3(vec4 q) {
  float x2 = q.x + q.x;
  float y2 = q.y + q.y;
  float z2 = q.z + q.z;
  float xx = q.x * x2;
  float xy = q.x * y2;
  float xz = q.x * z2;
  float yy = q.y * y2;
  float yz = q.y * z2;
  float zz = q.z * z2;
  float wx = q.w * x2;
  float wy = q.w * y2;
  float wz = q.w * z2;
  return mat3(
    1.0 - (yy + zz), xy + wz, xz - wy,
    xy - wz, 1.0 - (xx + zz), yz + wx,
    xz + wy, yz - wx, 1.0 - (xx + yy)
  );
}
#else
vec3 rotateByQuat(vec4 q, vec3 v) {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}
#endif

void fetchBone(int boneIndex, int row, out vec4 q, out vec3 t) {
  int xq = boneIndex * ${BONE_TEXELS_PER_BONE};
  q = texelFetch(${u.boneTexture}, ivec2(xq, row), 0);
  t = texelFetch(${u.boneTexture}, ivec2(xq + 1, row), 0).xyz;
}
`,
    );

    shader.vertexShader = shader.vertexShader.replace(
      "#include <batching_vertex>",
      `#ifdef USE_BATCHING
  int g_instId = int(getIndirectIndex(gl_DrawID) + 0.5);
  mat4 batchingMatrix = getBatchingMatrix(float(g_instId));
#endif`,
    );

    if (skinNormals) {
      shader.vertexShader = shader.vertexShader.replace(
        "#include <beginnormal_vertex>",
        `#include <beginnormal_vertex>

#ifdef USE_BATCHING
  vec4 g_inst = texelFetch(
    ${u.instanceDataTexture},
    ivec2(g_instId & ${INSTANCE_DATA_TEX_MASK}, g_instId >> ${INSTANCE_DATA_TEX_SHIFT}),
    0
  );

  vec4 g_desc = ${u.clipDesc}[int(g_inst.z + 0.5)];
  float g_prog = max(0.0, ${u.time} - g_inst.y) / max(g_desc.z, ${minPlayDurGlsl});
  g_prog = mix(clamp(g_prog, 0.0, 1.0), fract(g_prog), g_desc.w);
  int g_frame = int(g_desc.x + 0.5) + int(floor(g_prog * g_desc.y));

  #ifdef ${d.useDynamicPose}
    int g_row = g_inst.x >= ${dynThresholdGlsl} ? int(g_inst.x + 0.5) : g_frame;
  #else
    int g_row = g_frame;
  #endif

  ${v.mapLayer} = int(g_inst.w + 0.5);

  vec4 gq;
  vec3 gt;
  mat3 gMat;

  fetchBone(int(${attrs.skinIndex}.x + 0.5), g_row, gq, gt);
  gMat = quatToMat3(gq);
  #if ${d.skinInfluences} == 1
    vec3 skinnedNormal = gMat * objectNormal;
    vec3 skinnedPos = gMat * position + gt;
  #else
    vec3 skinnedNormal = (gMat * objectNormal) * ${attrs.skinWeight}.x;
    vec3 skinnedPos = (gMat * position + gt) * ${attrs.skinWeight}.x;
  #endif
  #if ${d.skinInfluences} >= 2
    if (${attrs.skinWeight}.y > 0.0) {
      fetchBone(int(${attrs.skinIndex}.y + 0.5), g_row, gq, gt);
      gMat = quatToMat3(gq);
      skinnedNormal += (gMat * objectNormal) * ${attrs.skinWeight}.y;
      skinnedPos += (gMat * position + gt) * ${attrs.skinWeight}.y;
    }
  #endif
  #if ${d.skinInfluences} >= 4
    if (${attrs.skinWeight}.z > 0.0) {
      fetchBone(int(${attrs.skinIndex}.z + 0.5), g_row, gq, gt);
      gMat = quatToMat3(gq);
      skinnedNormal += (gMat * objectNormal) * ${attrs.skinWeight}.z;
      skinnedPos += (gMat * position + gt) * ${attrs.skinWeight}.z;
    }
    if (${attrs.skinWeight}.w > 0.0) {
      fetchBone(int(${attrs.skinIndex}.w + 0.5), g_row, gq, gt);
      gMat = quatToMat3(gq);
      skinnedNormal += (gMat * objectNormal) * ${attrs.skinWeight}.w;
      skinnedPos += (gMat * position + gt) * ${attrs.skinWeight}.w;
    }
  #endif

  float normLenSq = dot(skinnedNormal, skinnedNormal);
  objectNormal = normLenSq > ${minNormLenSqGlsl} ? skinnedNormal * inversesqrt(normLenSq) : objectNormal;
#else
  ${v.mapLayer} = 0;
#endif
`,
      );
    }

    if (!skinNormals) {
      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
#ifdef USE_BATCHING
  vec4 g_inst = texelFetch(
    ${u.instanceDataTexture},
    ivec2(g_instId & ${INSTANCE_DATA_TEX_MASK}, g_instId >> ${INSTANCE_DATA_TEX_SHIFT}),
    0
  );

  vec4 g_desc = ${u.clipDesc}[int(g_inst.z + 0.5)];
  float g_prog = max(0.0, ${u.time} - g_inst.y) / max(g_desc.z, ${minPlayDurGlsl});
  g_prog = mix(clamp(g_prog, 0.0, 1.0), fract(g_prog), g_desc.w);
  int g_frame = int(g_desc.x + 0.5) + int(floor(g_prog * g_desc.y));

  #ifdef ${d.useDynamicPose}
    int g_row = g_inst.x >= ${dynThresholdGlsl} ? int(g_inst.x + 0.5) : g_frame;
  #else
    int g_row = g_frame;
  #endif

  ${v.mapLayer} = int(g_inst.w + 0.5);

  vec4 gq;
  vec3 gt;

  fetchBone(int(${attrs.skinIndex}.x + 0.5), g_row, gq, gt);
  #if ${d.skinInfluences} == 1
    vec3 skinnedPos = rotateByQuat(gq, position) + gt;
  #else
    vec3 skinnedPos = (rotateByQuat(gq, position) + gt) * ${attrs.skinWeight}.x;
  #endif
  #if ${d.skinInfluences} >= 2
    if (${attrs.skinWeight}.y > 0.0) {
      fetchBone(int(${attrs.skinIndex}.y + 0.5), g_row, gq, gt);
      skinnedPos += (rotateByQuat(gq, position) + gt) * ${attrs.skinWeight}.y;
    }
  #endif
  #if ${d.skinInfluences} >= 4
    if (${attrs.skinWeight}.z > 0.0) {
      fetchBone(int(${attrs.skinIndex}.z + 0.5), g_row, gq, gt);
      skinnedPos += (rotateByQuat(gq, position) + gt) * ${attrs.skinWeight}.z;
    }
    if (${attrs.skinWeight}.w > 0.0) {
      fetchBone(int(${attrs.skinIndex}.w + 0.5), g_row, gq, gt);
      skinnedPos += (rotateByQuat(gq, position) + gt) * ${attrs.skinWeight}.w;
    }
  #endif

  transformed = skinnedPos;
#else
  ${v.mapLayer} = 0;
#endif
`,
      );
    } else {
      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
#ifdef USE_BATCHING
  transformed = skinnedPos;
#endif`,
      );
    }

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <map_pars_fragment>",
      `flat varying int ${v.mapLayer};

#ifdef USE_MAP
  #ifdef ${d.useMapArray}
    uniform sampler2DArray map;
  #else
    uniform sampler2D map;
  #endif
#endif
`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <map_fragment>",
      `#ifdef USE_MAP
  #ifdef ${d.useMapArray}
    vec4 sampledDiffuseColor = texture(map, vec3(vMapUv, float(${v.mapLayer})));
  #else
    vec4 sampledDiffuseColor = texture2D(map, vMapUv);
  #endif
  diffuseColor *= sampledDiffuseColor;
#endif
`,
    );
  };

  return material;
}