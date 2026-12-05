import * as THREE from "three";
import {
  INSTANCE_DATA_TEX_MASK,
  INSTANCE_DATA_TEX_SHIFT,
  INSTANCE_DATA_TEX_WIDTH,
} from "../config/animationConfig";
import type { LodMaterialTier } from "../config/lodConfig";

export { INSTANCE_DATA_TEX_WIDTH };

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

  material.defines = material.defines ?? {};
  material.defines.USE_MAP_ARRAY = 1;
  material.defines.SKIN_INFLUENCES = influenceCount;
  const clipDescCount = Math.max(1, typeCount * stateCount);
  material.defines.CLIP_DESC_COUNT = clipDescCount;
  if (useDynamicPose) material.defines.USE_DYNAMIC_POSE = 1;
  if (skinNormals) material.defines.SKIN_NORMALS = 1;

  material.customProgramCacheKey = () =>
    `batched_skinned_${tier}_${useDynamicPose ? "dyn" : "static"}_${influenceCount}_${clipDescCount}`;

  const _boneUniform = { value: boneTexture };
  const _instanceUniform = { value: instanceDataTexture };
  const _timeUniform = timeUniform;
  const _clipDescUniform = clipDescUniform;

  material.onBeforeCompile = (shader) => {
    shader.uniforms.boneTexture = _boneUniform;
    shader.uniforms.instanceDataTexture = _instanceUniform;
    shader.uniforms.uTime = _timeUniform;
    shader.uniforms.uClipDesc = _clipDescUniform;

    shader.vertexShader = shader.vertexShader.replace(
      "#include <batching_pars_vertex>",
      `#include <batching_pars_vertex>

attribute vec4 skinIndex;
attribute vec4 skinWeight;

uniform highp sampler2D boneTexture;
uniform highp sampler2D instanceDataTexture;
uniform float uTime;
uniform vec4 uClipDesc[CLIP_DESC_COUNT];

flat varying int vMapLayer;

#ifdef SKIN_NORMALS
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
  int xq = boneIndex * 2;
  q = texelFetch(boneTexture, ivec2(xq, row), 0);
  t = texelFetch(boneTexture, ivec2(xq + 1, row), 0).xyz;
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
    instanceDataTexture,
    ivec2(g_instId & ${INSTANCE_DATA_TEX_MASK}, g_instId >> ${INSTANCE_DATA_TEX_SHIFT}),
    0
  );

  vec4 g_desc = uClipDesc[int(g_inst.z + 0.5)];
  float g_prog = max(0.0, uTime - g_inst.y) / max(g_desc.z, 1e-5);
  g_prog = mix(clamp(g_prog, 0.0, 1.0), fract(g_prog), g_desc.w);
  int g_frame = int(g_desc.x + 0.5) + int(floor(g_prog * g_desc.y));

  #ifdef USE_DYNAMIC_POSE
    int g_row = g_inst.x >= -0.5 ? int(g_inst.x + 0.5) : g_frame;
  #else
    int g_row = g_frame;
  #endif

  vMapLayer = int(g_inst.w + 0.5);

  vec4 gq;
  vec3 gt;
  mat3 gMat;
  vec3 skinnedNormal = vec3(0.0);
  vec3 skinnedPos = vec3(0.0);

  fetchBone(int(skinIndex.x + 0.5), g_row, gq, gt);
  gMat = quatToMat3(gq);
  skinnedNormal += (gMat * objectNormal) * skinWeight.x;
  skinnedPos += (gMat * position + gt) * skinWeight.x;
  #if SKIN_INFLUENCES >= 2
    if (skinWeight.y > 0.0) {
      fetchBone(int(skinIndex.y + 0.5), g_row, gq, gt);
      gMat = quatToMat3(gq);
      skinnedNormal += (gMat * objectNormal) * skinWeight.y;
      skinnedPos += (gMat * position + gt) * skinWeight.y;
    }
  #endif
  #if SKIN_INFLUENCES >= 4
    if (skinWeight.z > 0.0) {
      fetchBone(int(skinIndex.z + 0.5), g_row, gq, gt);
      gMat = quatToMat3(gq);
      skinnedNormal += (gMat * objectNormal) * skinWeight.z;
      skinnedPos += (gMat * position + gt) * skinWeight.z;
    }
    if (skinWeight.w > 0.0) {
      fetchBone(int(skinIndex.w + 0.5), g_row, gq, gt);
      gMat = quatToMat3(gq);
      skinnedNormal += (gMat * objectNormal) * skinWeight.w;
      skinnedPos += (gMat * position + gt) * skinWeight.w;
    }
  #endif

  float normLenSq = dot(skinnedNormal, skinnedNormal);
  objectNormal = normLenSq > 1e-12 ? skinnedNormal * inversesqrt(normLenSq) : objectNormal;
#else
  vMapLayer = 0;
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
    instanceDataTexture,
    ivec2(g_instId & ${INSTANCE_DATA_TEX_MASK}, g_instId >> ${INSTANCE_DATA_TEX_SHIFT}),
    0
  );

  vec4 g_desc = uClipDesc[int(g_inst.z + 0.5)];
  float g_prog = max(0.0, uTime - g_inst.y) / max(g_desc.z, 1e-5);
  g_prog = mix(clamp(g_prog, 0.0, 1.0), fract(g_prog), g_desc.w);
  int g_frame = int(g_desc.x + 0.5) + int(floor(g_prog * g_desc.y));

  #ifdef USE_DYNAMIC_POSE
    int g_row = g_inst.x >= -0.5 ? int(g_inst.x + 0.5) : g_frame;
  #else
    int g_row = g_frame;
  #endif

  vMapLayer = int(g_inst.w + 0.5);

  vec4 gq;
  vec3 gt;
  vec3 skinnedPos = vec3(0.0);

  fetchBone(int(skinIndex.x + 0.5), g_row, gq, gt);
  skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.x;
  #if SKIN_INFLUENCES >= 2
    if (skinWeight.y > 0.0) {
      fetchBone(int(skinIndex.y + 0.5), g_row, gq, gt);
      skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.y;
    }
  #endif
  #if SKIN_INFLUENCES >= 4
    if (skinWeight.z > 0.0) {
      fetchBone(int(skinIndex.z + 0.5), g_row, gq, gt);
      skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.z;
    }
    if (skinWeight.w > 0.0) {
      fetchBone(int(skinIndex.w + 0.5), g_row, gq, gt);
      skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.w;
    }
  #endif

  transformed = skinnedPos;
#else
  vMapLayer = 0;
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
      `flat varying int vMapLayer;

#ifdef USE_MAP
  #ifdef USE_MAP_ARRAY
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
  #ifdef USE_MAP_ARRAY
    vec4 sampledDiffuseColor = texture(map, vec3(vMapUv, float(vMapLayer)));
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