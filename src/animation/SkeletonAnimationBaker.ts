import * as THREE from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import type {
  EnemyAnimState,
  EnemyDef,
  EnemyId,
} from "../config/demoConfig";

export interface BakedClipInfo {
  state: EnemyAnimState;
  frameOffset: number;
  frameCount: number;
  duration: number;
  loop: boolean;
}

export interface BakedEnemyRig {
  enemyIndex: number;
  def: EnemyDef;
  worldScale: number;
  footOffset: number;
  /** Always 3 geometries: LOD0 (<=4 bones), LOD1 (<=2 bones), LOD2 (1 bone) */
  lodGeometries: [
    THREE.BufferGeometry,
    THREE.BufferGeometry,
    THREE.BufferGeometry,
  ];
  clips: Record<EnemyAnimState, BakedClipInfo>;
}

export interface CombinedBakedAnimations {
  /** Shared RGBA32F texture: width = maxBones * 2, height = totalFramesAllTypes */
  boneTexture: THREE.DataTexture;
  /** Shared RGBA32F texture: width = maxBones, height = enemyTypesCount */
  bindPoseTexture: THREE.DataTexture;
  rigs: BakedEnemyRig[];
  rigsById: Map<EnemyId, BakedEnemyRig>;
  maxBones: number;
  totalFrames: number;
  dispose: () => void;
}

const ANIM_STATES: readonly EnemyAnimState[] = ["dance", "chase", "attack"];

const _tempMat = new THREE.Matrix4();
const _tempPos = new THREE.Vector3();
const _tempQuat = new THREE.Quaternion();
const _tempScale = new THREE.Vector3();
const _bindInverse = new THREE.Matrix4();
const _normalMat = new THREE.Matrix3();
const _sortWeights = new Float32Array(4);
const _sortIndices = new Float32Array(4);

function findMatchingClip(
  clips: THREE.AnimationClip[],
  aliases: readonly string[],
): THREE.AnimationClip | null {
  for (let a = 0; a < aliases.length; a++) {
    const alias = aliases[a].toLowerCase();
    const exact = clips.find((c) => c.name.toLowerCase() === alias);
    if (exact) return exact;
  }
  for (let a = 0; a < aliases.length; a++) {
    const alias = aliases[a].toLowerCase();
    const partial = clips.find((c) => c.name.toLowerCase().includes(alias));
    if (partial) return partial;
  }
  return clips[0] ?? null;
}

function stripScaleTracks(clip: THREE.AnimationClip): THREE.AnimationClip {
  const cloned = clip.clone();
  cloned.tracks = cloned.tracks.filter(
    (track) => !track.name.toLowerCase().endsWith(".scale"),
  );
  return cloned;
}

function bakeSingleClipData(
  root: THREE.Object3D,
  skinnedMesh: THREE.SkinnedMesh,
  clip: THREE.AnimationClip,
  fps: number,
  speed: number,
): {
  data: Float32Array;
  frameCount: number;
  duration: number;
  bonesAmount: number;
} {
  const skeleton = skinnedMesh.skeleton;
  const bonesAmount = skeleton.bones.length;
  const sourceDuration = Math.max(clip.duration, 0.001);
  const safeSpeed = speed > 0 ? speed : 1;
  const duration = sourceDuration / safeSpeed;
  const frameCount = Math.max(1, Math.floor(sourceDuration * fps) + 1);
  const sourceStep =
    frameCount > 1 ? sourceDuration / (frameCount - 1) : 0;

  const textureWidth = bonesAmount * 2;
  const data = new Float32Array(textureWidth * frameCount * 4);

  const mixer = new THREE.AnimationMixer(root);
  const action = mixer.clipAction(clip);
  action.setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();

  for (let f = 0; f < frameCount; f++) {
    mixer.setTime(f * sourceStep);
    root.updateWorldMatrix(true, true);
    skeleton.update();

    const boneMatrices = skeleton.boneMatrices;
    if (!boneMatrices) continue;
    const rowBase = f * textureWidth * 4;

    for (let b = 0; b < bonesAmount; b++) {
      _tempMat.fromArray(boneMatrices, b * 16);
      _tempMat.decompose(_tempPos, _tempQuat, _tempScale);
      _tempQuat.normalize();

      const base = rowBase + b * 8;
      data[base + 0] = _tempQuat.x;
      data[base + 1] = _tempQuat.y;
      data[base + 2] = _tempQuat.z;
      data[base + 3] = _tempQuat.w;
      data[base + 4] = _tempPos.x;
      data[base + 5] = _tempPos.y;
      data[base + 6] = _tempPos.z;
      data[base + 7] = 1.0;
    }
  }

  action.stop();
  mixer.stopAllAction();
  mixer.uncacheClip(clip);
  mixer.uncacheRoot(root);

  skeleton.pose();
  root.updateWorldMatrix(true, true);
  skeleton.update();

  return { data, frameCount, duration, bonesAmount };
}

function computeBindWorldPositions(skeleton: THREE.Skeleton): Float32Array {
  const bonesAmount = skeleton.bones.length;
  const out = new Float32Array(bonesAmount * 3);
  for (let i = 0; i < bonesAmount; i++) {
    _bindInverse.copy(skeleton.boneInverses[i]).invert();
    out[i * 3 + 0] = _bindInverse.elements[12];
    out[i * 3 + 1] = _bindInverse.elements[13];
    out[i * 3 + 2] = _bindInverse.elements[14];
  }
  return out;
}
/**
 * Normalizes a skinned geometry so all enemy types and LODs share the exact
 * same vertex attribute layout required by THREE.BatchedMesh:
 *   position(f32x3), normal(f32x3), uv(f32x2), skinIndex(f32x4), skinWeight(f32x4)
 */
function prepareLodGeometry(
  sourceMesh: THREE.SkinnedMesh,
  maxBonesPerVertex: 1 | 2 | 4,
): THREE.BufferGeometry {
  const geo = sourceMesh.geometry.clone();

  // Bake bindMatrix into vertices and normals so the shader needs no per-type bindMatrix
  const bindMat = sourceMesh.bindMatrix;
  const posAttr = geo.getAttribute("position") as THREE.BufferAttribute;
  const vertCount = posAttr.count;

  const posArr = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    _tempPos.fromBufferAttribute(posAttr, i).applyMatrix4(bindMat);
    posArr[i * 3 + 0] = _tempPos.x;
    posArr[i * 3 + 1] = _tempPos.y;
    posArr[i * 3 + 2] = _tempPos.z;
  }

  let normAttr = geo.getAttribute("normal") as THREE.BufferAttribute | undefined;
  if (!normAttr) {
    geo.computeVertexNormals();
    normAttr = geo.getAttribute("normal") as THREE.BufferAttribute;
  }
  _normalMat.getNormalMatrix(bindMat);
  const normArr = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    _tempPos.fromBufferAttribute(normAttr, i).applyMatrix3(_normalMat).normalize();
    normArr[i * 3 + 0] = _tempPos.x;
    normArr[i * 3 + 1] = _tempPos.y;
    normArr[i * 3 + 2] = _tempPos.z;
  }

  const uvAttr = geo.getAttribute("uv") as THREE.BufferAttribute | undefined;
  const uvArr = new Float32Array(vertCount * 2);
  if (uvAttr) {
    for (let i = 0; i < vertCount; i++) {
      uvArr[i * 2 + 0] = uvAttr.getX(i);
      uvArr[i * 2 + 1] = uvAttr.getY(i);
    }
  }
  const srcIndex = geo.getAttribute("skinIndex") as THREE.BufferAttribute;
  const srcWeight = geo.getAttribute("skinWeight") as THREE.BufferAttribute;
  const outIndex = new Float32Array(vertCount * 4);
  const outWeight = new Float32Array(vertCount * 4);

  for (let v = 0; v < vertCount; v++) {
    _sortIndices[0] = srcIndex.getX(v);
    _sortIndices[1] = srcIndex.getY(v);
    _sortIndices[2] = srcIndex.getZ(v);
    _sortIndices[3] = srcIndex.getW(v);

    _sortWeights[0] = srcWeight.getX(v);
    _sortWeights[1] = srcWeight.getY(v);
    _sortWeights[2] = srcWeight.getZ(v);
    _sortWeights[3] = srcWeight.getW(v);

    // Selection sort top influences descending
    for (let a = 0; a < 3; a++) {
      let max = a;
      for (let b = a + 1; b < 4; b++) {
        if (_sortWeights[b] > _sortWeights[max]) max = b;
      }
      if (max !== a) {
        const tw = _sortWeights[a];
        _sortWeights[a] = _sortWeights[max];
        _sortWeights[max] = tw;
        const ti = _sortIndices[a];
        _sortIndices[a] = _sortIndices[max];
        _sortIndices[max] = ti;
      }
    }

    let sum = 0;
    for (let k = 0; k < maxBonesPerVertex; k++) {
      sum += _sortWeights[k];
    }
    const invSum = sum > 1e-6 ? 1 / sum : 0;

    const base = v * 4;
    for (let k = 0; k < maxBonesPerVertex; k++) {
      outIndex[base + k] = _sortIndices[k];
      outWeight[base + k] = sum > 1e-6 ? _sortWeights[k] * invSum : (k === 0 ? 1 : 0);
    }
    for (let k = maxBonesPerVertex; k < 4; k++) {
      outIndex[base + k] = 0;
      outWeight[base + k] = 0;
    }
  }

  // Ensure every geometry is indexed for BatchedMesh compatibility
  let indexAttr = geo.getIndex();
  if (!indexAttr) {
    const seq = new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) seq[i] = i;
    indexAttr = new THREE.BufferAttribute(seq, 1);
  }

  // Strip all existing attributes and attach the canonical 5 attributes
  for (const attrName of Object.keys(geo.attributes)) {
    geo.deleteAttribute(attrName);
  }

  geo.setAttribute("position", new THREE.BufferAttribute(posArr, 3, false));
  geo.setAttribute("normal", new THREE.BufferAttribute(normArr, 3, false));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvArr, 2, false));
  geo.setAttribute("skinIndex", new THREE.BufferAttribute(outIndex, 4, false));
  geo.setAttribute("skinWeight", new THREE.BufferAttribute(outWeight, 4, false));
  geo.setIndex(indexAttr);

  geo.computeBoundingBox();
  if (geo.boundingBox) {
    // Expand bounds generously to cover animated poses without frustum flicker
    const size = geo.boundingBox.getSize(_tempPos);
    const pad = Math.max(size.x, size.y, size.z) * 0.5;
    geo.boundingBox.expandByScalar(pad);
    geo.boundingSphere = new THREE.Sphere();
    geo.boundingBox.getBoundingSphere(geo.boundingSphere);
  } else {
    geo.computeBoundingSphere();
  }

  return geo;
}
export function bakeCombinedEnemyAnimations(
  enemyDefs: readonly EnemyDef[],
  enemyGlbs: Map<EnemyId, GLTF>,
  fps: number,
): CombinedBakedAnimations {
  interface TempClipEntry {
    state: EnemyAnimState;
    data: Float32Array;
    frameCount: number;
    duration: number;
    loop: boolean;
  }

  interface TempRigData {
    enemyIndex: number;
    def: EnemyDef;
    worldScale: number;
    footOffset: number;
    bonesAmount: number;
    bindWorldPositions: Float32Array;
    lodGeometries: [
      THREE.BufferGeometry,
      THREE.BufferGeometry,
      THREE.BufferGeometry,
    ];
    clips: TempClipEntry[];
  }

  const tempRigs: TempRigData[] = [];
  let maxBones = 1;
  let totalFrames = 0;

  for (let e = 0; e < enemyDefs.length; e++) {
    const def = enemyDefs[e];
    const gltf = enemyGlbs.get(def.id);
    if (!gltf || !gltf.scene) {
      throw new Error(`[SkeletonAnimationBaker] Missing GLTF for "${def.id}"`);
    }

    const root = gltf.scene;
    const savedPos = root.position.clone();
    const savedQuat = root.quaternion.clone();
    const savedScale = root.scale.clone();

    root.position.set(0, 0, 0);
    root.quaternion.identity();
    root.scale.set(1, 1, 1);
    root.updateMatrixWorld(true);

    const skinnedMeshes: THREE.SkinnedMesh[] = [];
    root.traverse((child) => {
      if ((child as THREE.SkinnedMesh).isSkinnedMesh) {
        skinnedMeshes.push(child as THREE.SkinnedMesh);
      }
    });

    if (skinnedMeshes.length === 0) {
      throw new Error(
        `[SkeletonAnimationBaker] No SkinnedMesh found in "${def.glbPath}"`,
      );
    }

    // Sort descending by vertex count: LOD0 = highest detail, LOD2 = lowest
    skinnedMeshes.sort(
      (a, b) =>
        (b.geometry.getAttribute("position")?.count ?? 0) -
        (a.geometry.getAttribute("position")?.count ?? 0),
    );

    const primaryMesh = skinnedMeshes[0];
    const skeleton = primaryMesh.skeleton;
    skeleton.pose();
    root.updateWorldMatrix(true, true);
    skeleton.update();

    const bonesAmount = skeleton.bones.length;
    if (bonesAmount > maxBones) maxBones = bonesAmount;

    const lod0Source = skinnedMeshes[0];
    const lod1Source = skinnedMeshes[1] ?? skinnedMeshes[skinnedMeshes.length - 1];
    const lod2Source = skinnedMeshes[2] ?? skinnedMeshes[skinnedMeshes.length - 1];

    const lod0Geo = prepareLodGeometry(lod0Source, 4);
    const lod1Geo = prepareLodGeometry(lod1Source, 2);
    const lod2Geo = prepareLodGeometry(lod2Source, 1);

    // Undo expansion padding temporarily? Better: measure raw vertex min/max Y directly
    const pos0 = lod0Geo.getAttribute("position") as THREE.BufferAttribute;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let v = 0; v < pos0.count; v++) {
      const y = pos0.getY(v);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const sourceHeight = maxY - minY;
    const worldScale = sourceHeight > 1e-5 ? def.targetHeight / sourceHeight : 1;
    const footOffset = -minY * worldScale;

    const bindWorldPositions = computeBindWorldPositions(skeleton);
    const glbClips = (gltf.animations ?? []).map(stripScaleTracks);

    const rigClips: TempClipEntry[] = [];
    for (let s = 0; s < ANIM_STATES.length; s++) {
      const state = ANIM_STATES[s];
      const clip = findMatchingClip(glbClips, def.clipAliases[state]);
      if (!clip) {
        throw new Error(
          `[SkeletonAnimationBaker] No animation clip matched "${state}" in "${def.glbPath}"`,
        );
      }

      const baked = bakeSingleClipData(
        root,
        primaryMesh,
        clip,
        fps,
        def.clipSpeeds[state],
      );

      rigClips.push({
        state,
        data: baked.data,
        frameCount: baked.frameCount,
        duration: baked.duration,
        loop: state !== "attack",
      });
      totalFrames += baked.frameCount;
    }

    root.position.copy(savedPos);
    root.quaternion.copy(savedQuat);
    root.scale.copy(savedScale);
    root.updateMatrixWorld(true);

    tempRigs.push({
      enemyIndex: e,
      def,
      worldScale,
      footOffset,
      bonesAmount,
      bindWorldPositions,
      lodGeometries: [lod0Geo, lod1Geo, lod2Geo],
      clips: rigClips,
    });
  }
  // Pack all baked clip rows into one combined RGBA32F boneTexture
  const boneTexWidth = maxBones * 2;
  const combinedBoneData = new Float32Array(boneTexWidth * totalFrames * 4);
  const rigs: BakedEnemyRig[] = [];
  const rigsById = new Map<EnemyId, BakedEnemyRig>();

  let rowOffset = 0;
  for (let r = 0; r < tempRigs.length; r++) {
    const tr = tempRigs[r];
    const srcWidth = tr.bonesAmount * 2;
    const clipRecord = {} as Record<EnemyAnimState, BakedClipInfo>;

    for (let c = 0; c < tr.clips.length; c++) {
      const clip = tr.clips[c];
      const clipOffset = rowOffset;

      // Copy row-by-row because srcWidth <= boneTexWidth
      for (let f = 0; f < clip.frameCount; f++) {
        const srcStart = f * srcWidth * 4;
        const dstStart = (clipOffset + f) * boneTexWidth * 4;
        combinedBoneData.set(
          clip.data.subarray(srcStart, srcStart + srcWidth * 4),
          dstStart,
        );
      }

      clipRecord[clip.state] = {
        state: clip.state,
        frameOffset: clipOffset,
        frameCount: clip.frameCount,
        duration: clip.duration,
        loop: clip.loop,
      };
      rowOffset += clip.frameCount;
    }

    const bakedRig: BakedEnemyRig = {
      enemyIndex: tr.enemyIndex,
      def: tr.def,
      worldScale: tr.worldScale,
      footOffset: tr.footOffset,
      lodGeometries: tr.lodGeometries,
      clips: clipRecord,
    };
    rigs.push(bakedRig);
    rigsById.set(tr.def.id, bakedRig);
  }

  const boneTexture = new THREE.DataTexture(
    combinedBoneData,
    boneTexWidth,
    Math.max(1, totalFrames),
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  boneTexture.name = "combinedBoneTexture";
  boneTexture.minFilter = THREE.NearestFilter;
  boneTexture.magFilter = THREE.NearestFilter;
  boneTexture.generateMipmaps = false;
  boneTexture.flipY = false;
  boneTexture.needsUpdate = true;

  // Pack bind-pose world positions into one row per enemy type
  const enemyCount = Math.max(1, tempRigs.length);
  const bindPoseData = new Float32Array(maxBones * enemyCount * 4);
  for (let r = 0; r < tempRigs.length; r++) {
    const tr = tempRigs[r];
    const rowBase = r * maxBones * 4;
    for (let b = 0; b < tr.bonesAmount; b++) {
      const dst = rowBase + b * 4;
      bindPoseData[dst + 0] = tr.bindWorldPositions[b * 3 + 0];
      bindPoseData[dst + 1] = tr.bindWorldPositions[b * 3 + 1];
      bindPoseData[dst + 2] = tr.bindWorldPositions[b * 3 + 2];
      bindPoseData[dst + 3] = 1.0;
    }
  }

  const bindPoseTexture = new THREE.DataTexture(
    bindPoseData,
    maxBones,
    enemyCount,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  bindPoseTexture.name = "combinedBindPoseTexture";
  bindPoseTexture.minFilter = THREE.NearestFilter;
  bindPoseTexture.magFilter = THREE.NearestFilter;
  bindPoseTexture.generateMipmaps = false;
  bindPoseTexture.flipY = false;
  bindPoseTexture.needsUpdate = true;

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    boneTexture.dispose();
    bindPoseTexture.dispose();
    for (let r = 0; r < rigs.length; r++) {
      const geos = rigs[r].lodGeometries;
      for (let g = 0; g < geos.length; g++) {
        geos[g].dispose();
      }
    }
  };

  return {
    boneTexture,
    bindPoseTexture,
    rigs,
    rigsById,
    maxBones,
    totalFrames,
    dispose,
  };
}