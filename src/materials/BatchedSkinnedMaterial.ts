import * as THREE from "three";

export interface BatchedSkinnedMaterialOptions
  extends THREE.MeshStandardMaterialParameters {
  boneTexture: THREE.DataTexture;
  bindPoseTexture: THREE.DataTexture;
  instanceDataTexture: THREE.DataTexture;
  instanceDataTexWidth: number;
}

export class BatchedSkinnedMaterial extends THREE.MeshStandardMaterial {
  public boneTexture: THREE.DataTexture;
  public bindPoseTexture: THREE.DataTexture;
  public instanceDataTexture: THREE.DataTexture;
  public instanceDataTexWidth: number;

  constructor(options: BatchedSkinnedMaterialOptions) {
    const {
      boneTexture,
      bindPoseTexture,
      instanceDataTexture,
      instanceDataTexWidth,
      ...standardOptions
    } = options;

    super(standardOptions);

    this.boneTexture = boneTexture;
    this.bindPoseTexture = bindPoseTexture;
    this.instanceDataTexture = instanceDataTexture;
    this.instanceDataTexWidth = instanceDataTexWidth;

    this.defines = this.defines ?? {};
    this.defines.USE_MAP_ARRAY = 1;

    this.customProgramCacheKey = () => "batched_skinned_array_std_v1";
    this._patchMaterial();
  }

  public setInstanceDataTexture(
    texture: THREE.DataTexture,
    width: number,
  ): void {
    this.instanceDataTexture = texture;
    this.instanceDataTexWidth = width;
  }

  private _patchMaterial(): void {
    this.onBeforeCompile = (shader) => {
      shader.uniforms.boneTexture = { value: this.boneTexture };
      shader.uniforms.bindPoseTexture = { value: this.bindPoseTexture };
      shader.uniforms.instanceDataTexture = {
        value: this.instanceDataTexture,
      };
      shader.uniforms.instanceDataTexWidth = {
        value: this.instanceDataTexWidth,
      };

      // -----------------------------------------------------------------
      // VERTEX SHADER: attributes, textures & NLERP skinning helpers
      // -----------------------------------------------------------------
      shader.vertexShader = shader.vertexShader.replace(
        "#include <batching_pars_vertex>",
        `#include <batching_pars_vertex>

attribute vec4 skinIndex;
attribute vec4 skinWeight;

uniform highp sampler2D boneTexture;
uniform highp sampler2D bindPoseTexture;
uniform highp sampler2D instanceDataTexture;
uniform float instanceDataTexWidth;

varying float vMapLayer;

vec4 g_boneQ[4];
vec3 g_boneT[4];

vec3 rotateByQuat(vec4 q, vec3 v) {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}

void getBlendedBoneTransform(
  int boneIndex,
  int enemyType,
  int prevY,
  int currY,
  float w,
  out vec4 outQ,
  out vec3 outT
) {
  int xQ = boneIndex * 2;
  int xT = xQ + 1;

  if (w >= 0.9999) {
    outQ = texelFetch(boneTexture, ivec2(xQ, currY), 0);
    outT = texelFetch(boneTexture, ivec2(xT, currY), 0).xyz;
    return;
  }
  if (w <= 0.0001) {
    outQ = texelFetch(boneTexture, ivec2(xQ, prevY), 0);
    outT = texelFetch(boneTexture, ivec2(xT, prevY), 0).xyz;
    return;
  }

  vec4 qA = texelFetch(boneTexture, ivec2(xQ, prevY), 0);
  vec3 tA = texelFetch(boneTexture, ivec2(xT, prevY), 0).xyz;

  vec4 qB = texelFetch(boneTexture, ivec2(xQ, currY), 0);
  vec3 tB = texelFetch(boneTexture, ivec2(xT, currY), 0).xyz;

  vec3 bindPos = texelFetch(bindPoseTexture, ivec2(boneIndex, enemyType), 0).xyz;

  vec3 pA = rotateByQuat(qA, bindPos) + tA;
  vec3 pB = rotateByQuat(qB, bindPos) + tB;

  qB = (dot(qA, qB) < 0.0) ? -qB : qB;

  outQ = normalize(mix(qA, qB, w));
  vec3 outP = mix(pA, pB, w);
  outT = outP - rotateByQuat(outQ, bindPos);
}
`,
      );

// Fetch per-instance data via BatchedMesh's getIndirectIndex(gl_DrawID)
// and compute bone transforms + skinned normal once per vertex.
      shader.vertexShader = shader.vertexShader.replace(
        "#include <beginnormal_vertex>",
        `#include <beginnormal_vertex>

#ifdef USE_BATCHING
  int bInstId = int(getIndirectIndex(gl_DrawID));
  int instTexW = int(instanceDataTexWidth);
  int baseTexel = bInstId * 2;
  vec4 instAnim = texelFetch(
    instanceDataTexture,
    ivec2(baseTexel % instTexW, baseTexel / instTexW),
    0
  );
  vec4 instMeta = texelFetch(
    instanceDataTexture,
    ivec2((baseTexel + 1) % instTexW, (baseTexel + 1) / instTexW),
    0
  );

  int prevY = int(instAnim.x + 0.5);
  int currY = int(instAnim.y + 0.5);
  float blendW = instAnim.z;
  int enemyType = int(instAnim.w + 0.5);
  vMapLayer = instMeta.x;

  vec3 skinnedNormal = vec3(0.0);
  if (skinWeight.x > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.x + 0.5), enemyType, prevY, currY, blendW,
      g_boneQ[0], g_boneT[0]
    );
    skinnedNormal += rotateByQuat(g_boneQ[0], objectNormal) * skinWeight.x;
  }
  if (skinWeight.y > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.y + 0.5), enemyType, prevY, currY, blendW,
      g_boneQ[1], g_boneT[1]
    );
    skinnedNormal += rotateByQuat(g_boneQ[1], objectNormal) * skinWeight.y;
  }
  if (skinWeight.z > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.z + 0.5), enemyType, prevY, currY, blendW,
      g_boneQ[2], g_boneT[2]
    );
    skinnedNormal += rotateByQuat(g_boneQ[2], objectNormal) * skinWeight.z;
  }
  if (skinWeight.w > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.w + 0.5), enemyType, prevY, currY, blendW,
      g_boneQ[3], g_boneT[3]
    );
    skinnedNormal += rotateByQuat(g_boneQ[3], objectNormal) * skinWeight.w;
  }
  objectNormal = normalize(skinnedNormal);
#else
  vMapLayer = 0.0;
#endif
`,
      );

      // Reuse cached g_boneQ / g_boneT for vertex positions.
      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>

#ifdef USE_BATCHING
  vec3 skinnedPos = vec3(0.0);
  if (skinWeight.x > 0.0001) {
    skinnedPos += (rotateByQuat(g_boneQ[0], transformed) + g_boneT[0]) * skinWeight.x;
  }
  if (skinWeight.y > 0.0001) {
    skinnedPos += (rotateByQuat(g_boneQ[1], transformed) + g_boneT[1]) * skinWeight.y;
  }
  if (skinWeight.z > 0.0001) {
    skinnedPos += (rotateByQuat(g_boneQ[2], transformed) + g_boneT[2]) * skinWeight.z;
  }
  if (skinWeight.w > 0.0001) {
    skinnedPos += (rotateByQuat(g_boneQ[3], transformed) + g_boneT[3]) * skinWeight.w;
  }
  transformed = skinnedPos;
#endif
`,
      );

      // -----------------------------------------------------------------
      // FRAGMENT SHADER: Texture2DArray sampling via vMapLayer
      // -----------------------------------------------------------------
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <map_pars_fragment>",
        `varying float vMapLayer;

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
    vec4 sampledDiffuseColor = texture(map, vec3(vMapUv, floor(vMapLayer + 0.5)));
  #else
    vec4 sampledDiffuseColor = texture2D(map, vMapUv);
  #endif
  diffuseColor *= sampledDiffuseColor;
#endif
`,
      );
    };
  }
}
