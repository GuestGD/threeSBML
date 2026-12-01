import * as THREE from "three";

/**
 * SkeletonAnimationBaker
 * ----------------------
 * Universal baker for skinned animation clips.
 *
 * Storage contract (must stay in sync with the SkinnedBatchMaterial shader):
 * each bone, per frame, occupies exactly 2 RGBA texels (8 floats):
 *   texel 0: unit quaternion (qx, qy, qz, qw)
 *   texel 1: translation     (tx, ty, tz, 1.0)
 *
 * The baked transform is the full SKINNING transform
 *     M_skin = bone.matrixWorld * boneInverse
 * decomposed into (quaternion, translation). The vertex shader skins in bind
 * space:
 *     skinned = sum_i w_i * ( rotateByQuat(q_i, (bindMatrix * v).xyz) + t_i )
 * and the batched per-instance transform is applied afterwards by the
 * BatchedMesh pipeline (project_vertex).
 *
 * IMPORTANT: never "simplify" this to decomposing bone.matrixWorld alone.
 * Dropping boneInverse removes the inverse bind pose and every bone then
 * treats bind-space vertices as bone-local ones, which tears the mesh apart.
 */
export class SkeletonAnimationBaker {
  private constructor() {}

  // Reusable scratch objects keep the sampling loop allocation free.
  private static readonly _tempMat = new THREE.Matrix4();
  private static readonly _tempPos = new THREE.Vector3();
  private static readonly _tempQuat = new THREE.Quaternion();
  private static readonly _tempScale = new THREE.Vector3();

  /**
   * Bake one clip into (quat, translation) rows.
   *
   * The clip is sampled through a temporary AnimationMixer (LoopOnce +
   * clampWhenFinished, so the last row keeps the true end pose). World
   * matrices are refreshed AFTER every mixer step; skeleton.boneMatrices
   * (= bone.matrixWorld * boneInverse) are the bake source.
   *
   * frameCount uses round(duration * fps), NOT floor(duration * fps) + 1:
   * clips exported at whole frame counts (duration = frames / fps) must
   * produce exactly `frames` rows, otherwise the hand-authored frame ranges
   * in setAnimations.ts drift by one row per clip.
   */
  static bakeClip(
    skinnedMesh: THREE.SkinnedMesh,
    clip: THREE.AnimationClip,
    fps: number = 30,
    speed = 1
  ): { data: Float32Array; frameCount: number } {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const _speed = speed;

    const skeleton = skinnedMesh.skeleton;
    if (!skeleton || !skeleton.bones || skeleton.bones.length === 0) {
      throw new Error(
        "[SkeletonAnimationBaker] SkinnedMesh does not contain a valid skeleton."
      );
    }

    const bonesAmount = skeleton.bones.length;
    const floatsPerBone = 8; // quat(4) + translation(4)

    const duration = clip.duration;
    const frameCount = Math.max(1, Math.round(duration * fps));
    const sourceStep =
      duration > 0 && frameCount > 1 ? duration / (frameCount - 1) : 0;

    const data = new Float32Array(frameCount * bonesAmount * floatsPerBone);

    // Resolve the hierarchy root (Armature / Object3D) so the world matrices
    // of all bones are refreshed from a single entry point. Creating the
    // mixer on the root also binds tracks that animate the armature itself.
    let root: THREE.Object3D = skinnedMesh;
    while (root.parent && !(root.parent instanceof THREE.Scene)) {
      root = root.parent;
    }

    const mixer = new THREE.AnimationMixer(root);
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();

    for (let f = 0; f < frameCount; f++) {
      mixer.setTime(f * sourceStep);

      // Refresh world matrices AFTER the mixer has written the new bone
      // local transforms. Without this line bone.matrixWorld (and therefore
      // skeleton.boneMatrices) stays stale for every frame.
      root.updateWorldMatrix(true, true);

      // Recomputes skeleton.boneMatrices as bone.matrixWorld * boneInverse.
      skeleton.update();

      const boneMatrices = skeleton.boneMatrices;
      const rowBase = f * bonesAmount * floatsPerBone;

      for (let b = 0; b < bonesAmount; b++) {
        SkeletonAnimationBaker._tempMat.fromArray(boneMatrices, b * 16);
        SkeletonAnimationBaker._tempMat.decompose(
          SkeletonAnimationBaker._tempPos,
          SkeletonAnimationBaker._tempQuat,
          SkeletonAnimationBaker._tempScale
        );
        SkeletonAnimationBaker._tempQuat.normalize();

        const base = rowBase + b * floatsPerBone;
        data[base + 0] = SkeletonAnimationBaker._tempQuat.x;
        data[base + 1] = SkeletonAnimationBaker._tempQuat.y;
        data[base + 2] = SkeletonAnimationBaker._tempQuat.z;
        data[base + 3] = SkeletonAnimationBaker._tempQuat.w;
        data[base + 4] = SkeletonAnimationBaker._tempPos.x;
        data[base + 5] = SkeletonAnimationBaker._tempPos.y;
        data[base + 6] = SkeletonAnimationBaker._tempPos.z;
        data[base + 7] = 1.0;
      }
    }

    action.stop();
    mixer.stopAllAction();
    mixer.uncacheClip(clip);
    mixer.uncacheRoot(root);

    // Restore the default skeleton pose so the source mesh is left untouched.
    skeleton.pose();
    root.updateWorldMatrix(true, true);
    skeleton.update();

    return { data, frameCount };
  }

  /**
   * Bake multiple clips into one concatenated frame atlas.
   *
   * The armature transform is neutralised for the duration of the bake and
   * restored afterwards, so baked transforms live in the mesh bind space and
   * are shared by every instance through its instanceMatrix.
   */
  static bakeAtlas(
    skinnedMesh: THREE.SkinnedMesh,
    bakeInputs: {
      clip: THREE.AnimationClip;
      index: number;
      speed: number;
      loop: boolean;
    }[],
    fps: number = 30
  ): {
    data: Float32Array;
    totalFrames: number;
    clips: {
      index: number;
      name: string;
      frameOffset: number;
      frameCount: number;
    }[];
  } {
    const skeleton = skinnedMesh.skeleton;
    if (!skeleton || !skeleton.bones || skeleton.bones.length === 0) {
      throw new Error(
        "[SkeletonAnimationBaker] SkinnedMesh does not contain a valid skeleton."
      );
    }

    let root: THREE.Object3D = skinnedMesh;
    while (root.parent && !(root.parent instanceof THREE.Scene)) {
      root = root.parent;
    }

    // Save and neutralise the armature transform so the bake is isolated
    // from the source mesh's world placement.
    const originalPosition = root.position.clone();
    const originalQuaternion = root.quaternion.clone();
    const originalScale = root.scale.clone();
    root.position.set(0, 0, 0);
    root.quaternion.identity();
    root.scale.set(1, 1, 1);
    root.updateMatrixWorld(true);

    const baked: { data: Float32Array; frameCount: number }[] = [];
    const clips: {
      index: number;
      name: string;
      frameOffset: number;
      frameCount: number;
    }[] = [];
    let totalFrames = 0;

    for (let i = 0; i < bakeInputs.length; i++) {
      const input = bakeInputs[i];
      const result = SkeletonAnimationBaker.bakeClip(
        skinnedMesh,
        input.clip,
        fps,
        input.speed
      );
      baked.push(result);
      clips.push({
        index: input.index,
        name: input.clip.name,
        frameOffset: totalFrames,
        frameCount: result.frameCount,
      });
      totalFrames += result.frameCount;
    }

    const bonesAmount = skeleton.bones.length;
    const floatsPerBone = 8;
    const data = new Float32Array(totalFrames * bonesAmount * floatsPerBone);
    let dst = 0;
    for (let i = 0; i < baked.length; i++) {
      data.set(baked[i].data, dst);
      dst += baked[i].data.length;
    }

    // Restore the saved armature transform.
    root.position.copy(originalPosition);
    root.quaternion.copy(originalQuaternion);
    root.scale.copy(originalScale);
    root.updateMatrixWorld(true);

    // Report the real frame layout: setAnimationFrames ranges in
    // setAnimations.ts must match these offsets exactly
    // (start = frameOffset, end = frameOffset + frameCount - 1).
    for (let i = 0; i < clips.length; i++) {
      console.log(
        `[SkeletonAnimationBaker] clip "${clips[i].name}"` +
          ` offset=${clips[i].frameOffset}` +
          ` frames=${clips[i].frameCount}`
      );
    }

    return { data, totalFrames, clips };
  }

  /**
   * Compute bind-pose world positions (pivots) of every bone by inverting
   * skeleton.boneInverses. Length: bonesAmount * 3.
   */
  static computeBindWorldPositions(skeleton: THREE.Skeleton): Float32Array {
    const bonesAmount = skeleton.bones.length;
    const out = new Float32Array(bonesAmount * 3);
    const tmp = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    for (let b = 0; b < bonesAmount; b++) {
      tmp.copy(skeleton.boneInverses[b]).invert();
      tmp.decompose(p, q, s);
      out[b * 3 + 0] = p.x;
      out[b * 3 + 1] = p.y;
      out[b * 3 + 2] = p.z;
    }
    return out;
  }

  /**
   * Bridge converter for legacy .bin matrices (mat4, 16 floats per bone per
   * frame). Computes M_skin = M_raw * boneInverse and decomposes it into
   * (unit quaternion, RAW translation) — the bind-space format consumed by
   * SkinnedBatchMaterial's shader: skinned = sum_i w_i * (rotate(q_i, v) + t_i).
   * Do NOT apply any pivot/bindPos adjustment here.
   */
  static decomposeMatrixFrames(
    rawMatrices: Float32Array,
    boneInverses: THREE.Matrix4[],
    bonesAmount: number
  ): { data: Float32Array; frameCount: number } {
    const floatsPerBone = 8; // quat(4) + translation(4)
    const frameCount = Math.floor(rawMatrices.length / (bonesAmount * 16));
    const data = new Float32Array(frameCount * bonesAmount * floatsPerBone);
    const m = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    for (let f = 0; f < frameCount; f++) {
      for (let b = 0; b < bonesAmount; b++) {
        m.fromArray(rawMatrices, (f * bonesAmount + b) * 16);
        m.multiply(boneInverses[b]); // M_skin = M_raw * boneInverse
        m.decompose(p, q, s);
        q.normalize();
        const base = (f * bonesAmount + b) * floatsPerBone;
        data[base + 0] = q.x;
        data[base + 1] = q.y;
        data[base + 2] = q.z;
        data[base + 3] = q.w;
        data[base + 4] = p.x;
        data[base + 5] = p.y;
        data[base + 6] = p.z;
        data[base + 7] = 1.0;
      }
    }
    return { data, frameCount };
  }
}
