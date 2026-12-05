import * as THREE from "three";
import {
  ANIMATION_CONFIG,
  DATA_TEXTURE_CONFIG,
  SKINNING_ATTRS,
} from "../config/animationConfig";
import {
  ANIM_STATE_COUNT,
  ENEMY_ANIM_STATES,
} from "../config/enemiesConfig";
import { IMPOSTOR_CONFIG } from "../config/impostorConfig";
import { SCENE_CONFIG } from "../config/worldConfig";
import { createBatchedSkinnedMaterial } from "../materials/BatchedSkinnedMaterial";
import type { CombinedBakedAnimations } from "./SkeletonAnimationBaker";

export interface BakedImpostorAtlas {
  texture: THREE.DataArrayTexture;
  cellSize: number;
  layerWidth: number;
  layerHeight: number;
  totalLayers: number;
  azimuthCount: number;
  elevationsDeg: readonly [number, number];
  /** Packed per (type * ANIM_STATE_COUNT + state): (layerOffset, frameCount, duration, loop) */
  clipDesc: Float32Array;
  /** World-space quad size per enemy type */
  quadSizes: Float32Array;
  /** Vertical center offset (targetHeight * 0.5) per enemy type */
  centerOffsets: Float32Array;
  dispose: () => void;
}

export function bakeImpostorAtlas(
  renderer: THREE.WebGLRenderer,
  baked: CombinedBakedAnimations,
  enemiesDiffuseArray: THREE.CompressedTexture,
): BakedImpostorAtlas {
  const typeCount = baked.rigs.length;
  const azimuthCount = IMPOSTOR_CONFIG.azimuthCount;
  const elevationsDeg = IMPOSTOR_CONFIG.elevationsDeg;
  const elevationCount = elevationsDeg.length;

  let framesPerType = 0;
  for (let s = 0; s < ENEMY_ANIM_STATES.length; s++) {
    framesPerType += IMPOSTOR_CONFIG.framesPerState[ENEMY_ANIM_STATES[s]];
  }

  const totalLayers = typeCount * framesPerType;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const maxArrayLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
  if (totalLayers > maxArrayLayers) {
    throw new Error(
      `[ImpostorAtlasBaker] Required ${totalLayers} array layers exceeds GPU MAX_ARRAY_TEXTURE_LAYERS (${maxArrayLayers}).`,
    );
  }

  const maxRtSize = Math.min(
    IMPOSTOR_CONFIG.maxAtlasSize,
    renderer.capabilities.maxTextureSize,
  );
  const maxGridDim = Math.max(azimuthCount, elevationCount);
  const cellSize = Math.min(
    IMPOSTOR_CONFIG.cellSize,
    Math.max(8, Math.floor(maxRtSize / maxGridDim)),
  );
  const layerWidth = azimuthCount * cellSize;
  const layerHeight = elevationCount * cellSize;

  const layersPerBatch = Math.max(1, Math.floor(maxRtSize / layerHeight));
  const maxBatchLayers = Math.min(totalLayers, layersPerBatch);
  const maxBatchHeight = maxBatchLayers * layerHeight;

  const useHalfFloat =
    renderer.capabilities.isWebGL2 &&
    (renderer.extensions.has("EXT_color_buffer_half_float") ||
      renderer.extensions.has("EXT_color_buffer_float"));

  const hdrRt = new THREE.WebGLRenderTarget(layerWidth, maxBatchHeight, {
    type: useHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
    depthBuffer: true,
    stencilBuffer: false,
  });
  hdrRt.texture.colorSpace = THREE.NoColorSpace;

  const ldrRt = new THREE.WebGLRenderTarget(layerWidth, maxBatchHeight, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
    depthBuffer: false,
    stencilBuffer: false,
  });
  ldrRt.texture.colorSpace = THREE.NoColorSpace;

  const bakedClipDesc = new Float32Array(typeCount * ANIM_STATE_COUNT * 4);
  const impostorClipDesc = new Float32Array(typeCount * ANIM_STATE_COUNT * 4);
  const quadSizes = new Float32Array(typeCount);
  const centerOffsets = new Float32Array(typeCount);

  let maxVerts = 0;
  let maxIndices = 0;
  for (let t = 0; t < typeCount; t++) {
    const rig = baked.rigs[t];
    const geos = rig.lodGeometries;
    const geo = geos[Math.min(IMPOSTOR_CONFIG.bakeSourceLod, geos.length - 1)];
    maxVerts += geo.getAttribute(SKINNING_ATTRS.position).count;
    maxIndices += geo.index ? geo.index.count : 0;

    quadSizes[t] = rig.def.targetHeight * IMPOSTOR_CONFIG.quadSizeFactor;
    centerOffsets[t] = rig.def.targetHeight * 0.5;

    let localFrameOffset = 0;
    for (let s = 0; s < ANIM_STATE_COUNT; s++) {
      const state = ENEMY_ANIM_STATES[s];
      const clip = rig.clips[state];
      const o = (t * ANIM_STATE_COUNT + s) * 4;
      bakedClipDesc[o + 0] = clip.frameOffset;
      bakedClipDesc[o + 1] = Math.max(0, clip.frameCount - 1);
      bakedClipDesc[o + 2] = Math.max(
        clip.duration,
        ANIMATION_CONFIG.minPlaybackDurationSec,
      );
      bakedClipDesc[o + 3] = clip.loop ? 1 : 0;

      const impFrames = IMPOSTOR_CONFIG.framesPerState[state];
      impostorClipDesc[o + 0] = t * framesPerType + localFrameOffset;
      impostorClipDesc[o + 1] = impFrames;
      impostorClipDesc[o + 2] = Math.max(
        clip.duration,
        ANIMATION_CONFIG.minPlaybackDurationSec,
      );
      impostorClipDesc[o + 3] = clip.loop ? 1 : 0;
      localFrameOffset += impFrames;
    }
  }

  const bakeInstData = new Float32Array(4);
  const bakeInstTex = new THREE.DataTexture(
    bakeInstData,
    1,
    1,
    DATA_TEXTURE_CONFIG.format,
    DATA_TEXTURE_CONFIG.type,
  );
  bakeInstTex.minFilter = DATA_TEXTURE_CONFIG.minFilter;
  bakeInstTex.magFilter = DATA_TEXTURE_CONFIG.magFilter;
  bakeInstTex.generateMipmaps = DATA_TEXTURE_CONFIG.generateMipmaps;
  bakeInstTex.flipY = DATA_TEXTURE_CONFIG.flipY;

  const bakeTimeUniform = { value: 0 };
  const bakeClipDescUniform = { value: bakedClipDesc };

  const bakeMat = createBatchedSkinnedMaterial({
    map: enemiesDiffuseArray,
    boneTexture: baked.boneTexture,
    instanceDataTexture: bakeInstTex,
    influenceCount: 4,
    useDynamicPose: false,
    typeCount,
    stateCount: ANIM_STATE_COUNT,
    timeUniform: bakeTimeUniform,
    clipDescUniform: bakeClipDescUniform,
    tier: "lambert",
  });

  const bakeMesh = new THREE.BatchedMesh(
    1,
    Math.max(1, maxVerts),
    Math.max(1, maxIndices),
    bakeMat,
  );
  bakeMesh.frustumCulled = false;
  bakeMesh.perObjectFrustumCulled = false;
  bakeMesh.sortObjects = false;

  const geomIds: number[] = [];
  for (let t = 0; t < typeCount; t++) {
    const geos = baked.rigs[t].lodGeometries;
    const geo = geos[Math.min(IMPOSTOR_CONFIG.bakeSourceLod, geos.length - 1)];
    geomIds.push(bakeMesh.addGeometry(geo));
  }
  const instId = bakeMesh.addInstance(geomIds[0]);

  const bakeScene = new THREE.Scene();
  bakeScene.add(bakeMesh);

  const hemiCfg = SCENE_CONFIG.hemiLight;
  const hemiLight = new THREE.HemisphereLight(
    hemiCfg.skyColor,
    hemiCfg.groundColor,
    hemiCfg.intensity,
  );
  bakeScene.add(hemiLight);

  const dirCfg = SCENE_CONFIG.dirLight;
  const dirLight = new THREE.DirectionalLight(dirCfg.color, dirCfg.intensity);
  dirLight.position.set(
    dirCfg.position[0],
    dirCfg.position[1],
    dirCfg.position[2],
  );
  bakeScene.add(dirLight);

  const orthoCam = new THREE.OrthographicCamera(
    -1,
    1,
    1,
    -1,
    IMPOSTOR_CONFIG.bakeCameraNear,
    IMPOSTOR_CONFIG.bakeCameraFar,
  );

  const blitGeo = new THREE.PlaneGeometry(2, 2);
  const batchUvScale = new THREE.Vector2(1, 1);
  const blitMat = new THREE.ShaderMaterial({
    uniforms: {
      tSource: { value: hdrRt.texture },
      uBatchUvScale: { value: batchUvScale },
      uExposure: { value: renderer.toneMappingExposure },
      uUseAces: {
        value: renderer.toneMapping === THREE.ACESFilmicToneMapping ? 1 : 0,
      },
    },
    vertexShader: /* glsl */ `
uniform vec2 uBatchUvScale;
varying vec2 vUv;
void main() {
  vUv = uv * uBatchUvScale;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`,
    fragmentShader: /* glsl */ `
uniform sampler2D tSource;
uniform float uExposure;
uniform float uUseAces;
varying vec2 vUv;

vec3 RRTAndODTFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

vec3 ACESFilmic(vec3 color, float exposure) {
  const mat3 ACESInputMat = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777)
  );
  const mat3 ACESOutputMat = mat3(
    vec3( 1.60475, -0.10208, -0.00327),
    vec3(-0.53108,  1.10813, -0.07276),
    vec3(-0.07367, -0.00605,  1.07602)
  );
  color *= exposure / 0.6;
  color = ACESInputMat * color;
  color = RRTAndODTFit(color);
  color = ACESOutputMat * color;
  return clamp(color, 0.0, 1.0);
}

vec3 linearToSRGBVec(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

void main() {
  vec4 src = texture2D(tSource, vUv);
  vec3 rgb = uUseAces > 0.5 ? ACESFilmic(src.rgb, uExposure) : clamp(src.rgb, 0.0, 1.0);
  gl_FragColor = vec4(linearToSRGBVec(rgb), src.a);
}
`,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    toneMapped: false,
  });
  const blitMesh = new THREE.Mesh(blitGeo, blitMat);
  blitMesh.frustumCulled = false;
  const blitScene = new THREE.Scene();
  blitScene.add(blitMesh);
  const blitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);

  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  const prevSortObjects = renderer.sortObjects;
  const prevClearColor = new THREE.Color();
  renderer.getClearColor(prevClearColor);
  const prevClearAlpha = renderer.getClearAlpha();

  const tempPos = new THREE.Vector3();
  const tempQuat = new THREE.Quaternion();
  const tempScale = new THREE.Vector3();
  const tempMat = new THREE.Matrix4();
  const clearColor = new THREE.Color(IMPOSTOR_CONFIG.bakeClearColor);
  const camDist = IMPOSTOR_CONFIG.bakeCameraDistance;

  const layerBytes = layerWidth * layerHeight * 4;
  const atlasBytes = new Uint8Array(layerBytes * totalLayers);

  try {
    renderer.autoClear = false;
    renderer.sortObjects = false;

    for (
      let batchStart = 0;
      batchStart < totalLayers;
      batchStart += maxBatchLayers
    ) {
      const batchCount = Math.min(maxBatchLayers, totalLayers - batchStart);
      const batchHeight = batchCount * layerHeight;
      const batchEnd = batchStart + batchCount;

      hdrRt.viewport.set(0, 0, layerWidth, batchHeight);
      hdrRt.scissor.set(0, 0, layerWidth, batchHeight);
      hdrRt.scissorTest = true;
      renderer.setRenderTarget(hdrRt);
      renderer.setClearColor(clearColor, 0);
      renderer.clear(true, true, false);

      let activeType = -1;
      let activeDesc = -1;

      for (let t = 0; t < typeCount; t++) {
        const typeStartLayer = t * framesPerType;
        const typeEndLayer = typeStartLayer + framesPerType;
        if (typeEndLayer <= batchStart || typeStartLayer >= batchEnd) continue;

        const rig = baked.rigs[t];
        let localFrameOffset = 0;

        for (let s = 0; s < ANIM_STATE_COUNT; s++) {
          const state = ENEMY_ANIM_STATES[s];
          const clip = rig.clips[state];
          const frameCount = IMPOSTOR_CONFIG.framesPerState[state];

          const stateStartLayer = typeStartLayer + localFrameOffset;
          const stateEndLayer = stateStartLayer + frameCount;
          if (stateEndLayer <= batchStart || stateStartLayer >= batchEnd) {
            localFrameOffset += frameCount;
            continue;
          }

          if (activeType !== t) {
            activeType = t;
            bakeMesh.setGeometryIdAt(instId, geomIds[t]);
            tempPos.set(0, rig.footOffset, 0);
            tempQuat.identity();
            tempScale.setScalar(rig.worldScale);
            tempMat.compose(tempPos, tempQuat, tempScale);
            bakeMesh.setMatrixAt(instId, tempMat);

            const halfExtent = quadSizes[t] * 0.5;
            orthoCam.left = -halfExtent;
            orthoCam.right = halfExtent;
            orthoCam.top = halfExtent;
            orthoCam.bottom = -halfExtent;
            orthoCam.updateProjectionMatrix();
          }

          const descIdx = t * ANIM_STATE_COUNT + s;
          if (activeDesc !== descIdx) {
            activeDesc = descIdx;
            bakeInstData[0] = -1;
            bakeInstData[1] = 0;
            bakeInstData[2] = descIdx;
            bakeInstData[3] = rig.def.texLayer;
            bakeInstTex.needsUpdate = true;
          }

          const centerY = centerOffsets[t];

          for (let f = 0; f < frameCount; f++) {
            const globalLayer = stateStartLayer + f;
            if (globalLayer < batchStart || globalLayer >= batchEnd) continue;

            const localLayer = globalLayer - batchStart;
            const progress = clip.loop
              ? f / frameCount
              : frameCount > 1
                ? f / (frameCount - 1)
                : 0;
            bakeTimeUniform.value = progress * clip.duration;

            for (let el = 0; el < elevationCount; el++) {
              const phi = THREE.MathUtils.degToRad(elevationsDeg[el]);
              const cosPhi = Math.cos(phi);
              const sinPhi = Math.sin(phi);
              const vy = localLayer * layerHeight + el * cellSize;

              for (let az = 0; az < azimuthCount; az++) {
                const theta = (az / azimuthCount) * Math.PI * 2;
                orthoCam.position.set(
                  camDist * cosPhi * Math.sin(theta),
                  centerY + camDist * sinPhi,
                  camDist * cosPhi * Math.cos(theta),
                );
                orthoCam.lookAt(0, centerY, 0);
                orthoCam.updateMatrixWorld();

                const vx = az * cellSize;
                hdrRt.viewport.set(vx, vy, cellSize, cellSize);
                hdrRt.scissor.set(vx, vy, cellSize, cellSize);
                hdrRt.scissorTest = true;
                renderer.setRenderTarget(hdrRt);
                renderer.clearDepth();
                renderer.render(bakeScene, orthoCam);
              }
            }
          }

          localFrameOffset += frameCount;
        }
      }

      // Tone-map + linear-to-sRGB blit for this batch, then contiguous readback
      batchUvScale.set(1, batchHeight / maxBatchHeight);
      ldrRt.viewport.set(0, 0, layerWidth, batchHeight);
      ldrRt.scissor.set(0, 0, layerWidth, batchHeight);
      ldrRt.scissorTest = true;
      renderer.setRenderTarget(ldrRt);
      renderer.render(blitScene, blitCam);

      const byteOffset = batchStart * layerBytes;
      const targetSlice = atlasBytes.subarray(
        byteOffset,
        byteOffset + batchCount * layerBytes,
      );
      renderer.readRenderTargetPixels(
        ldrRt,
        0,
        0,
        layerWidth,
        batchHeight,
        targetSlice,
      );
    }
  } finally {
    hdrRt.scissorTest = false;
    ldrRt.scissorTest = false;
    renderer.setRenderTarget(prevTarget);
    renderer.setScissorTest(false);
    renderer.autoClear = prevAutoClear;
    renderer.sortObjects = prevSortObjects;
    renderer.setClearColor(prevClearColor, prevClearAlpha);

    bakeScene.clear();
    blitScene.clear();
    hemiLight.dispose();
    dirLight.dispose();
    bakeMesh.dispose();
    bakeMat.dispose();
    bakeInstTex.dispose();
    blitGeo.dispose();
    blitMat.dispose();
    hdrRt.dispose();
    ldrRt.dispose();
  }

  const texture = new THREE.DataArrayTexture(
    atlasBytes,
    layerWidth,
    layerHeight,
    totalLayers,
  );
  texture.name = IMPOSTOR_CONFIG.names.atlasTexture;
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    texture.dispose();
  };

  return {
    texture,
    cellSize,
    layerWidth,
    layerHeight,
    totalLayers,
    azimuthCount,
    elevationsDeg,
    clipDesc: impostorClipDesc,
    quadSizes,
    centerOffsets,
    dispose,
  };
}
