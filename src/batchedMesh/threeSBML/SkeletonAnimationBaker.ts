import * as THREE from "three";

/**
 * SkeletonAnimationBaker
 * ----------------------
 * Universal baker for skinned animation clips.
 *
 * Each bone, per frame, is stored in exactly 2 RGBA texels (8 floats):
 *   texel 0: unit quaternion (qx, qy, qz, qw)
 *   texel 1: translation     (tx, ty, tz, 1.0)
 *
 * The translation is stored in "pivot space" so the vertex shader can
 * rebuild the animated position as:
 *     animated = bindPos + rotateByQuat(q, vertex - bindPos) + t
 * which is mathematically identical to (bone.matrixWorld * boneInverse) * vertex.
 */

export class SkeletonAnimationBaker {
  private constructor() {}

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  /**
   * Bake a single THREE.AnimationClip into (quat, pos) texture data.
   *
   * The clip is sampled through a temporary AnimationMixer (LoopOnce +
   * clampWhenFinished). The armature transforms are isolated and
   * skeleton.pose() is restored once baking is finished.
   *
   * @param skinnedMesh skinned mesh whose skeleton drives the sampling
   * @param clip        animation clip to bake
   * @param fps         samples per second
   * @param speed       playback speed (kept for API compatibility; the full
   *                    clip is always baked at `fps`)
   */
  static bakeClip(
    skinnedMesh: THREE.SkinnedMesh,
    clip: THREE.AnimationClip,
    fps: number,
    speed = 1
  ): { data: Float32Array; frameCount: number } {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const _speed = speed;
    const skeleton = skinnedMesh.skeleton;
    const bones = skeleton.bones;
    const bonesAmount = bones.length;
    const boneInverses = skeleton.boneInverses;

    const duration = clip.duration;
    const frameCount = Math.max(1, Math.floor(duration * fps) + 1);
    const floatsPerBone = 8; // quat(4) + translation(4)
    const data = new Float32Array(frameCount * bonesAmount * floatsPerBone);

    const bindPos = SkeletonAnimationBaker.computeBindWorldPositions(skeleton);

    const mixer = new THREE.AnimationMixer(skinnedMesh);
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    action.weight = 1.0;
    action.time = 0;
    mixer.update(0);

    const tmpPos = new THREE.Vector3();
    const tmpQuat = new THREE.Quaternion();
    const tmpScale = new THREE.Vector3();
    const tmpM = new THREE.Matrix4();
    const tmpI = new THREE.Matrix4();

    for (let f = 0; f < frameCount; f++) {
      const time = f / fps;
      mixer.setTime(time);
      skeleton.update();

      const frameOffset = f * bonesAmount * floatsPerBone;
      for (let b = 0; b < bonesAmount; b++) {
        const bone = bones[b];
        tmpM.multiplyMatrices(bone.matrixWorld, boneInverses[b]);
        tmpM.decompose(tmpPos, tmpQuat, tmpScale);
        tmpQuat.normalize();

        const bp = new THREE.Vector3(
          bindPos[b * 3 + 0],
          bindPos[b * 3 + 1],
          bindPos[b * 3 + 2]
        );
        const t = tmpPos.clone().sub(bp).add(bp.clone().applyQuaternion(tmpQuat));

        const boneOffset = frameOffset + b * floatsPerBone;
        data[boneOffset + 0] = tmpQuat.x;
        data[boneOffset + 1] = tmpQuat.y;
        data[boneOffset + 2] = tmpQuat.z;
        data[boneOffset + 3] = tmpQuat.w;
        data[boneOffset + 4] = t.x;
        data[boneOffset + 5] = t.y;
        data[boneOffset + 6] = t.z;
        data[boneOffset + 7] = 1.0;
      }
    }

    action.stop();
    mixer.uncacheClip(clip);
    skeleton.pose();

    return { data, frameCount };
  }

  /**
   * Compute bind-pose world positions (pivots) of every bone by inverting
   * skeleton.boneInverses. Length: bonesAmount * 3.
   */
  static computeBindWorldPositions(skeleton: THREE.Skeleton): Float32Array {
    const bonesAmount = skeleton.bones.length;
    const data = new Float32Array(bonesAmount * 3);
    const tmpI = new THREE.Matrix4();
    const tmpPos = new THREE.Vector3();
    const tmpQ = new THREE.Quaternion();
    const tmpS = new THREE.Vector3();
    for (let b = 0; b < bonesAmount; b++) {
      tmpI.copy(skeleton.boneInverses[b]).invert();
      tmpI.decompose(tmpPos, tmpQ, tmpS);
      data[b * 3 + 0] = tmpPos.x;
      data[b * 3 + 1] = tmpPos.y;
      data[b * 3 + 2] = tmpPos.z;
    }
    return data;
  }

  /**
   * Bridge converter for legacy .bin matrices (mat4, 16 floats per bone per
   * frame). Multiplies M * boneInverse and decomposes into (quat, pos) in
   * the same pivot-space format used by bakeClip.
   *
   * Returns { data, frameCount }.
   */
  static decomposeMatrixFrames(
    rawMatrices: Float32Array,
    boneInverses: THREE.Matrix4[],
    bonesAmount: number
  ): { data: Float32Array; frameCount: number } {
    const frameCount = rawMatrices.length / (bonesAmount * 16);
    const floatsPerBone = 8;
    const data = new Float32Array(frameCount * bonesAmount * floatsPerBone);

    const bindPos = SkeletonAnimationBaker.computeBindWorldPositionsFromInverses(
      boneInverses
    );

    const tmpM = new THREE.Matrix4();
    const tmpI = new THREE.Matrix4();
    const tmpPos = new THREE.Vector3();
    const tmpQuat = new THREE.Quaternion();
    const tmpScale = new THREE.Vector3();

    for (let f = 0; f < frameCount; f++) {
      for (let b = 0; b < bonesAmount; b++) {
        const srcOffset = (f * bonesAmount + b) * 16;
        tmpM.fromArray(rawMatrices, srcOffset);
        tmpM.multiplyMatrices(tmpM, tmpI.fromArray(boneInverses[b].elements));
        tmpM.decompose(tmpPos, tmpQuat, tmpScale);
        tmpQuat.normalize();

        const bp = new THREE.Vector3(
          bindPos[b * 3 + 0],
          bindPos[b * 3 + 1],
          bindPos[b * 3 + 2]
        );
        const t = tmpPos.clone().sub(bp).add(bp.clone().applyQuaternion(tmpQuat));

        const boneOffset = f * bonesAmount * floatsPerBone + b * floatsPerBone;
        data[boneOffset + 0] = tmpQuat.x;
        data[boneOffset + 1] = tmpQuat.y;
        data[boneOffset + 2] = tmpQuat.z;
        data[boneOffset + 3] = tmpQuat.w;
        data[boneOffset + 4] = t.x;
        data[boneOffset + 5] = t.y;
        data[boneOffset + 6] = t.z;
        data[boneOffset + 7] = 1.0;
      }
    }

    return { data, frameCount };
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  /**
   * Bind-pose world positions from an array of bone inverse matrices.
   */
  static computeBindWorldPositionsFromInverses(
    boneInverses: THREE.Matrix4[]
  ): Float32Array {
    const bonesAmount = boneInverses.length;
    const data = new Float32Array(bonesAmount * 3);
    const tmpI = new THREE.Matrix4();
    const tmpPos = new THREE.Vector3();
    const tmpQ = new THREE.Quaternion();
    const tmpS = new THREE.Vector3();
    for (let b = 0; b < bonesAmount; b++) {
      tmpI.copy(boneInverses[b]).invert();
      tmpI.decompose(tmpPos, tmpQ, tmpS);
      data[b * 3 + 0] = tmpPos.x;
      data[b * 3 + 1] = tmpPos.y;
      data[b * 3 + 2] = tmpPos.z;
    }
    return data;
  }
}
