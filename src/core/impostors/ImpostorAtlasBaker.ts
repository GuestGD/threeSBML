import * as THREE from "three";
import {
  createBatchedSkinnedMaterial,
  DEFAULT_BAKE_CONFIG,
  DEFAULT_SKINNING_ATTRS,
  type BakedClipInfo,
  type CombinedBakedAnimations,
} from "../skinning";

export interface ImpostorLightingOptions {
  readonly hemiLight?:
    | false
    | {
        readonly skyColor?: THREE.ColorRepresentation;
        readonly groundColor?: THREE.ColorRepresentation;
        readonly intensity?: number;
      };
  readonly dirLight?:
    | false
    | {
        readonly color?: THREE.ColorRepresentation;
        readonly intensity?: number;
        readonly position?: readonly [number, number, number];
      };
  readonly environment?: THREE.Texture | null;
  /** Optional custom scene hook; may return a cleanup callback. */
  readonly setupScene?: (scene: THREE.Scene) => (() => void) | void;
}

export interface ImpostorRigBoundsOverride {
  readonly quadSize?: number;
  readonly centerY?: number;
}

export type FramesPerClipResolver =
  | number
  | Readonly<Record<string, number>>
  | ((rigIndex: number, clip: BakedClipInfo) => number);

export type ClipSpeedResolver =
  | number
  | Readonly<Record<string, number>>
  | ((rigIndex: number, clip: BakedClipInfo) => number);

export interface BakeImpostorAtlasOptions {
  /** Diffuse map (Texture or Texture2DArray) used while baking character silhouettes. */
  readonly diffuseMap?: THREE.Texture;
  readonly useMapArray?: boolean;
  readonly cellSize?: number;
  readonly maxAtlasSize?: number;
  readonly azimuthCount?: number;
  readonly elevationsDeg?: readonly number[];
  /** Number of evenly sampled frames per clip (number, map by clip.name, or resolver). Default: 8. */
  readonly framesPerClip?: FramesPerClipResolver;
  readonly defaultFramesPerClip?: number;
  /** Playback speed multiplier applied only to impostors (number, map by clip.name, or resolver). Default: 1. */
  readonly clipSpeeds?: ClipSpeedResolver;
  readonly quadSizeFactor?: number;
  readonly rigBounds?: readonly (ImpostorRigBoundsOverride | undefined)[];
  readonly bakeCameraDistance?: number;
  readonly bakeCameraNear?: number;
  readonly bakeCameraFar?: number;
  readonly bakeSourceLod?: number;
  readonly bakeClearColor?: THREE.ColorRepresentation;
  readonly minPlaybackDurationSec?: number;
  readonly atlasTextureName?: string;
  readonly lighting?: ImpostorLightingOptions;
}

export interface BakedImpostorAtlas {
  texture: THREE.DataArrayTexture;
  cellSize: number;
  layerWidth: number;
  layerHeight: number;
  totalLayers: number;
  azimuthCount: number;
  elevationsDeg: readonly number[];
  /** Packed per flat clip descriptor: (layerOffset, frameCount, duration, loop) */
  clipDesc: Float32Array;
  /** Starting descriptor index inside `clipDesc` for each rig index. */
  rigClipOffsets: Int32Array;
  /** World-space quad size per rig index */
  quadSizes: Float32Array;
  /** Vertical center offset per rig index */
  centerOffsets: Float32Array;
  dispose: () => void;
}

function resolveFramesForClip(
  resolver: FramesPerClipResolver | undefined,
  fallback: number,
  rigIndex: number,
  clip: BakedClipInfo,
): number {
  if (typeof resolver === "number") return Math.max(1, Math.floor(resolver));
  if (typeof resolver === "function") {
    return Math.max(1, Math.floor(resolver(rigIndex, clip)));
  }
  if (resolver && clip.name in resolver) {
    return Math.max(1, Math.floor(resolver[clip.name]));
  }
  return Math.max(1, Math.floor(fallback));
}

function resolveSpeedForClip(
  resolver: ClipSpeedResolver | undefined,
  rigIndex: number,
  clip: BakedClipInfo,
): number {
  let raw = 1;
  if (typeof resolver === "number") raw = resolver;
  else if (typeof resolver === "function") raw = resolver(rigIndex, clip);
  else if (resolver && clip.name in resolver) raw = resolver[clip.name];
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

export function bakeImpostorAtlas(
  renderer: THREE.WebGLRenderer,
  baked: CombinedBakedAnimations,
  options: BakeImpostorAtlasOptions = {},
): BakedImpostorAtlas {
  const typeCount = baked.rigs.length;
  const azimuthCount = Math.max(1, Math.floor(options.azimuthCount ?? 12));
  const elevationsDeg =
    options.elevationsDeg && options.elevationsDeg.length > 0
      ? [...options.elevationsDeg]
      : [6, 24];
  const elevationCount = elevationsDeg.length;
  const defaultFrames = options.defaultFramesPerClip ?? 8;
  const quadSizeFactor = options.quadSizeFactor ?? 1.42;
  const minPlaybackDurationSec =
    options.minPlaybackDurationSec ?? DEFAULT_BAKE_CONFIG.minPlaybackDurationSec;
  const bakeSourceLod = options.bakeSourceLod ?? 1;
  const bakeClearColor = options.bakeClearColor ?? 0x6e6a62;
  const camDist = options.bakeCameraDistance ?? 10;
  const camNear = options.bakeCameraNear ?? 0.1;
  const camFar = options.bakeCameraFar ?? 25;
  const atlasTextureName = options.atlasTextureName ?? "impostorAtlas";

  const rigClipOffsets = new Int32Array(typeCount);
  let totalDescriptors = 0;
  let totalLayers = 0;
  for (let t = 0; t < typeCount; t++) {
    rigClipOffsets[t] = totalDescriptors;
    const clips = baked.rigs[t].clips;
    totalDescriptors += clips.length;
    for (let c = 0; c < clips.length; c++) {
      totalLayers += resolveFramesForClip(
        options.framesPerClip,
        defaultFrames,
        t,
        clips[c],
      );
    }
  }

  if (typeCount === 0 || totalLayers === 0) {
    throw new Error(
      "[ImpostorAtlasBaker] Cannot bake impostor atlas with 0 rigs or 0 frames.",
    );
  }

  const gl = renderer.getContext() as WebGL2RenderingContext;
  const maxArrayLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
  if (totalLayers > maxArrayLayers) {
    throw new Error(
      `[ImpostorAtlasBaker] Required ${totalLayers} array layers exceeds GPU MAX_ARRAY_TEXTURE_LAYERS (${maxArrayLayers}).`,
    );
  }

  const maxRtSize = Math.min(
    options.maxAtlasSize ?? 2048,
    renderer.capabilities.maxTextureSize,
  );
  const maxGridDim = Math.max(azimuthCount, elevationCount);
  const cellSize = Math.min(
    options.cellSize ?? 48,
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
  const bakedClipDesc = new Float32Array(Math.max(1, totalDescriptors) * 4);
  const impostorClipDesc = new Float32Array(Math.max(1, totalDescriptors) * 4);
  const quadSizes = new Float32Array(typeCount);
  const centerOffsets = new Float32Array(typeCount);
  const clipStartLayers = new Int32Array(Math.max(1, totalDescriptors));
  const clipFrameCounts = new Int32Array(Math.max(1, totalDescriptors));

  const posAttrName = DEFAULT_SKINNING_ATTRS.position;
  let maxVerts = 0;
  let maxIndices = 0;
  let runningLayer = 0;

  for (let t = 0; t < typeCount; t++) {
    const rig = baked.rigs[t];
    const geos = rig.lodGeometries;
    const geo = geos[Math.min(bakeSourceLod, geos.length - 1)];
    maxVerts += geo.getAttribute(posAttrName).count;
    maxIndices += geo.index ? geo.index.count : 0;

    const restHeight = Math.max(
      1e-4,
      (rig.restBounds.maxY - rig.restBounds.minY) * rig.worldScale,
    );
    const defaultCenterY =
      rig.footOffset +
      (rig.restBounds.minY + rig.restBounds.maxY) * 0.5 * rig.worldScale;
    const override = options.rigBounds?.[t];
    quadSizes[t] = override?.quadSize ?? restHeight * quadSizeFactor;
    centerOffsets[t] = override?.centerY ?? defaultCenterY;

    const baseDesc = rigClipOffsets[t];
    for (let c = 0; c < rig.clips.length; c++) {
      const clip = rig.clips[c];
      const descIdx = baseDesc + c;
      const o = descIdx * 4;
      bakedClipDesc[o + 0] = clip.frameOffset;
      bakedClipDesc[o + 1] = Math.max(0, clip.frameCount - 1);
      bakedClipDesc[o + 2] = Math.max(clip.duration, minPlaybackDurationSec);
      bakedClipDesc[o + 3] = clip.loop ? 1 : 0;

      const impFrames = resolveFramesForClip(
        options.framesPerClip,
        defaultFrames,
        t,
        clip,
      );
      clipStartLayers[descIdx] = runningLayer;
      clipFrameCounts[descIdx] = impFrames;

      const impSpeed = resolveSpeedForClip(options.clipSpeeds, t, clip);
      impostorClipDesc[o + 0] = runningLayer;
      impostorClipDesc[o + 1] = impFrames;
      impostorClipDesc[o + 2] = Math.max(
        clip.duration / impSpeed,
        minPlaybackDurationSec,
      );
      impostorClipDesc[o + 3] = clip.loop ? 1 : 0;
      runningLayer += impFrames;
    }
  }
  const bakeInstData = new Float32Array(4);
  const bakeInstTex = new THREE.DataTexture(
    bakeInstData,
    1,
    1,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  bakeInstTex.minFilter = THREE.NearestFilter;
  bakeInstTex.magFilter = THREE.NearestFilter;
  bakeInstTex.generateMipmaps = false;
  bakeInstTex.flipY = false;

  const bakeTimeUniform = { value: 0 };
  const bakeClipDescUniform = { value: bakedClipDesc };

  const bakeMat = createBatchedSkinnedMaterial({
    map: options.diffuseMap,
    useMapArray: options.useMapArray,
    boneTexture: baked.boneTexture,
    instanceDataTexture: bakeInstTex,
    influenceCount: 4,
    useDynamicPose: false,
    clipDescCount: Math.max(1, totalDescriptors),
    timeUniform: bakeTimeUniform,
    clipDescUniform: bakeClipDescUniform,
    tier: "lambert",
    minPlaybackDurationSec,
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
    const geo = geos[Math.min(bakeSourceLod, geos.length - 1)];
    geomIds.push(bakeMesh.addGeometry(geo));
  }
  const instId = bakeMesh.addInstance(geomIds[0]);

  const bakeScene = new THREE.Scene();
  bakeScene.add(bakeMesh);
  const lightingCfg = options.lighting;
  if (lightingCfg?.environment !== undefined) {
    bakeScene.environment = lightingCfg.environment;
  }

  let hemiLight: THREE.HemisphereLight | null = null;
  if (lightingCfg?.hemiLight !== false) {
    const h = lightingCfg?.hemiLight;
    hemiLight = new THREE.HemisphereLight(
      h?.skyColor ?? 0xdbe8ff,
      h?.groundColor ?? 0x3b332b,
      h?.intensity ?? 1.1,
    );
    bakeScene.add(hemiLight);
  }

  let dirLight: THREE.DirectionalLight | null = null;
  if (lightingCfg?.dirLight !== false) {
    const d = lightingCfg?.dirLight;
    const pos = d?.position ?? [40, 70, 35];
    dirLight = new THREE.DirectionalLight(
      d?.color ?? 0xfff4e0,
      d?.intensity ?? 2.2,
    );
    dirLight.position.set(pos[0], pos[1], pos[2]);
    bakeScene.add(dirLight);
  }

  const customSceneCleanup = lightingCfg?.setupScene?.(bakeScene);

  const orthoCam = new THREE.OrthographicCamera(
    -1,
    1,
    1,
    -1,
    camNear,
    camFar,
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
  const clearColor = new THREE.Color(bakeClearColor);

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
        const rig = baked.rigs[t];
        const baseDesc = rigClipOffsets[t];
        if (rig.clips.length === 0) continue;

        const firstDesc = baseDesc;
        const lastDesc = baseDesc + rig.clips.length - 1;
        const typeStartLayer = clipStartLayers[firstDesc];
        const typeEndLayer = clipStartLayers[lastDesc] + clipFrameCounts[lastDesc];
        if (typeEndLayer <= batchStart || typeStartLayer >= batchEnd) continue;

        for (let c = 0; c < rig.clips.length; c++) {
          const clip = rig.clips[c];
          const descIdx = baseDesc + c;
          const frameCount = clipFrameCounts[descIdx];
          const clipStartLayer = clipStartLayers[descIdx];
          const clipEndLayer = clipStartLayer + frameCount;
          if (clipEndLayer <= batchStart || clipStartLayer >= batchEnd) {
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

          if (activeDesc !== descIdx) {
            activeDesc = descIdx;
            bakeInstData[0] = -1;
            bakeInstData[1] = 0;
            bakeInstData[2] = descIdx;
            bakeInstData[3] = rig.texLayer;
            bakeInstTex.needsUpdate = true;
          }

          const centerY = centerOffsets[t];

          for (let f = 0; f < frameCount; f++) {
            const globalLayer = clipStartLayer + f;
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
        }
      }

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

    if (typeof customSceneCleanup === "function") {
      customSceneCleanup();
    }
    bakeScene.environment = null;
    bakeScene.clear();
    blitScene.clear();
    hemiLight?.dispose();
    dirLight?.dispose();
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
  texture.name = atlasTextureName;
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
    rigClipOffsets,
    quadSizes,
    centerOffsets,
    dispose,
  };
}