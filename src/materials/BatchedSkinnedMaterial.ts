import * as THREE from "three";

export interface BatchedSkinnedMaterialOptions
  extends THREE.MeshStandardMaterialParameters {
  boneTexture: THREE.DataTexture;
  /** Small texture with per-instance crossfaded poses built on the CPU. */
  dynamicBoneTexture: THREE.DataTexture;
  /** Number of rows in `boneTexture`; rows above it belong to the dynamic one. */
  staticBoneRows: number;
  instanceDataTexture: THREE.DataTexture;
  instanceDataTexWidth: number;
}

export class BatchedSkinnedMaterial extends THREE.MeshStandardMaterial {
  public boneTexture: THREE.DataTexture;
  public dynamicBoneTexture: THREE.DataTexture;
  public staticBoneRows: number;
  public instanceDataTexture: THREE.DataTexture;
  public instanceDataTexWidth: number;

  constructor(options: BatchedSkinnedMaterialOptions) {
    const {
      boneTexture,
      dynamicBoneTexture,
      staticBoneRows,
      instanceDataTexture,
      instanceDataTexWidth,
      ...standardOptions
    } = options;

    super(standardOptions);

    this.boneTexture = boneTexture;
    this.dynamicBoneTexture = dynamicBoneTexture;
    this.staticBoneRows = staticBoneRows;
    this.instanceDataTexture = instanceDataTexture;
    this.instanceDataTexWidth = instanceDataTexWidth;

    this.defines = this.defines ?? {};
    this.defines.USE_MAP_ARRAY = 1;

    this.customProgramCacheKey = () => "batched_skinned_array_std_v2";
    this._patchMaterial();
  }

  public setInstanceDataTexture(
    texture: THREE.DataTexture,
    width: number,
  ): void {
    this.instanceDataTexture = texture;
    this.instanceDataTexWidth = width;
  }

  public setDynamicBoneTexture(
    texture: THREE.DataTexture,
    staticBoneRows: number,
  ): void {
    this.dynamicBoneTexture = texture;
    this.staticBoneRows = staticBoneRows;
  }

  private _patchMaterial(): void {
    this.onBeforeCompile = (shader) => {
      shader.uniforms.boneTexture = { value: this.boneTexture };
      shader.uniforms.dynamicBoneTexture = {
        value: this.dynamicBoneTexture,
      };
      shader.uniforms.staticBoneRows = { value: this.staticBoneRows };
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
uniform highp sampler2D dynamicBoneTexture;
uniform float staticBoneRows;
uniform highp sampler2D instanceDataTexture;
uniform float instanceDataTexWidth;

varying float vMapLayer;

vec4 g_boneQ[4];
vec3 g_boneT[4];

vec4 fetchBoneTexel(int x, int row) {
  // Rows above the static bone texture belong to the CPU-built crossfade
  // poses, addressed with a unified row index.
  if (float(row) >= staticBoneRows) {
    return texelFetch(
      dynamicBoneTexture,
      ivec2(x, row - int(staticBoneRows + 0.5)),
      0
    );
  }
  return texelFetch(boneTexture, ivec2(x, row), 0);
}

vec3 rotateByQuat(vec4 q, vec3 v) {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}

void getBlendedBoneTransform(
  int boneIndex,
  int prevY,
  int currY,
  float w,
  out vec4 outQ,
  out vec3 outT
) {
  int xQ = boneIndex * 2;
  int xT = xQ + 1;

  if (w >= 0.9999) {
    outQ = fetchBoneTexel(xQ, currY);
    outT = fetchBoneTexel(xT, currY).xyz;
    return;
  }
  if (w <= 0.0001) {
    outQ = fetchBoneTexel(xQ, prevY);
    outT = fetchBoneTexel(xT, prevY).xyz;
    return;
  }

  vec4 qA = fetchBoneTexel(xQ, prevY);
  vec3 tA = fetchBoneTexel(xT, prevY).xyz;

  vec4 qB = fetchBoneTexel(xQ, currY);
  vec3 tB = fetchBoneTexel(xT, currY).xyz;

  // Shortest path for NLERP
  if (dot(qA, qB) < 0.0) {
    qB = -qB;
  }

  outQ = normalize(mix(qA, qB, w));
  outT = mix(tA, tB, w);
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
  vMapLayer = instMeta.x;

  vec3 skinnedNormal = vec3(0.0);
  if (skinWeight.x > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.x + 0.5), prevY, currY, blendW,
      g_boneQ[0], g_boneT[0]
    );
    skinnedNormal += rotateByQuat(g_boneQ[0], objectNormal) * skinWeight.x;
  }
  if (skinWeight.y > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.y + 0.5), prevY, currY, blendW,
      g_boneQ[1], g_boneT[1]
    );
    skinnedNormal += rotateByQuat(g_boneQ[1], objectNormal) * skinWeight.y;
  }
  if (skinWeight.z > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.z + 0.5), prevY, currY, blendW,
      g_boneQ[2], g_boneT[2]
    );
    skinnedNormal += rotateByQuat(g_boneQ[2], objectNormal) * skinWeight.z;
  }
  if (skinWeight.w > 0.0001) {
    getBlendedBoneTransform(
      int(skinIndex.w + 0.5), prevY, currY, blendW,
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
