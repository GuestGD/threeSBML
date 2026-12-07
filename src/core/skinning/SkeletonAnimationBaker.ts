import * as THREE from "three";
import {
  BONE_TEXELS_PER_BONE,
  BONE_TEX_FLOATS_PER_BONE,
  DEFAULT_BAKE_CONFIG,
  DEFAULT_SKINNING_ATTRS,
  INVERSE_BIND_MATRIX_STRIDE,
  LOCAL_BONE_STRIDE,
  MATRIX4_STRIDE,
} from "./constants";

export type BoneInfluenceCount = 1 | 2 | 4;

export interface BakedClipSpec {
  readonly name: string;
  /** Case-insensitive aliases matched against `animations` when `clip` is omitted. */
  readonly aliases?: readonly string[];
  /** Explicit AnimationClip reference (bypasses alias matching). */
  readonly clip?: THREE.AnimationClip;
  readonly loop?: boolean;
  readonly speed?: number;
}

export interface RigBakeInput {
  readonly id?: string;
  readonly root: THREE.Object3D;
  readonly animations?: readonly THREE.AnimationClip[];
  readonly clips: readonly BakedClipSpec[];
  readonly texLayer?: number;
  /** If > 0, computes `worldScale = targetHeight / restHeight`. */
  readonly targetHeight?: number;
  /** Used when `targetHeight` is omitted (default 1). */
  readonly scale?: number;
  /** Shifts `footOffset` so rest-pose minY sits at Y=0 (default true). */
  readonly alignFeetToZero?: boolean;
  /** Optional explicit LOD meshes (highest detail first). */
  readonly lodMeshes?: readonly THREE.SkinnedMesh[];
}

export interface BakeAnimationsOptions {
  readonly fps?: number;
  readonly dynamicRowCount?: number;
  readonly lodInfluences?: readonly BoneInfluenceCount[];
  readonly jointScaleEpsilon?: number;
  readonly lodMatrixCompareEpsilon?: number;
  readonly minClipDurationSec?: number;
  readonly minSourceHeightEpsilon?: number;
  readonly skinWeightSumEpsilon?: number;
  readonly boundsPaddingFactor?: number;
  readonly translationTexelW?: number;
  readonly boneTextureName?: string;
}

export interface BakedClipInfo {
  index: number;
  name: string;
  frameOffset: number;
  frameCount: number;
  duration: number;
  loop: boolean;
}

export interface BakedRig {
  rigIndex: number;
  id: string;
  texLayer: number;
  worldScale: number;
  footOffset: number;
  restBounds: { minY: number; maxY: number };
  /** LOD0 = highest vertex count. */
  lodGeometries: THREE.BufferGeometry[];
  clips: BakedClipInfo[];
  clipsByName: Map<string, BakedClipInfo>;
  /** Parent bone index per bone; -1 when the bone has no parent bone. */
  parentBoneIndices: Int16Array;
  /** Bone indices ordered so every parent comes before its children. */
  boneOrder: Uint16Array;
  /** Effective bind-space inverse matrix per bone (boneInverses[b] * bindMatrix), 16 floats per bone. */
  boneInverseMatrices: Float32Array;
}

export interface CombinedBakedAnimations {
  /** Shared RGBA32F texture: width = maxBones * 2, height = totalFrames + dynamicRowCount */
  boneTexture: THREE.DataTexture;
  boneData: Float32Array;
  dynamicRowCount: number;
  localBoneData: Float32Array;
  boneTexWidth: number;
  rigs: BakedRig[];
  rigsById: Map<string, BakedRig>;
  maxBones: number;
  totalFrames: number;
  dispose: () => void;
}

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
  clips: readonly THREE.AnimationClip[],
  aliases: readonly string[],
  clipLabel: string,
  rigLabel: string,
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
        `for "${clipLabel}" in "${rigLabel}"; falling back to "${fallback.name}".`,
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
  const posAttr = geometry.getAttribute(
    DEFAULT_SKINNING_ATTRS.position,
  ) as THREE.BufferAttribute;
  const skinIdxAttr = geometry.getAttribute(
    DEFAULT_SKINNING_ATTRS.skinIndex,
  ) as THREE.BufferAttribute;
  const skinWeightAttr = geometry.getAttribute(
    DEFAULT_SKINNING_ATTRS.skinWeight,
  ) as THREE.BufferAttribute;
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

function getInfluenceCountForLod(
  lodIndex: number,
  lodInfluences: readonly BoneInfluenceCount[],
): BoneInfluenceCount {
  const tier = lodInfluences[Math.min(lodIndex, lodInfluences.length - 1)];
  return tier ?? 1;
}

function assertUnitJointScale(
  scale: THREE.Vector3,
  clipName: string,
  frame: number,
  boneName: string,
  eps: number,
): void {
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

function validateLodSkeletons(
  primaryMesh: THREE.SkinnedMesh,
  lodSources: readonly THREE.SkinnedMesh[],
  rigLabel: string,
  matEps: number,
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
        `[SkeletonAnimationBaker] LOD ${l} in "${rigLabel}" has ${lodBones.length} bones, ` +
          `primary has ${primaryBones.length}. Skeletons must match.`,
      );
    }

    for (let b = 0; b < primaryBones.length; b++) {
      const a = primaryBones[b];
      const c = lodBones[b];
      if (c !== a && c.name !== a.name) {
        throw new Error(
          `[SkeletonAnimationBaker] LOD ${l} in "${rigLabel}" bone[${b}] is "${c.name}", ` +
            `primary bone[${b}] is "${a.name}". Bone order/name mismatch.`,
        );
      }
    }

    for (let e = 0; e < INVERSE_BIND_MATRIX_STRIDE; e++) {
      if (Math.abs(lodBind[e] - primaryBind[e]) > matEps) {
        throw new Error(
          `[SkeletonAnimationBaker] LOD ${l} in "${rigLabel}" bindMatrix differs from primary.`,
        );
      }
    }

    if (lodMesh.bindMode !== primaryMesh.bindMode) {
      throw new Error(
        `[SkeletonAnimationBaker] LOD ${l} in "${rigLabel}" bindMode differs from primary.`,
      );
    }

    for (let b = 0; b < primaryBones.length; b++) {
      const aInv = primaryInverses[b];
      const cInv = lodInverses[b];
      if (!aInv || !cInv) {
        throw new Error(
          `[SkeletonAnimationBaker] LOD ${l} in "${rigLabel}" boneInverses[${b}] is missing.`,
        );
      }
      for (let e = 0; e < INVERSE_BIND_MATRIX_STRIDE; e++) {
        if (Math.abs(cInv.elements[e] - aInv.elements[e]) > matEps) {
          throw new Error(
            `[SkeletonAnimationBaker] LOD ${l} in "${rigLabel}" boneInverses[${b}] differs from primary.`,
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
  cfg: {
    minClipDurationSec: number;
    jointScaleEpsilon: number;
    translationTexelW: number;
  },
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
  const sourceDuration = Math.max(clip.duration, cfg.minClipDurationSec);
  const safeSpeed = speed > 0 ? speed : 1;
  const duration = sourceDuration / safeSpeed;
  const frameCount = Math.max(1, Math.floor(sourceDuration * fps) + 1);
  const sourceStep = frameCount > 1 ? sourceDuration / (frameCount - 1) : 0;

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

      _tempMat.fromArray(boneMatrices, b * MATRIX4_STRIDE);
      if (useBindInverse) {
        _skinMat.multiplyMatrices(skinnedMesh.bindMatrixInverse, _tempMat);
        _skinMat.multiply(skinnedMesh.bindMatrix);
      } else {
        _skinMat.multiplyMatrices(_tempMat, skinnedMesh.bindMatrix);
      }
      _skinMat.decompose(_tempPos, _tempQuat, _tempScale);
      _tempQuat.normalize();
      assertUnitJointScale(
        _tempScale,
        clip.name,
        f,
        bone.name,
        cfg.jointScaleEpsilon,
      );

      data[base + 0] = _tempQuat.x;
      data[base + 1] = _tempQuat.y;
      data[base + 2] = _tempQuat.z;
      data[base + 3] = _tempQuat.w;
      data[base + 4] = _tempPos.x;
      data[base + 5] = _tempPos.y;
      data[base + 6] = _tempPos.z;
      data[base + 7] = cfg.translationTexelW;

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
          _localMat.multiplyMatrices(
            skinnedMesh.bindMatrixInverse,
            bone.matrixWorld,
          );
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

function prepareLodGeometry(
  sourceMesh: THREE.SkinnedMesh,
  maxBonesPerVertex: BoneInfluenceCount,
  skinWeightSumEpsilon: number,
  boundsPaddingFactor: number,
): THREE.BufferGeometry {
  const srcGeo = sourceMesh.geometry;
  const attrs = DEFAULT_SKINNING_ATTRS;

  const posAttr = srcGeo.getAttribute(attrs.position) as THREE.BufferAttribute;
  const vertCount = posAttr.count;

  const posArr = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    posArr[i * 3 + 0] = posAttr.getX(i);
    posArr[i * 3 + 1] = posAttr.getY(i);
    posArr[i * 3 + 2] = posAttr.getZ(i);
  }

  const srcNormAttr = srcGeo.getAttribute(attrs.normal) as
    | THREE.BufferAttribute
    | undefined;
  let normArr: Float32Array | null = null;
  if (srcNormAttr) {
    normArr = new Float32Array(vertCount * 3);
    for (let i = 0; i < vertCount; i++) {
      normArr[i * 3 + 0] = srcNormAttr.getX(i);
      normArr[i * 3 + 1] = srcNormAttr.getY(i);
      normArr[i * 3 + 2] = srcNormAttr.getZ(i);
    }
  }

  const uvAttr = srcGeo.getAttribute(attrs.uv) as
    | THREE.BufferAttribute
    | undefined;
  const uvArr = new Float32Array(vertCount * 2);
  if (uvAttr) {
    for (let i = 0; i < vertCount; i++) {
      uvArr[i * 2 + 0] = uvAttr.getX(i);
      uvArr[i * 2 + 1] = uvAttr.getY(i);
    }
  }

  const srcIndex = srcGeo.getAttribute(attrs.skinIndex) as
    | THREE.BufferAttribute
    | undefined;
  const srcWeight = srcGeo.getAttribute(attrs.skinWeight) as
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
    const invSum = sum > skinWeightSumEpsilon ? 1 / sum : 0;

    const base = v * 4;
    for (let k = 0; k < maxBonesPerVertex; k++) {
      outIndex[base + k] = _sortIndices[k];
      outWeight[base + k] =
        sum > skinWeightSumEpsilon ? _sortWeights[k] * invSum : k === 0 ? 1 : 0;
    }
    for (let k = maxBonesPerVertex; k < 4; k++) {
      outIndex[base + k] = 0;
      outWeight[base + k] = 0;
    }
  }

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
  geo.setAttribute(attrs.position, new THREE.BufferAttribute(posArr, 3, false));
  if (normArr) {
    geo.setAttribute(attrs.normal, new THREE.BufferAttribute(normArr, 3, false));
  }
  geo.setAttribute(attrs.uv, new THREE.BufferAttribute(uvArr, 2, false));
  geo.setAttribute(attrs.skinIndex, new THREE.BufferAttribute(outIndex, 4, false));
  geo.setAttribute(
    attrs.skinWeight,
    new THREE.BufferAttribute(outWeight, 4, false),
  );
  geo.setIndex(indexAttr);
  if (!normArr) {
    geo.computeVertexNormals();
  }

  geo.computeBoundingBox();
  if (geo.boundingBox) {
    const size = geo.boundingBox.getSize(_tempPos);
    const pad = Math.max(size.x, size.y, size.z) * boundsPaddingFactor;
    geo.boundingBox.expandByScalar(pad);
    geo.boundingSphere = new THREE.Sphere();
    geo.boundingBox.getBoundingSphere(geo.boundingSphere);
  } else {
    geo.computeBoundingSphere();
  }

  return geo;
}

export function bakeCombinedAnimations(
  inputs: readonly RigBakeInput[],
  options: BakeAnimationsOptions = {},
): CombinedBakedAnimations {
  const fps = options.fps ?? DEFAULT_BAKE_CONFIG.bakeFps;
  const dynamicRowCount = Math.max(0, options.dynamicRowCount ?? 0);
  const lodInfluences = options.lodInfluences ?? DEFAULT_BAKE_CONFIG.lodInfluences;
  const jointScaleEpsilon =
    options.jointScaleEpsilon ?? DEFAULT_BAKE_CONFIG.jointScaleEpsilon;
  const lodMatrixCompareEpsilon =
    options.lodMatrixCompareEpsilon ?? DEFAULT_BAKE_CONFIG.lodMatrixCompareEpsilon;
  const minClipDurationSec =
    options.minClipDurationSec ?? DEFAULT_BAKE_CONFIG.minClipDurationSec;
  const minSourceHeightEpsilon =
    options.minSourceHeightEpsilon ?? DEFAULT_BAKE_CONFIG.minSourceHeightEpsilon;
  const skinWeightSumEpsilon =
    options.skinWeightSumEpsilon ?? DEFAULT_BAKE_CONFIG.skinWeightSumEpsilon;
  const boundsPaddingFactor =
    options.boundsPaddingFactor ?? DEFAULT_BAKE_CONFIG.boundsPaddingFactor;
  const translationTexelW =
    options.translationTexelW ?? DEFAULT_BAKE_CONFIG.translationTexelW;
  const boneTextureName =
    options.boneTextureName ?? DEFAULT_BAKE_CONFIG.boneTextureName;

  interface TempClipEntry {
    index: number;
    name: string;
    data: Float32Array;
    localData: Float32Array;
    frameCount: number;
    duration: number;
    loop: boolean;
  }

  interface TempRigData {
    rigIndex: number;
    id: string;
    texLayer: number;
    worldScale: number;
    footOffset: number;
    restBounds: { minY: number; maxY: number };
    bonesAmount: number;
    lodGeometries: THREE.BufferGeometry[];
    clips: TempClipEntry[];
    parentBoneIndices: Int16Array;
    boneOrder: Uint16Array;
    boneInverseMatrices: Float32Array;
  }

  const tempRigs: TempRigData[] = [];
  let maxBones = 1;
  let totalFrames = 0;

  for (let r = 0; r < inputs.length; r++) {
    const input = inputs[r];
    const rigId = input.id ?? `rig_${r}`;
    const root = input.root;
    const savedPos = root.position.clone();
    const savedQuat = root.quaternion.clone();
    const savedScale = root.scale.clone();

    root.position.set(0, 0, 0);
    root.quaternion.identity();
    root.scale.set(1, 1, 1);
    root.updateMatrixWorld(true);

    let lodSources: THREE.SkinnedMesh[];
    if (input.lodMeshes && input.lodMeshes.length > 0) {
      lodSources = [...input.lodMeshes];
    } else {
      const skinnedMeshes: THREE.SkinnedMesh[] = [];
      root.traverse((child) => {
        if ((child as THREE.SkinnedMesh).isSkinnedMesh) {
          skinnedMeshes.push(child as THREE.SkinnedMesh);
        }
      });
      if (skinnedMeshes.length === 0) {
        throw new Error(
          `[SkeletonAnimationBaker] No SkinnedMesh found in rig "${rigId}"`,
        );
      }
      skinnedMeshes.sort(
        (a, b) =>
          (b.geometry.getAttribute(DEFAULT_SKINNING_ATTRS.position)?.count ?? 0) -
          (a.geometry.getAttribute(DEFAULT_SKINNING_ATTRS.position)?.count ?? 0),
      );
      lodSources = [];
      const usedVertexCounts = new Set<number>();
      for (let m = 0; m < skinnedMeshes.length; m++) {
        const vertexCount =
          skinnedMeshes[m].geometry.getAttribute(DEFAULT_SKINNING_ATTRS.position)
            ?.count ?? 0;
        if (vertexCount <= 0 || usedVertexCounts.has(vertexCount)) continue;
        usedVertexCounts.add(vertexCount);
        lodSources.push(skinnedMeshes[m]);
      }
    }

    if (lodSources.length === 0) {
      throw new Error(
        `[SkeletonAnimationBaker] No non-empty SkinnedMesh found in rig "${rigId}"`,
      );
    }

    const primaryMesh = lodSources[0];
    const skeleton = primaryMesh.skeleton;
    validateLodSkeletons(primaryMesh, lodSources, rigId, lodMatrixCompareEpsilon);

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
        prepareLodGeometry(
          lodSources[l],
          getInfluenceCountForLod(l, lodInfluences),
          skinWeightSumEpsilon,
          boundsPaddingFactor,
        ),
      );
    }

    const restBounds = measureSkinnedRestVerticalBounds(
      primaryMesh,
      lodGeometries[0],
    );
    const sourceHeight = restBounds.maxY - restBounds.minY;
    const worldScale =
      input.targetHeight !== undefined && input.targetHeight > 0
        ? sourceHeight > minSourceHeightEpsilon
          ? input.targetHeight / sourceHeight
          : 1
        : (input.scale ?? 1);
    const footOffset =
      (input.alignFeetToZero ?? true) ? -restBounds.minY * worldScale : 0;

    const availableClips = input.animations ?? [];
    const rigClips: TempClipEntry[] = [];

    for (let c = 0; c < input.clips.length; c++) {
      const spec = input.clips[c];
      const clip =
        spec.clip ??
        findMatchingClip(
          availableClips,
          spec.aliases && spec.aliases.length > 0 ? spec.aliases : [spec.name],
          spec.name,
          rigId,
        );
      if (!clip) {
        throw new Error(
          `[SkeletonAnimationBaker] No animation clip matched "${spec.name}" in rig "${rigId}"`,
        );
      }

      const baked = bakeSingleClipData(
        root,
        primaryMesh,
        hierarchyRestPose,
        hierarchy.parentBoneIndices,
        clip,
        fps,
        spec.speed ?? 1,
        {
          minClipDurationSec,
          jointScaleEpsilon,
          translationTexelW,
        },
      );

      rigClips.push({
        index: c,
        name: spec.name,
        data: baked.data,
        localData: baked.localData,
        frameCount: baked.frameCount,
        duration: baked.duration,
        loop: spec.loop ?? true,
      });
      totalFrames += baked.frameCount;
    }

    root.position.copy(savedPos);
    root.quaternion.copy(savedQuat);
    root.scale.copy(savedScale);
    root.updateMatrixWorld(true);

    tempRigs.push({
      rigIndex: r,
      id: rigId,
      texLayer: input.texLayer ?? 0,
      worldScale,
      footOffset,
      restBounds,
      bonesAmount,
      lodGeometries,
      clips: rigClips,
      parentBoneIndices: hierarchy.parentBoneIndices,
      boneOrder: hierarchy.boneOrder,
      boneInverseMatrices,
    });
  }

  const boneTexWidth = maxBones * BONE_TEXELS_PER_BONE;
  const boneTexRows = totalFrames + dynamicRowCount;
  const combinedBoneData = new Float32Array(boneTexWidth * Math.max(1, boneTexRows) * 4);
  const combinedLocalData = new Float32Array(
    maxBones * LOCAL_BONE_STRIDE * Math.max(1, totalFrames),
  );

  const rigs: BakedRig[] = [];
  const rigsById = new Map<string, BakedRig>();

  let rowOffset = 0;
  for (let r = 0; r < tempRigs.length; r++) {
    const tr = tempRigs[r];
    const srcWidth = tr.bonesAmount * BONE_TEXELS_PER_BONE;
    const localSrcStride = tr.bonesAmount * LOCAL_BONE_STRIDE;
    const localDstStride = maxBones * LOCAL_BONE_STRIDE;
    const clips: BakedClipInfo[] = [];
    const clipsByName = new Map<string, BakedClipInfo>();

    for (let c = 0; c < tr.clips.length; c++) {
      const clip = tr.clips[c];
      const clipOffset = rowOffset;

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
          clip.localData.subarray(localSrcStart, localSrcStart + localSrcStride),
          localDstStart,
        );
      }

      const info: BakedClipInfo = {
        index: clip.index,
        name: clip.name,
        frameOffset: clipOffset,
        frameCount: clip.frameCount,
        duration: clip.duration,
        loop: clip.loop,
      };
      clips.push(info);
      clipsByName.set(clip.name, info);
      rowOffset += clip.frameCount;
    }

    const bakedRig: BakedRig = {
      rigIndex: tr.rigIndex,
      id: tr.id,
      texLayer: tr.texLayer,
      worldScale: tr.worldScale,
      footOffset: tr.footOffset,
      restBounds: tr.restBounds,
      lodGeometries: tr.lodGeometries,
      clips,
      clipsByName,
      parentBoneIndices: tr.parentBoneIndices,
      boneOrder: tr.boneOrder,
      boneInverseMatrices: tr.boneInverseMatrices,
    };
    rigs.push(bakedRig);
    rigsById.set(tr.id, bakedRig);
  }

  const boneTexture = new THREE.DataTexture(
    combinedBoneData,
    boneTexWidth,
    Math.max(1, boneTexRows),
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  boneTexture.name = boneTextureName;
  boneTexture.minFilter = THREE.NearestFilter;
  boneTexture.magFilter = THREE.NearestFilter;
  boneTexture.generateMipmaps = false;
  boneTexture.flipY = false;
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
    dynamicRowCount,
    localBoneData: combinedLocalData,
    boneTexWidth,
    rigs,
    rigsById,
    maxBones,
    totalFrames,
    dispose,
  };
}