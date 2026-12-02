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
  /** LOD0 = highest vertex count. Count is derived from the GLB meshes. */
  lodGeometries: THREE.BufferGeometry[];
  /** Squared-distance thresholds, length = lodGeometries.length - 1 */
  lodDistances: number[];
  clips: Record<EnemyAnimState, BakedClipInfo>;
}

export interface CombinedBakedAnimations {
  /** Shared RGBA32F texture: width = maxBones * 2, height = totalFramesAllTypes */
  boneTexture: THREE.DataTexture;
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

interface BoneRestPose {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  scale: THREE.Vector3;
}

function captureBoneRestPose(skeleton: THREE.Skeleton): BoneRestPose[] {
  return skeleton.bones.map((bone) => ({
    position: bone.position.clone(),
    quaternion: bone.quaternion.clone(),
    scale: bone.scale.clone(),
  }));
}

function restoreBoneRestPose(
  skeleton: THREE.Skeleton,
  restPose: readonly BoneRestPose[],
): void {
  for (let i = 0; i < skeleton.bones.length; i++) {
    const bone = skeleton.bones[i];
    const rest = restPose[i];
    bone.position.copy(rest.position);
    bone.quaternion.copy(rest.quaternion);
    bone.scale.copy(rest.scale);
  }
}

type BoneInfluenceCount = 1 | 2 | 4;

/**
 * Keeps the first LODs fully smooth and progressively reduces the number of
 * bone influences for more distant ones. Works for any LOD count.
 */
function getLodInfluenceCount(lodIndex: number): BoneInfluenceCount {
  if (lodIndex === 0) return 4;
  if (lodIndex === 1) return 2;
  return 1;
}

/**
 * Produces exactly `lodCount - 1` strictly increasing distance thresholds.
 * Configured values are used first; missing ones are extrapolated.
 */
function resolveLodDistances(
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

    const prev = distances[i - 1] ?? configured[configured.length - 1] ?? 16;
    const prevPrev = distances[i - 2] ?? prev * 0.5;
    const step = Math.max(prev - prevPrev, prev * 0.5, 1);
    distances.push(prev + step);
  }

  for (let i = 1; i < distances.length; i++) {
    if (distances[i] <= distances[i - 1]) {
      distances[i] = distances[i - 1] + 1;
    }
  }

  return distances;
}

const JOINT_SCALE_EPSILON = 1e-3;

function assertUnitJointScale(
  scale: THREE.Vector3,
  clipName: string,
  frame: number,
  boneName: string,
): void {
  const finite =
    Number.isFinite(scale.x) &&
    Number.isFinite(scale.y) &&
    Number.isFinite(scale.z);
  const nearUnit =
    Math.abs(scale.x - 1) <= JOINT_SCALE_EPSILON &&
    Math.abs(scale.y - 1) <= JOINT_SCALE_EPSILON &&
    Math.abs(scale.z - 1) <= JOINT_SCALE_EPSILON;

  if (finite && nearUnit) return;

  throw new Error(
    `[SkeletonAnimationBaker] Joint "${boneName}" in clip "${clipName}" ` +
      `at frame ${frame} has scale [${scale.x}, ${scale.y}, ${scale.z}]. ` +
      `Quaternion skinning supports only uniform unit scale.`,
  );
}

function bakeSingleClipData(
  root: THREE.Object3D,
  skinnedMesh: THREE.SkinnedMesh,
  boneRestPose: readonly BoneRestPose[],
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
  restoreBoneRestPose(skeleton, boneRestPose);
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
      assertUnitJointScale(_tempScale, clip.name, f, skeleton.bones[b].name);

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

  restoreBoneRestPose(skeleton, boneRestPose);
  root.updateWorldMatrix(true, true);
  skeleton.update();

  return { data, frameCount, duration, bonesAmount };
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

  // Copy original position and normal directly — the shader applies LBS
  // using bone.matrixWorld * boneInverse (baked as quat + translation).
  const posAttr = geo.getAttribute("position") as THREE.BufferAttribute;
  const vertCount = posAttr.count;

  const posArr = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    posArr[i * 3 + 0] = posAttr.getX(i);
    posArr[i * 3 + 1] = posAttr.getY(i);
    posArr[i * 3 + 2] = posAttr.getZ(i);
  }

  let normAttr = geo.getAttribute("normal") as THREE.BufferAttribute | undefined;
  if (!normAttr) {
    geo.computeVertexNormals();
    normAttr = geo.getAttribute("normal") as THREE.BufferAttribute;
  }
  const normArr = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    normArr[i * 3 + 0] = normAttr.getX(i);
    normArr[i * 3 + 1] = normAttr.getY(i);
    normArr[i * 3 + 2] = normAttr.getZ(i);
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
    lodGeometries: THREE.BufferGeometry[];
    lodDistances: number[];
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

    // Sort descending by vertex count: LOD0 = highest detail.
    skinnedMeshes.sort(
      (a, b) =>
        (b.geometry.getAttribute("position")?.count ?? 0) -
        (a.geometry.getAttribute("position")?.count ?? 0),
    );

    // Each skinned mesh in the GLB is a separate LOD. Drop empty meshes and
    // meshes with a duplicated vertex count so the LOD count is derived from
    // the actual asset instead of being hard-coded to 3.
    const lodSources: THREE.SkinnedMesh[] = [];
    const usedVertexCounts = new Set<number>();
    for (let m = 0; m < skinnedMeshes.length; m++) {
      const vertexCount =
        skinnedMeshes[m].geometry.getAttribute("position")?.count ?? 0;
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
    // Capture the authored node-local rest transforms before any clip is
    // applied. skeleton.pose() must not be used here: for glTF rigs whose
    // inverse bind matrices contain scale (e.g. a 0.01 armature compensated
    // by a 100x IBM), pose() writes that scale into the bones, and clips
    // without scale tracks then bake at the wrong scale.
    const boneRestPose = captureBoneRestPose(skeleton);
    restoreBoneRestPose(skeleton, boneRestPose);
    root.updateWorldMatrix(true, true);
    skeleton.update();

    const bonesAmount = skeleton.bones.length;
    if (bonesAmount > maxBones) maxBones = bonesAmount;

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

    // Measure the raw height of the highest-detail LOD for uniform scaling
    const pos0 = lodGeometries[0].getAttribute(
      "position",
    ) as THREE.BufferAttribute;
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

    // Keep every authored track. Filtering out a property (for example
    // scale) is only safe if the baking path explicitly reproduces it.
    const glbClips = gltf.animations ?? [];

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
        boneRestPose,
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
      lodGeometries,
      lodDistances,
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
      lodDistances: tr.lodDistances,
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
    rigs,
    rigsById,
    maxBones,
    totalFrames,
    dispose,
  };
}