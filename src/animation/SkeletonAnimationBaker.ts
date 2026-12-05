import * as THREE from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  ANIMATION_CONFIG,
  BONE_TEXELS_PER_BONE,
  BONE_TEX_FLOATS_PER_BONE,
  INVERSE_BIND_MATRIX_STRIDE,
  LOCAL_BONE_STRIDE,
  MATRIX4_STRIDE,
  DATA_TEXTURE_CONFIG,
  SKINNING_ATTRS,
} from "../config/animationConfig";
import {
  ANIM_STATE_LOOP,
  ENEMY_ANIM_STATES,
  type EnemyAnimState,
  type EnemyDef,
  type EnemyId,
} from "../config/enemiesConfig";
import { LOD_CONFIG } from "../config/lodConfig";

export { LOCAL_BONE_STRIDE };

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
  /** LOD0 = highest vertex count. Count is derived from the GLB meshes. */
  lodGeometries: THREE.BufferGeometry[];
  /** Squared-distance thresholds, length = lodGeometries.length - 1 */
  lodDistances: number[];
  clips: Record<EnemyAnimState, BakedClipInfo>;
  /** Parent bone index per bone; -1 when the bone has no parent bone. */
  parentBoneIndices: Int16Array;
  /** Bone indices ordered so every parent comes before its children. */
  boneOrder: Uint16Array;
  /** Effective bind-space inverse matrix per bone (boneInverses[b] * bindMatrix), 16 floats per bone. */
  boneInverseMatrices: Float32Array;
}

export interface CombinedBakedAnimations {
  /** Shared RGBA32F texture: width = maxBones * 2, height = totalFramesAllTypes */
  boneTexture: THREE.DataTexture;
  /** Backing store of `boneTexture`, including the reserved dynamic row tail. */
  boneData: Float32Array;
  /** Rows reserved above the static frames for CPU-built crossfade poses. */
  dynamicRowCount: number;
  /**
   * Per-frame bone-local TRS rows, CPU only. Uses the exact same row layout as
   * `boneTexture`, so a frame index addresses both arrays. Crossfades blend
   * these local transforms and rebuild world matrices, which keeps bone
   * lengths intact instead of blending world-space matrices.
   */
  localBoneData: Float32Array;
  /** Width of `boneTexture` and `localBoneData` in texels. */
  boneTexWidth: number;
  rigs: BakedEnemyRig[];
  rigsById: Map<EnemyId, BakedEnemyRig>;
  maxBones: number;
  totalFrames: number;
  dispose: () => void;
}

// Stride constants are defined in src/config/animationConfig.ts.



const _tempMat = new THREE.Matrix4();
const _tempPos = new THREE.Vector3();
const _tempQuat = new THREE.Quaternion();
const _tempScale = new THREE.Vector3();
const _parentWorldInverse = new THREE.Matrix4();
const _localMat = new THREE.Matrix4();
const _localPos = new THREE.Vector3();
const _localQuat = new THREE.Quaternion();
const _localScale = new THREE.Vector3();
const _sortWeights = new Float32Array(4);
const _sortIndices = new Float32Array(4);
const _skinMat = new THREE.Matrix4();
const _invMat = new THREE.Matrix4();

function findMatchingClip(
  clips: THREE.AnimationClip[],
  aliases: readonly string[],
  stateLabel: EnemyAnimState,
  glbPath: string,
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
  const fallback = clips[0] ?? null;
  if (fallback) {
    console.warn(
      `[SkeletonAnimationBaker] No clip matched aliases [${aliases.join(", ")}] ` +
        `for state "${stateLabel}" in "${glbPath}"; falling back to "${fallback.name}".`,
    );
  }
  return fallback;
}

interface NodeRestPose {
  object: THREE.Object3D;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

function captureHierarchyRestPose(root: THREE.Object3D): NodeRestPose[] {
  const entries: NodeRestPose[] = [];
  root.traverse((object) => {
    entries.push({
      object,
      position: object.position.clone(),
      quaternion: object.quaternion.clone(),
      scale: object.scale.clone(),
    });
  });
  return entries;
}

function restoreHierarchyRestPose(restPose: readonly NodeRestPose[]): void {
  for (let i = 0; i < restPose.length; i++) {
    const entry = restPose[i];
    entry.object.position.copy(entry.position);
    entry.object.quaternion.copy(entry.quaternion);
    entry.object.scale.copy(entry.scale);
  }
}

function measureSkinnedRestVerticalBounds(
  skinnedMesh: THREE.SkinnedMesh,
  geometry: THREE.BufferGeometry,
): { minY: number; maxY: number } {
  const posAttr = geometry.getAttribute(SKINNING_ATTRS.position) as THREE.BufferAttribute;
  const skinIdxAttr = geometry.getAttribute(SKINNING_ATTRS.skinIndex) as THREE.BufferAttribute;
  const skinWeightAttr = geometry.getAttribute(SKINNING_ATTRS.skinWeight) as THREE.BufferAttribute;
  const skeleton = skinnedMesh.skeleton;
  const boneMatrices = skeleton.boneMatrices;

  if (!boneMatrices) {
    let minY = Infinity;
    let maxY = -Infinity;
    for (let v = 0; v < posAttr.count; v++) {
      const y = posAttr.getY(v);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
      return { minY: 0, maxY: 0 };
    }
    return { minY, maxY };
  }

  const bonesAmount = skeleton.bones.length;
  const useBindInverse = skinnedMesh.bindMode === THREE.DetachedBindMode;
  const restSkinMats: THREE.Matrix4[] = new Array(bonesAmount);

  for (let b = 0; b < bonesAmount; b++) {
    _tempMat.fromArray(boneMatrices, b * MATRIX4_STRIDE);
    const mat = new THREE.Matrix4();
    if (useBindInverse) {
      mat.multiplyMatrices(skinnedMesh.bindMatrixInverse, _tempMat);
      mat.multiply(skinnedMesh.bindMatrix);
    } else {
      mat.multiplyMatrices(_tempMat, skinnedMesh.bindMatrix);
    }
    restSkinMats[b] = mat;
  }

  const restPos = new THREE.Vector3();
  const tempSkinned = new THREE.Vector3();
  let minY = Infinity;
  let maxY = -Infinity;

  for (let v = 0; v < posAttr.count; v++) {
    restPos.set(posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v));
    let y = 0;

    const w0 = skinWeightAttr.getX(v);
    if (w0 > 0) {
      const m = restSkinMats[Math.round(skinIdxAttr.getX(v))];
      if (m) {
        tempSkinned.copy(restPos).applyMatrix4(m);
        y += tempSkinned.y * w0;
      }
    }
    const w1 = skinWeightAttr.getY(v);
    if (w1 > 0) {
      const m = restSkinMats[Math.round(skinIdxAttr.getY(v))];
      if (m) {
        tempSkinned.copy(restPos).applyMatrix4(m);
        y += tempSkinned.y * w1;
      }
    }
    const w2 = skinWeightAttr.getZ(v);
    if (w2 > 0) {
      const m = restSkinMats[Math.round(skinIdxAttr.getZ(v))];
      if (m) {
        tempSkinned.copy(restPos).applyMatrix4(m);
        y += tempSkinned.y * w2;
      }
    }
    const w3 = skinWeightAttr.getW(v);
    if (w3 > 0) {
      const m = restSkinMats[Math.round(skinIdxAttr.getW(v))];
      if (m) {
        tempSkinned.copy(restPos).applyMatrix4(m);
        y += tempSkinned.y * w3;
      }
    }

    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return { minY: 0, maxY: 0 };
  }
  return { minY, maxY };
}

interface BoneHierarchy {
  parentBoneIndices: Int16Array;
  boneOrder: Uint16Array;
}

/**
 * Collects the parent relation between skeleton bones and a parent-first
 * traversal order. The runtime crossfade walks this order to rebuild world
 * transforms from blended local ones.
 */
function buildBoneHierarchy(skeleton: THREE.Skeleton): BoneHierarchy {
  const bones = skeleton.bones;
  const count = bones.length;
  const indexByBone = new Map<THREE.Object3D, number>();
  for (let i = 0; i < count; i++) indexByBone.set(bones[i], i);

  const parentBoneIndices = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    const parent = bones[i].parent;
    const parentIndex = parent ? indexByBone.get(parent) : undefined;
    parentBoneIndices[i] = parentIndex === undefined ? -1 : parentIndex;
  }

  const order: number[] = [];
  const visited = new Uint8Array(count);
  let remaining = count;
  while (remaining > 0) {
    let progressed = false;
    for (let i = 0; i < count; i++) {
      if (visited[i] !== 0) continue;
      const parent = parentBoneIndices[i];
      if (parent >= 0 && visited[parent] === 0) continue;
      visited[i] = 1;
      order.push(i);
      remaining--;
      progressed = true;
    }
    if (!progressed) {
      // Broken hierarchy guard: append the rest in their original order.
      for (let i = 0; i < count; i++) {
        if (visited[i] !== 0) continue;
        visited[i] = 1;
        order.push(i);
      }
      break;
    }
  }

  return {
    parentBoneIndices,
    boneOrder: Uint16Array.from(order),
  };
}

type BoneInfluenceCount = 1 | 2 | 4;

/**
 * Keeps the first LODs fully smooth and progressively reduces the number of
 * bone influences for more distant ones. Works for any LOD count.
 */
export function getLodInfluenceCount(lodIndex: number): BoneInfluenceCount {
  const tiers = LOD_CONFIG.tiers;
  const tier = tiers[Math.min(lodIndex, tiers.length - 1)];
  return tier ? tier.influences : 1;
}

/**
 * Produces exactly `lodCount - 1` strictly increasing distance thresholds.
 * Configured values are used first; missing ones are extrapolated.
 */
export function resolveLodDistances(
  configured: readonly number[],
  lodCount: number,
): number[] {
  const needed = Math.max(0, lodCount - 1);
  const distances: number[] = [];

  for (let i = 0; i < needed; i++) {
    if (i < configured.length) {
      distances.push(configured[i]);
      continue;
    }

    const extrap = ANIMATION_CONFIG.lodDistanceExtrapolation;
    const prev =
      distances[i - 1] ??
      configured[configured.length - 1] ??
      extrap.fallbackBase;
    const prevPrev = distances[i - 2] ?? prev * extrap.minRatio;
    const step = Math.max(prev - prevPrev, prev * extrap.minRatio, extrap.minStep);
    distances.push(prev + step);
  }

  for (let i = 1; i < distances.length; i++) {
    if (distances[i] <= distances[i - 1]) {
      distances[i] =
        distances[i - 1] + ANIMATION_CONFIG.lodDistanceExtrapolation.minStep;
    }
  }

  return distances;
}

function assertUnitJointScale(
  scale: THREE.Vector3,
  clipName: string,
  frame: number,
  boneName: string,
): void {
  const eps = ANIMATION_CONFIG.jointScaleEpsilon;
  const finite =
    Number.isFinite(scale.x) &&
    Number.isFinite(scale.y) &&
    Number.isFinite(scale.z);
  const nearUnit =
    Math.abs(scale.x - 1) <= eps &&
    Math.abs(scale.y - 1) <= eps &&
    Math.abs(scale.z - 1) <= eps;

  if (finite && nearUnit) return;

  throw new Error(
    `[SkeletonAnimationBaker] Joint "${boneName}" in clip "${clipName}" ` +
      `at frame ${frame} has scale [${scale.x}, ${scale.y}, ${scale.z}]. ` +
      `Quaternion skinning supports only uniform unit scale.`,
  );
}

/**
 * Validates that every LOD mesh shares the same skeleton topology and bind
 * matrices as the primary mesh. Throws a descriptive error on mismatch.
 */
function validateLodSkeletons(
  primaryMesh: THREE.SkinnedMesh,
  lodSources: readonly THREE.SkinnedMesh[],
  glbPath: string,
): void {
  const primaryBones = primaryMesh.skeleton.bones;
  const primaryBind = primaryMesh.bindMatrix.elements;
  const primaryInverses = primaryMesh.skeleton.boneInverses;

  for (let l = 1; l < lodSources.length; l++) {
    const lodMesh = lodSources[l];
    const lodBones = lodMesh.skeleton.bones;
    const lodBind = lodMesh.bindMatrix.elements;
    const lodInverses = lodMesh.skeleton.boneInverses;

    if (lodBones.length !== primaryBones.length) {
      throw new Error(
        `[SkeletonAnimationBaker] LOD ${l} in "${glbPath}" has ${lodBones.length} bones, ` +
          `primary has ${primaryBones.length}. Skeletons must match.`,
      );
    }

    for (let b = 0; b < primaryBones.length; b++) {
      const a = primaryBones[b];
      const c = lodBones[b];
      if (c !== a && c.name !== a.name) {
        throw new Error(
          `[SkeletonAnimationBaker] LOD ${l} in "${glbPath}" bone[${b}] is "${c.name}", ` +
            `primary bone[${b}] is "${a.name}". Bone order/name mismatch.`,
        );
      }
    }

    const matEps = ANIMATION_CONFIG.lodMatrixCompareEpsilon;
    for (let e = 0; e < INVERSE_BIND_MATRIX_STRIDE; e++) {
      if (Math.abs(lodBind[e] - primaryBind[e]) > matEps) {
        throw new Error(
          `[SkeletonAnimationBaker] LOD ${l} in "${glbPath}" bindMatrix differs from primary.`,
        );
      }
    }

    if (lodMesh.bindMode !== primaryMesh.bindMode) {
      throw new Error(
        `[SkeletonAnimationBaker] LOD ${l} in \"${glbPath}\" bindMode differs from primary.`,
      );
    }

    for (let b = 0; b < primaryBones.length; b++) {
      const aInv = primaryInverses[b];
      const cInv = lodInverses[b];
      if (!aInv || !cInv) {
        throw new Error(
          `[SkeletonAnimationBaker] LOD ${l} in \"${glbPath}\" boneInverses[${b}] is missing.`,
        );
      }
      for (let e = 0; e < INVERSE_BIND_MATRIX_STRIDE; e++) {
        if (Math.abs(cInv.elements[e] - aInv.elements[e]) > matEps) {
          throw new Error(
            `[SkeletonAnimationBaker] LOD ${l} in "${glbPath}" boneInverses[${b}] differs from primary.`,
          );
        }
      }
    }
  }
}

function bakeSingleClipData(
  root: THREE.Object3D,
  skinnedMesh: THREE.SkinnedMesh,
  hierarchyRestPose: readonly NodeRestPose[],
  parentBoneIndices: Int16Array,
  clip: THREE.AnimationClip,
  fps: number,
  speed: number,
): {
  data: Float32Array;
  localData: Float32Array;
  frameCount: number;
  duration: number;
  bonesAmount: number;
} {
  const skeleton = skinnedMesh.skeleton;
  const bonesAmount = skeleton.bones.length;
  const bones = skeleton.bones;
  restoreHierarchyRestPose(hierarchyRestPose);
  const sourceDuration = Math.max(
    clip.duration,
    ANIMATION_CONFIG.minClipDurationSec,
  );
  const safeSpeed = speed > 0 ? speed : 1;
  const duration = sourceDuration / safeSpeed;
  const frameCount = Math.max(1, Math.floor(sourceDuration * fps) + 1);
  const sourceStep =
    frameCount > 1 ? sourceDuration / (frameCount - 1) : 0;

  const dataStride = bonesAmount * BONE_TEX_FLOATS_PER_BONE;
  const localStride = bonesAmount * LOCAL_BONE_STRIDE;
  const data = new Float32Array(dataStride * frameCount);
  const localData = new Float32Array(localStride * frameCount);

  const mixer = new THREE.AnimationMixer(root);
  const action = mixer.clipAction(clip);
  action.setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();

  skinnedMesh.updateMatrixWorld(true);

  const useBindInverse = skinnedMesh.bindMode === THREE.DetachedBindMode;

  for (let f = 0; f < frameCount; f++) {
    mixer.setTime(f * sourceStep);
    root.updateWorldMatrix(true, true);
    skeleton.update();

    const boneMatrices = skeleton.boneMatrices;
    if (!boneMatrices) continue;
    const rowBase = f * dataStride;
    const localRowBase = f * localStride;

    for (let b = 0; b < bonesAmount; b++) {
      const bone = bones[b];
      const base = rowBase + b * BONE_TEX_FLOATS_PER_BONE;
      const localBase = localRowBase + b * LOCAL_BONE_STRIDE;

      // World-space skinning matrix: bindMatrixInverse * boneMatrix * bindMatrix
      _tempMat.fromArray(boneMatrices, b * MATRIX4_STRIDE);
      if (useBindInverse) {
        _skinMat.multiplyMatrices(skinnedMesh.bindMatrixInverse, _tempMat);
        _skinMat.multiply(skinnedMesh.bindMatrix);
      } else {
        _skinMat.multiplyMatrices(_tempMat, skinnedMesh.bindMatrix);
      }
      _skinMat.decompose(_tempPos, _tempQuat, _tempScale);
      _tempQuat.normalize();
      assertUnitJointScale(_tempScale, clip.name, f, bone.name);

      data[base + 0] = _tempQuat.x;
      data[base + 1] = _tempQuat.y;
      data[base + 2] = _tempQuat.z;
      data[base + 3] = _tempQuat.w;
      data[base + 4] = _tempPos.x;
      data[base + 5] = _tempPos.y;
      data[base + 6] = _tempPos.z;
      data[base + 7] = ANIMATION_CONFIG.translationTexelW;

      // Parent-relative local transform for hierarchy-correct crossfades.
      const parent = parentBoneIndices[b];
      if (parent >= 0 && bone.matrixAutoUpdate) {
        _localPos.copy(bone.position);
        _localQuat.copy(bone.quaternion).normalize();
        _localScale.copy(bone.scale);
      } else {
        if (parent >= 0) {
          _parentWorldInverse.copy(bones[parent].matrixWorld).invert();
          _localMat.multiplyMatrices(_parentWorldInverse, bone.matrixWorld);
        } else if (useBindInverse) {
          _localMat.multiplyMatrices(skinnedMesh.bindMatrixInverse, bone.matrixWorld);
        } else {
          _localMat.copy(bone.matrixWorld);
        }
        _localMat.decompose(_localPos, _localQuat, _localScale);
        _localQuat.normalize();
      }

      localData[localBase + 0] = _localQuat.x;
      localData[localBase + 1] = _localQuat.y;
      localData[localBase + 2] = _localQuat.z;
      localData[localBase + 3] = _localQuat.w;
      localData[localBase + 4] = _localPos.x;
      localData[localBase + 5] = _localPos.y;
      localData[localBase + 6] = _localPos.z;
      localData[localBase + 7] = _localScale.x;
      localData[localBase + 8] = _localScale.y;
      localData[localBase + 9] = _localScale.z;
    }
  }

  action.stop();
  mixer.stopAllAction();
  mixer.uncacheClip(clip);
  mixer.uncacheRoot(root);

  restoreHierarchyRestPose(hierarchyRestPose);
  root.updateWorldMatrix(true, true);
  skeleton.update();

  return { data, localData, frameCount, duration, bonesAmount };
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
  const srcGeo = sourceMesh.geometry;

  // Copy original position and normal directly — the shader applies LBS
  // using bone.matrixWorld * boneInverse (baked as quat + translation).
  const posAttr = srcGeo.getAttribute(SKINNING_ATTRS.position) as THREE.BufferAttribute;
  const vertCount = posAttr.count;

  const posArr = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    posArr[i * 3 + 0] = posAttr.getX(i);
    posArr[i * 3 + 1] = posAttr.getY(i);
    posArr[i * 3 + 2] = posAttr.getZ(i);
  }

  const srcNormAttr = srcGeo.getAttribute(SKINNING_ATTRS.normal) as THREE.BufferAttribute | undefined;
  let normArr: Float32Array | null = null;
  if (srcNormAttr) {
    normArr = new Float32Array(vertCount * 3);
    for (let i = 0; i < vertCount; i++) {
      normArr[i * 3 + 0] = srcNormAttr.getX(i);
      normArr[i * 3 + 1] = srcNormAttr.getY(i);
      normArr[i * 3 + 2] = srcNormAttr.getZ(i);
    }
  }

  const uvAttr = srcGeo.getAttribute(SKINNING_ATTRS.uv) as THREE.BufferAttribute | undefined;
  const uvArr = new Float32Array(vertCount * 2);
  if (uvAttr) {
    for (let i = 0; i < vertCount; i++) {
      uvArr[i * 2 + 0] = uvAttr.getX(i);
      uvArr[i * 2 + 1] = uvAttr.getY(i);
    }
  }
  const srcIndex = srcGeo.getAttribute(SKINNING_ATTRS.skinIndex) as
    | THREE.BufferAttribute
    | undefined;
  const srcWeight = srcGeo.getAttribute(SKINNING_ATTRS.skinWeight) as
    | THREE.BufferAttribute
    | undefined;
  if (!srcIndex || !srcWeight) {
    throw new Error(
      `[SkeletonAnimationBaker] Mesh "${sourceMesh.name || "(unnamed)"}" is missing skinIndex or skinWeight attributes.`,
    );
  }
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
    const weightEps = ANIMATION_CONFIG.skinWeightSumEpsilon;
    const invSum = sum > weightEps ? 1 / sum : 0;

    const base = v * 4;
    for (let k = 0; k < maxBonesPerVertex; k++) {
      outIndex[base + k] = _sortIndices[k];
      outWeight[base + k] =
        sum > weightEps ? _sortWeights[k] * invSum : (k === 0 ? 1 : 0);
    }
    for (let k = maxBonesPerVertex; k < 4; k++) {
      outIndex[base + k] = 0;
      outWeight[base + k] = 0;
    }
  }

  // Ensure every geometry is indexed for BatchedMesh compatibility
  const srcIndexAttr = srcGeo.getIndex();
  let indexAttr: THREE.BufferAttribute;
  if (srcIndexAttr) {
    indexAttr = srcIndexAttr.clone();
  } else {
    const seq =
      vertCount <= 65535
        ? new Uint16Array(vertCount)
        : new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) seq[i] = i;
    indexAttr = new THREE.BufferAttribute(seq, 1);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute(SKINNING_ATTRS.position, new THREE.BufferAttribute(posArr, 3, false));
  if (normArr) {
    geo.setAttribute(SKINNING_ATTRS.normal, new THREE.BufferAttribute(normArr, 3, false));
  }
  geo.setAttribute(SKINNING_ATTRS.uv, new THREE.BufferAttribute(uvArr, 2, false));
  geo.setAttribute(SKINNING_ATTRS.skinIndex, new THREE.BufferAttribute(outIndex, 4, false));
  geo.setAttribute(SKINNING_ATTRS.skinWeight, new THREE.BufferAttribute(outWeight, 4, false));
  geo.setIndex(indexAttr);
  if (!normArr) {
    geo.computeVertexNormals();
  }

  geo.computeBoundingBox();
  if (geo.boundingBox) {
    // Expand bounds generously to cover animated poses without frustum flicker
    const size = geo.boundingBox.getSize(_tempPos);
    const pad = Math.max(size.x, size.y, size.z) * ANIMATION_CONFIG.boundsPaddingFactor;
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
  dynamicRowCount = 0,
): CombinedBakedAnimations {
  interface TempClipEntry {
    state: EnemyAnimState;
    data: Float32Array;
    localData: Float32Array;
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
    lodGeometries: THREE.BufferGeometry[];
    lodDistances: number[];
    clips: TempClipEntry[];
    parentBoneIndices: Int16Array;
    boneOrder: Uint16Array;
    boneInverseMatrices: Float32Array;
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

    // Sort descending by vertex count: LOD0 = highest detail.
    skinnedMeshes.sort(
      (a, b) =>
        (b.geometry.getAttribute(SKINNING_ATTRS.position)?.count ?? 0) -
        (a.geometry.getAttribute(SKINNING_ATTRS.position)?.count ?? 0),
    );

    // Each skinned mesh in the GLB is a separate LOD. Drop empty meshes and
    // meshes with a duplicated vertex count so the LOD count is derived from
    // the actual asset instead of being hard-coded to 3.
    const lodSources: THREE.SkinnedMesh[] = [];
    const usedVertexCounts = new Set<number>();
    for (let m = 0; m < skinnedMeshes.length; m++) {
      const vertexCount =
        skinnedMeshes[m].geometry.getAttribute(SKINNING_ATTRS.position)?.count ?? 0;
      if (vertexCount <= 0 || usedVertexCounts.has(vertexCount)) continue;
      usedVertexCounts.add(vertexCount);
      lodSources.push(skinnedMeshes[m]);
    }
    if (lodSources.length === 0) {
      throw new Error(
        `[SkeletonAnimationBaker] No non-empty SkinnedMesh found in "${def.glbPath}"`,
      );
    }

    const primaryMesh = lodSources[0];
    const skeleton = primaryMesh.skeleton;
    // Validate LOD skeletons before baking
    validateLodSkeletons(primaryMesh, lodSources, def.glbPath);
    // Capture the authored node-local rest transforms before any clip is
    // applied. skeleton.pose() must not be used here: for glTF rigs whose
    // inverse bind matrices contain scale (e.g. a 0.01 armature compensated
    // by a 100x IBM), pose() writes that scale into the bones, and clips
    // without scale tracks then bake at the wrong scale.
    const hierarchyRestPose = captureHierarchyRestPose(root);
    restoreHierarchyRestPose(hierarchyRestPose);
    root.updateWorldMatrix(true, true);
    primaryMesh.updateMatrixWorld(true);
    skeleton.update();

    const bonesAmount = skeleton.bones.length;
    if (bonesAmount > maxBones) maxBones = bonesAmount;

    const hierarchy = buildBoneHierarchy(skeleton);
    const boneInverseMatrices = new Float32Array(
      bonesAmount * INVERSE_BIND_MATRIX_STRIDE,
    );
    for (let b = 0; b < bonesAmount; b++) {
      const inverse = skeleton.boneInverses[b];
      if (inverse) {
        _invMat.multiplyMatrices(inverse, primaryMesh.bindMatrix);
      } else {
        _invMat.copy(primaryMesh.bindMatrix);
      }
      _invMat.toArray(boneInverseMatrices, b * INVERSE_BIND_MATRIX_STRIDE);
    }

    const lodGeometries: THREE.BufferGeometry[] = [];
    for (let l = 0; l < lodSources.length; l++) {
      lodGeometries.push(
        prepareLodGeometry(lodSources[l], getLodInfluenceCount(l)),
      );
    }
    const lodDistances = resolveLodDistances(
      def.lodDistances,
      lodGeometries.length,
    );

    // Measure rest-pose height of LOD0 in baked skinning space for uniform scaling
    const { minY, maxY } = measureSkinnedRestVerticalBounds(
      primaryMesh,
      lodGeometries[0],
    );
    const sourceHeight = maxY - minY;
    const worldScale =
      sourceHeight > ANIMATION_CONFIG.minSourceHeightEpsilon
        ? def.targetHeight / sourceHeight
        : 1;
    const footOffset = -minY * worldScale;

    // Keep every authored track. Filtering out a property (for example
    // scale) is only safe if the baking path explicitly reproduces it.
    const glbClips = gltf.animations ?? [];

    const rigClips: TempClipEntry[] = [];
    for (let s = 0; s < ENEMY_ANIM_STATES.length; s++) {
      const state = ENEMY_ANIM_STATES[s];
      const clip = findMatchingClip(
        glbClips,
        def.clipAliases[state],
        state,
        def.glbPath,
      );
      if (!clip) {
        throw new Error(
          `[SkeletonAnimationBaker] No animation clip matched "${state}" in "${def.glbPath}"`,
        );
      }

      const baked = bakeSingleClipData(
        root,
        primaryMesh,
        hierarchyRestPose,
        hierarchy.parentBoneIndices,
        clip,
        fps,
        def.clipSpeeds[state],
      );

      rigClips.push({
        state,
        data: baked.data,
        localData: baked.localData,
        frameCount: baked.frameCount,
        duration: baked.duration,
        loop: ANIM_STATE_LOOP[state],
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
      lodGeometries,
      lodDistances,
      clips: rigClips,
      parentBoneIndices: hierarchy.parentBoneIndices,
      boneOrder: hierarchy.boneOrder,
      boneInverseMatrices,
    });
  }
  // Pack all baked clip rows into one combined RGBA32F boneTexture
  const boneTexWidth = maxBones * BONE_TEXELS_PER_BONE;
  const boneTexRows = totalFrames + Math.max(0, dynamicRowCount);
  const combinedBoneData = new Float32Array(boneTexWidth * boneTexRows * 4);
  const combinedLocalData = new Float32Array(
    maxBones * LOCAL_BONE_STRIDE * totalFrames,
  );
  const rigs: BakedEnemyRig[] = [];
  const rigsById = new Map<EnemyId, BakedEnemyRig>();

  let rowOffset = 0;
  for (let r = 0; r < tempRigs.length; r++) {
    const tr = tempRigs[r];
    const srcWidth = tr.bonesAmount * BONE_TEXELS_PER_BONE;
    const localSrcStride = tr.bonesAmount * LOCAL_BONE_STRIDE;
    const localDstStride = maxBones * LOCAL_BONE_STRIDE;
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
        const localSrcStart = f * localSrcStride;
        const localDstStart = (clipOffset + f) * localDstStride;
        combinedLocalData.set(
          clip.localData.subarray(
            localSrcStart,
            localSrcStart + localSrcStride,
          ),
          localDstStart,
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
      lodDistances: tr.lodDistances,
      clips: clipRecord,
      parentBoneIndices: tr.parentBoneIndices,
      boneOrder: tr.boneOrder,
      boneInverseMatrices: tr.boneInverseMatrices,
    };
    rigs.push(bakedRig);
    rigsById.set(tr.def.id, bakedRig);
  }

  const boneTexture = new THREE.DataTexture(
    combinedBoneData,
    boneTexWidth,
    Math.max(1, boneTexRows),
    DATA_TEXTURE_CONFIG.format,
    DATA_TEXTURE_CONFIG.type,
  );
  boneTexture.name = ANIMATION_CONFIG.boneTextureName;
  boneTexture.minFilter = DATA_TEXTURE_CONFIG.minFilter;
  boneTexture.magFilter = DATA_TEXTURE_CONFIG.magFilter;
  boneTexture.generateMipmaps = DATA_TEXTURE_CONFIG.generateMipmaps;
  boneTexture.flipY = DATA_TEXTURE_CONFIG.flipY;
  boneTexture.needsUpdate = true;

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    boneTexture.dispose();
    for (let r = 0; r < rigs.length; r++) {
      const geos = rigs[r].lodGeometries;
      for (let g = 0; g < geos.length; g++) {
        geos[g].dispose();
      }
    }
  };

  return {
    boneTexture,
    boneData: combinedBoneData,
    dynamicRowCount: Math.max(0, dynamicRowCount),
    localBoneData: combinedLocalData,
    boneTexWidth,
    rigs,
    rigsById,
    maxBones,
    totalFrames,
    dispose,
  };
}