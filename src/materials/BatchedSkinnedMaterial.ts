import * as THREE from "three";

export interface BatchedSkinnedMaterialOptions
  extends THREE.MeshStandardMaterialParameters {
  /** Shared RGBA32F bone texture (static frames + dynamic crossfade rows). */
  boneTexture: THREE.DataTexture;
  /** Per-instance animation descriptor texture (one RGBA texel per instance). */
  instanceDataTexture: THREE.DataTexture;
  /** Width of `instanceDataTexture` in texels. */
  instanceDataTexWidth: number;
  /** Number of bone influences baked into the assigned LOD geometry. */
  influenceCount: 1 | 2 | 4;
  /** Near tier only: allow sampling rows from the CPU crossfade pool. */
  useDynamicPose: boolean;
  /** Number of enemy types (sizes the clip-descriptor array). */
  typeCount: number;
  /** Number of animation states per type (dance / chase / attack). */
  stateCount: number;
  /** Shared `uTime` uniform, advanced once per frame by the mesh. */
  timeUniform: { value: number };
  /** Shared clip-descriptor uniform: (frameOffset, lastFrame, duration, loop). */
  clipDescUniform: { value: Float32Array };
}

/**
 * Skinned, per-instance-animated material for THREE.BatchedMesh.
 *
 * Specialized at compile time per LOD tier: the number of bone influences is
 * baked into the shader (`SKIN_INFLUENCES`) and the near tier additionally
 * samples the CPU crossfade pose pool (`USE_DYNAMIC_POSE`). The animation frame
 * is resolved on the GPU from the shared `uTime` uniform, so the CPU only
 * writes per-instance data when an enemy changes state.
 */
export class BatchedSkinnedMaterial extends THREE.MeshStandardMaterial {
  private readonly _boneUniform: { value: THREE.DataTexture };
  private readonly _instanceUniform: { value: THREE.DataTexture };
  private readonly _instanceWidthUniform: { value: number };
  private readonly _timeUniform: { value: number };
  private readonly _clipDescUniform: { value: Float32Array };

  constructor(options: BatchedSkinnedMaterialOptions) {
    const {
      boneTexture,
      instanceDataTexture,
      instanceDataTexWidth,
      influenceCount,
      useDynamicPose,
      typeCount,
      stateCount,
      timeUniform,
      clipDescUniform,
      ...standardOptions
    } = options;

    super(standardOptions);

    this._boneUniform = { value: boneTexture };
    this._instanceUniform = { value: instanceDataTexture };
    this._instanceWidthUniform = { value: instanceDataTexWidth };
    this._timeUniform = timeUniform;
    this._clipDescUniform = clipDescUniform;

    this.defines = this.defines ?? {};
    this.defines.USE_MAP_ARRAY = 1;
    this.defines.SKIN_INFLUENCES = influenceCount;
    const clipDescCount = Math.max(1, typeCount * stateCount);
    this.defines.CLIP_DESC_COUNT = clipDescCount;
    if (useDynamicPose) this.defines.USE_DYNAMIC_POSE = 1;

    this.customProgramCacheKey = () =>
      `batched_skinned_${useDynamicPose ? "dyn" : "static"}_${influenceCount}_${clipDescCount}`;
    this._patchMaterial();
  }

  private _patchMaterial(): void {
    this.onBeforeCompile = (shader) => {
      shader.uniforms.boneTexture = this._boneUniform;
      shader.uniforms.instanceDataTexture = this._instanceUniform;
      shader.uniforms.instanceDataTexWidth = this._instanceWidthUniform;
      shader.uniforms.uTime = this._timeUniform;
      shader.uniforms.uClipDesc = this._clipDescUniform;

      // -----------------------------------------------------------------
      // VERTEX SHADER: attributes, uniforms & quaternion skinning helpers
      // -----------------------------------------------------------------
      shader.vertexShader = shader.vertexShader.replace(
        "#include <batching_pars_vertex>",
        `#include <batching_pars_vertex>

attribute vec4 skinIndex;
attribute vec4 skinWeight;

uniform highp sampler2D boneTexture;
uniform highp sampler2D instanceDataTexture;
uniform float instanceDataTexWidth;
uniform float uTime;
uniform vec4 uClipDesc[CLIP_DESC_COUNT];

varying float vMapLayer;

vec3 rotateByQuat(vec4 q, vec3 v) {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}

void fetchBone(int boneIndex, int row, out vec4 q, out vec3 t) {
  int xq = boneIndex * 2;
  q = texelFetch(boneTexture, ivec2(xq, row), 0);
  t = texelFetch(boneTexture, ivec2(xq + 1, row), 0).xyz;
}
`,
      );

      // Cache the instance id once per vertex (three's chunk fetches it again).
      shader.vertexShader = shader.vertexShader.replace(
        "#include <batching_vertex>",
        `#ifdef USE_BATCHING
  int g_instId = int(getIndirectIndex(gl_DrawID) + 0.5);
  mat4 batchingMatrix = getBatchingMatrix(float(g_instId));
#endif`,
      );

      // Resolve the per-instance frame on the GPU and skin the normal + the
      // position in a single unrolled, branch-free pass.
      shader.vertexShader = shader.vertexShader.replace(
        "#include <beginnormal_vertex>",
        `#include <beginnormal_vertex>

#ifdef USE_BATCHING
  int instW = int(instanceDataTexWidth);
  vec4 g_inst = texelFetch(
    instanceDataTexture,
    ivec2(g_instId % instW, g_instId / instW),
    0
  );

  // inst = (dynamicRow, startTime, descriptorIndex, texLayer)
  vec4 g_desc = uClipDesc[int(g_inst.z + 0.5)];
  // Clamp the elapsed time: uTime - startTime can dip below zero by one ULP
  // right after a state change, which would otherwise yield a negative frame.
  float g_prog = max(0.0, uTime - g_inst.y) / max(g_desc.z, 1e-5);
  g_prog = mix(clamp(g_prog, 0.0, 1.0), fract(g_prog), g_desc.w);
  int g_frame = int(g_desc.x + 0.5) + int(floor(g_prog * g_desc.y));

  #ifdef USE_DYNAMIC_POSE
    // Compare in float space: int(-1.0 + 0.5) truncates to 0, which would
    // freeze every instance on row 0 while dynamicRow is -1.
    int g_row = g_inst.x >= -0.5 ? int(g_inst.x + 0.5) : g_frame;
  #else
    int g_row = g_frame;
  #endif

  vMapLayer = g_inst.w;

  vec4 gq;
  vec3 gt;
  vec3 skinnedNormal = vec3(0.0);
  vec3 skinnedPos = vec3(0.0);

  fetchBone(int(skinIndex.x + 0.5), g_row, gq, gt);
  skinnedNormal += rotateByQuat(gq, objectNormal) * skinWeight.x;
  skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.x;
  #if SKIN_INFLUENCES >= 2
    fetchBone(int(skinIndex.y + 0.5), g_row, gq, gt);
    skinnedNormal += rotateByQuat(gq, objectNormal) * skinWeight.y;
    skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.y;
  #endif
  #if SKIN_INFLUENCES >= 4
    fetchBone(int(skinIndex.z + 0.5), g_row, gq, gt);
    skinnedNormal += rotateByQuat(gq, objectNormal) * skinWeight.z;
    skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.z;

    fetchBone(int(skinIndex.w + 0.5), g_row, gq, gt);
    skinnedNormal += rotateByQuat(gq, objectNormal) * skinWeight.w;
    skinnedPos += (rotateByQuat(gq, position) + gt) * skinWeight.w;
  #endif

  objectNormal = normalize(skinnedNormal);
#else
  vMapLayer = 0.0;
#endif
`,
      );

      // Reuse the position skinned in the previous block (no second fetch).
      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
#ifdef USE_BATCHING
  transformed = skinnedPos;
#endif`,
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
