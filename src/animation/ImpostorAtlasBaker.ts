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
  renderTarget: THREE.WebGLRenderTarget;
  texture: THREE.Texture;
  cellSize: number;
  atlasCols: number;
  atlasRows: number;
  atlasWidth: number;
  atlasHeight: number;
  azimuthCount: number;
  elevationsDeg: readonly [number, number];
  /** Packed per (type * ANIM_STATE_COUNT + state): (frameOffset, frameCount, duration, loop) */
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
  const viewCount = azimuthCount * elevationsDeg.length;

  let framesPerType = 0;
  for (let s = 0; s < ENEMY_ANIM_STATES.length; s++) {
    framesPerType += IMPOSTOR_CONFIG.framesPerState[ENEMY_ANIM_STATES[s]];
  }

  const totalCells = typeCount * framesPerType * viewCount;
  const maxAtlasSize = Math.min(
    IMPOSTOR_CONFIG.maxAtlasSize,
    renderer.capabilities.maxTextureSize,
  );
  let cellSize: number = IMPOSTOR_CONFIG.cellSize;
  let atlasCols = Math.max(1, Math.floor(maxAtlasSize / cellSize));
  let atlasRows = Math.max(1, Math.ceil(totalCells / atlasCols));
  if (atlasRows * cellSize > maxAtlasSize) {
    const gridSide = Math.max(1, Math.ceil(Math.sqrt(totalCells)));
    cellSize = Math.max(8, Math.floor(maxAtlasSize / gridSide));
    atlasCols = Math.max(1, Math.floor(maxAtlasSize / cellSize));
    atlasRows = Math.max(1, Math.ceil(totalCells / atlasCols));
  }

  const atlasWidth = atlasCols * cellSize;
  const atlasHeight = atlasRows * cellSize;

  const useHalfFloat =
    renderer.capabilities.isWebGL2 &&
    (renderer.extensions.has("EXT_color_buffer_half_float") ||
      renderer.extensions.has("EXT_color_buffer_float"));

  const rt = new THREE.WebGLRenderTarget(atlasWidth, atlasHeight, {
    type: useHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
    depthBuffer: true,
    stencilBuffer: false,
  });
  rt.texture.name = IMPOSTOR_CONFIG.names.atlasTexture;
  rt.texture.colorSpace = THREE.NoColorSpace;
  rt.texture.wrapS = THREE.ClampToEdgeWrapping;
  rt.texture.wrapT = THREE.ClampToEdgeWrapping;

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

    for (let s = 0; s < ANIM_STATE_COUNT; s++) {
      const clip = rig.clips[ENEMY_ANIM_STATES[s]];
      const o = (t * ANIM_STATE_COUNT + s) * 4;
      bakedClipDesc[o + 0] = clip.frameOffset;
      bakedClipDesc[o + 1] = Math.max(0, clip.frameCount - 1);
      bakedClipDesc[o + 2] = Math.max(
        clip.duration,
        ANIMATION_CONFIG.minPlaybackDurationSec,
      );
      bakedClipDesc[o + 3] = clip.loop ? 1 : 0;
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

  try {
    renderer.autoClear = false;
    renderer.sortObjects = false;

    rt.viewport.set(0, 0, atlasWidth, atlasHeight);
    rt.scissor.set(0, 0, atlasWidth, atlasHeight);
    rt.scissorTest = false;
    renderer.setRenderTarget(rt);
    renderer.setClearColor(clearColor, 0);
    renderer.clear(true, true, false);

    for (let t = 0; t < typeCount; t++) {
      const rig = baked.rigs[t];
      if (t > 0) {
        bakeMesh.setGeometryIdAt(instId, geomIds[t]);
      }
      tempPos.set(0, rig.footOffset, 0);
      tempQuat.identity();
      tempScale.setScalar(rig.worldScale);
      tempMat.compose(tempPos, tempQuat, tempScale);
      bakeMesh.setMatrixAt(instId, tempMat);

      const halfExtent = quadSizes[t] * 0.5;
      const centerY = centerOffsets[t];
      orthoCam.left = -halfExtent;
      orthoCam.right = halfExtent;
      orthoCam.top = halfExtent;
      orthoCam.bottom = -halfExtent;
      orthoCam.updateProjectionMatrix();

      let localFrameOffset = 0;

      for (let s = 0; s < ENEMY_ANIM_STATES.length; s++) {
        const state = ENEMY_ANIM_STATES[s];
        const clip = rig.clips[state];
        const frameCount = IMPOSTOR_CONFIG.framesPerState[state];

        const o = (t * ANIM_STATE_COUNT + s) * 4;
        impostorClipDesc[o + 0] = t * framesPerType + localFrameOffset;
        impostorClipDesc[o + 1] = frameCount;
        impostorClipDesc[o + 2] = Math.max(
          clip.duration,
          ANIMATION_CONFIG.minPlaybackDurationSec,
        );
        impostorClipDesc[o + 3] = clip.loop ? 1 : 0;

        bakeInstData[0] = -1;
        bakeInstData[1] = 0;
        bakeInstData[2] = t * ANIM_STATE_COUNT + s;
        bakeInstData[3] = rig.def.texLayer;
        bakeInstTex.needsUpdate = true;

        for (let f = 0; f < frameCount; f++) {
          const progress = clip.loop
            ? f / frameCount
            : frameCount > 1
              ? f / (frameCount - 1)
              : 0;
          bakeTimeUniform.value = progress * clip.duration;

          const globalFrame = t * framesPerType + localFrameOffset + f;

          for (let el = 0; el < elevationsDeg.length; el++) {
            const phi = THREE.MathUtils.degToRad(elevationsDeg[el]);
            const cosPhi = Math.cos(phi);
            const sinPhi = Math.sin(phi);

            for (let az = 0; az < azimuthCount; az++) {
              const theta = (az / azimuthCount) * Math.PI * 2;
              orthoCam.position.set(
                camDist * cosPhi * Math.sin(theta),
                centerY + camDist * sinPhi,
                camDist * cosPhi * Math.cos(theta),
              );
              orthoCam.lookAt(0, centerY, 0);
              orthoCam.updateMatrixWorld();

              const viewIdx = el * azimuthCount + az;
              const cellIdx = globalFrame * viewCount + viewIdx;
              const col = cellIdx % atlasCols;
              const row = Math.floor(cellIdx / atlasCols);
              const vx = col * cellSize;
              const vy = row * cellSize;

              rt.viewport.set(vx, vy, cellSize, cellSize);
              rt.scissor.set(vx, vy, cellSize, cellSize);
              rt.scissorTest = true;
              renderer.setRenderTarget(rt);
              renderer.clearDepth();
              renderer.render(bakeScene, orthoCam);
            }
          }
        }

        localFrameOffset += frameCount;
      }
    }
  } finally {
    rt.viewport.set(0, 0, atlasWidth, atlasHeight);
    rt.scissor.set(0, 0, atlasWidth, atlasHeight);
    rt.scissorTest = false;
    renderer.setRenderTarget(prevTarget);
    renderer.setScissorTest(false);
    renderer.autoClear = prevAutoClear;
    renderer.sortObjects = prevSortObjects;
    renderer.setClearColor(prevClearColor, prevClearAlpha);

    bakeScene.clear();
    hemiLight.dispose();
    dirLight.dispose();
    bakeMesh.dispose();
    bakeMat.dispose();
    bakeInstTex.dispose();
  }

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    rt.dispose();
  };

  return {
    renderTarget: rt,
    texture: rt.texture,
    cellSize,
    atlasCols,
    atlasRows,
    atlasWidth,
    atlasHeight,
    azimuthCount,
    elevationsDeg,
    clipDesc: impostorClipDesc,
    quadSizes,
    centerOffsets,
    dispose,
  };
}
