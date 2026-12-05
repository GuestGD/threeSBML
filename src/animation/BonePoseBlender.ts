import * as THREE from "three";
import {
  BONE_TEX_FLOATS_PER_BONE,
  INVERSE_BIND_MATRIX_STRIDE,
  LOCAL_BONE_STRIDE,
  WORLD_MATRIX_STRIDE,
  ANIMATION_CONFIG,
} from "../config/animationConfig";
import type {
  BakedEnemyRig,
  CombinedBakedAnimations,
} from "./SkeletonAnimationBaker";

/**
 * Performs animation crossfades in bone-local space.
 *
 * Blending the baked world-space skinning matrices directly shortens and
 * stretches bone chains whenever the two poses rotate a joint differently:
 * a bone's world position ends up halfway between two very different places,
 * so nearby vertices get pulled apart ("spaghetti" artifacts). This class
 * instead blends the parent-relative transforms, rebuilds the world matrices
 * from the root down and writes the resulting skinning matrices into a small
 * dynamic bone texture. Bone lengths therefore stay intact during a fade.
 */
export class BonePoseBlender {
  /** Shared skinning-matrix texture sampled by the shader. */
  public readonly texture: THREE.DataTexture;
  /** Number of pose rows this blender can hold at once. */
  public readonly rowCount: number;
  /**
   * Row index of the first dynamic row inside the shared bone texture. Reads
   * and writes use this unified row space, so the shader needs no branching
   * to pick between the static and the crossfade rows.
   */
  public readonly firstDynamicRow: number;

  private readonly data: Float32Array;
  private readonly texWidth: number;
  private readonly localData: Float32Array;
  private readonly maxBones: number;
  /** 3x4 affine world matrices (basis columns at +0..2, +4..6, +8..10; translation at +3, +7, +11). */
  private readonly worldMatrices: Float32Array;
  private nextRow = 0;

  constructor(baked: CombinedBakedAnimations, rowCount: number) {
    this.rowCount = Math.max(0, rowCount);
    this.texWidth = baked.boneTexWidth;
    // The dynamic pool lives immediately after the static frames in the same
    // texture, so the shader samples a single sampler with a plain row index.
    this.firstDynamicRow = baked.totalFrames;
    this.localData = baked.localBoneData;
    this.maxBones = Math.max(1, baked.maxBones);

    this.data = baked.boneData;
    this.texture = baked.boneTexture;

    this.worldMatrices = new Float32Array(this.maxBones * WORLD_MATRIX_STRIDE);
  }

  /** Resets the row allocator. Call once before updating all enemies. */
  public beginFrame(): void {
    this.nextRow = 0;
    // Drop the previous frame's upload ranges so they cannot pile up (the
    // texture keeps stale ranges whenever a frame uploads no new row).
    this.texture.clearUpdateRanges();
  }

  /** Uploads each dynamic row written this frame as its own row-aligned range. */
  public endFrame(): void {
    if (this.nextRow <= 0) return;
    const rowFloats = this.texWidth * 4;
    for (let r = 0; r < this.nextRow; r++) {
      this.texture.addUpdateRange(
        (this.firstDynamicRow + r) * rowFloats,
        rowFloats,
      );
    }
    this.texture.needsUpdate = true;
  }

  /**
   * Blends the local bone transforms of two baked frames and stores the
   * resulting skinning matrices in a dynamic row.
   *
   * @returns the unified row index to pass to `writeInstanceAnim`, or -1 when
   *          the pool is exhausted (caller should hard-cut that instance).
   */
  public blendInstance(
    rig: BakedEnemyRig,
    prevFrame: number,
    currFrame: number,
    weight: number,
  ): number {
    if (this.rowCount <= 0 || this.nextRow >= this.rowCount) return -1;

    const row = this.nextRow++;
    const t = weight < 0 ? 0 : weight > 1 ? 1 : weight;
    const rowFloats = this.texWidth * 4;
    const dstBase = (this.firstDynamicRow + row) * rowFloats;

    if (prevFrame === currFrame || t <= 0 || t >= 1) {
      const srcFrame = t >= 1 ? currFrame : prevFrame;
      const srcBase = srcFrame * rowFloats;
      this.data.copyWithin(dstBase, srcBase, srcBase + rowFloats);
      return this.firstDynamicRow + row;
    }

    const src = this.localData;
    const localRowStride = this.maxBones * LOCAL_BONE_STRIDE;
    const prevBase = prevFrame * localRowStride;
    const currBase = currFrame * localRowStride;
    const order = rig.boneOrder;
    const parentIndices = rig.parentBoneIndices;
    const boneInverseMatrices = rig.boneInverseMatrices;
    const worldMat = this.worldMatrices;

    for (let o = 0; o < order.length; o++) {
      const bone = order[o];
      const localOffset = bone * LOCAL_BONE_STRIDE;
      const prevOffset = prevBase + localOffset;
      const currOffset = currBase + localOffset;

      // --- Parent-relative rotation: shortest-path nlerp -------------------
      let ax = src[prevOffset + 0];
      let ay = src[prevOffset + 1];
      let az = src[prevOffset + 2];
      let aw = src[prevOffset + 3];
      let bx = src[currOffset + 0];
      let by = src[currOffset + 1];
      let bz = src[currOffset + 2];
      let bw = src[currOffset + 3];
      if (ax * bx + ay * by + az * bz + aw * bw < 0) {
        bx = -bx;
        by = -by;
        bz = -bz;
        bw = -bw;
      }
      let lx = ax + (bx - ax) * t;
      let ly = ay + (by - ay) * t;
      let lz = az + (bz - az) * t;
      let lw = aw + (bw - aw) * t;
      const invLen = 1 / Math.sqrt(lx * lx + ly * ly + lz * lz + lw * lw || 1);
      lx *= invLen;
      ly *= invLen;
      lz *= invLen;
      lw *= invLen;

      // --- Parent-relative translation ------------------------------------
      const ltx =
        src[prevOffset + 4] +
        (src[currOffset + 4] - src[prevOffset + 4]) * t;
      const lty =
        src[prevOffset + 5] +
        (src[currOffset + 5] - src[prevOffset + 5]) * t;
      const ltz =
        src[prevOffset + 6] +
        (src[currOffset + 6] - src[prevOffset + 6]) * t;

      // --- Parent-relative scale ------------------------------------------
      const lsx =
        src[prevOffset + 7] +
        (src[currOffset + 7] - src[prevOffset + 7]) * t;
      const lsy =
        src[prevOffset + 8] +
        (src[currOffset + 8] - src[prevOffset + 8]) * t;
      const lsz =
        src[prevOffset + 9] +
        (src[currOffset + 9] - src[prevOffset + 9]) * t;

      // --- Build 3x3 local matrix L = R(lq) * diag(lsx, lsy, lsz) ---------
      const x2 = lx + lx;
      const y2 = ly + ly;
      const z2 = lz + lz;
      const xx = lx * x2;
      const xy = lx * y2;
      const xz = lx * z2;
      const yy = ly * y2;
      const yz = ly * z2;
      const zz = lz * z2;
      const wxq = lw * x2;
      const wyq = lw * y2;
      const wzq = lw * z2;

      const l00 = (1 - (yy + zz)) * lsx;
      const l10 = (xy + wzq) * lsx;
      const l20 = (xz - wyq) * lsx;

      const l01 = (xy - wzq) * lsy;
      const l11 = (1 - (xx + zz)) * lsy;
      const l21 = (yz + wxq) * lsy;

      const l02 = (xz + wyq) * lsz;
      const l12 = (yz - wxq) * lsz;
      const l22 = (1 - (xx + yy)) * lsz;

      // --- World matrix = parent * local (3x4 affine) ---------------------
      const parent = parentIndices[bone];
      const boneRow = bone * WORLD_MATRIX_STRIDE;

      if (parent >= 0) {
        const p = parent * WORLD_MATRIX_STRIDE;
        const p00 = worldMat[p + 0];
        const p10 = worldMat[p + 1];
        const p20 = worldMat[p + 2];
        const p01 = worldMat[p + 4];
        const p11 = worldMat[p + 5];
        const p21 = worldMat[p + 6];
        const p02 = worldMat[p + 8];
        const p12 = worldMat[p + 9];
        const p22 = worldMat[p + 10];
        const p03 = worldMat[p + 3];
        const p13 = worldMat[p + 7];
        const p23 = worldMat[p + 11];

        worldMat[boneRow + 0] = p00 * l00 + p01 * l10 + p02 * l20;
        worldMat[boneRow + 1] = p10 * l00 + p11 * l10 + p12 * l20;
        worldMat[boneRow + 2] = p20 * l00 + p21 * l10 + p22 * l20;
        worldMat[boneRow + 4] = p00 * l01 + p01 * l11 + p02 * l21;
        worldMat[boneRow + 5] = p10 * l01 + p11 * l11 + p12 * l21;
        worldMat[boneRow + 6] = p20 * l01 + p21 * l11 + p22 * l21;
        worldMat[boneRow + 8] = p00 * l02 + p01 * l12 + p02 * l22;
        worldMat[boneRow + 9] = p10 * l02 + p11 * l12 + p12 * l22;
        worldMat[boneRow + 10] = p20 * l02 + p21 * l12 + p22 * l22;
        worldMat[boneRow + 3] = p00 * ltx + p01 * lty + p02 * ltz + p03;
        worldMat[boneRow + 7] = p10 * ltx + p11 * lty + p12 * ltz + p13;
        worldMat[boneRow + 11] = p20 * ltx + p21 * lty + p22 * ltz + p23;
      } else {
        worldMat[boneRow + 0] = l00;
        worldMat[boneRow + 1] = l10;
        worldMat[boneRow + 2] = l20;
        worldMat[boneRow + 4] = l01;
        worldMat[boneRow + 5] = l11;
        worldMat[boneRow + 6] = l21;
        worldMat[boneRow + 8] = l02;
        worldMat[boneRow + 9] = l12;
        worldMat[boneRow + 10] = l22;
        worldMat[boneRow + 3] = ltx;
        worldMat[boneRow + 7] = lty;
        worldMat[boneRow + 11] = ltz;
      }

      // --- Skinning matrix = world * boneInverseMatrices[bone] ------------
      const ib = bone * INVERSE_BIND_MATRIX_STRIDE;
      const i00 = boneInverseMatrices[ib + 0];
      const i10 = boneInverseMatrices[ib + 1];
      const i20 = boneInverseMatrices[ib + 2];
      const i30 = boneInverseMatrices[ib + 3];
      const i01 = boneInverseMatrices[ib + 4];
      const i11 = boneInverseMatrices[ib + 5];
      const i21 = boneInverseMatrices[ib + 6];
      const i31 = boneInverseMatrices[ib + 7];
      const i02 = boneInverseMatrices[ib + 8];
      const i12 = boneInverseMatrices[ib + 9];
      const i22 = boneInverseMatrices[ib + 10];
      const i32 = boneInverseMatrices[ib + 11];
      const i03 = boneInverseMatrices[ib + 12];
      const i13 = boneInverseMatrices[ib + 13];
      const i23 = boneInverseMatrices[ib + 14];
      const i33 = boneInverseMatrices[ib + 15];

      const w00 = worldMat[boneRow + 0];
      const w10 = worldMat[boneRow + 1];
      const w20 = worldMat[boneRow + 2];
      const w30 = worldMat[boneRow + 3];
      const w01 = worldMat[boneRow + 4];
      const w11 = worldMat[boneRow + 5];
      const w21 = worldMat[boneRow + 6];
      const w31 = worldMat[boneRow + 7];
      const w02 = worldMat[boneRow + 8];
      const w12 = worldMat[boneRow + 9];
      const w22 = worldMat[boneRow + 10];
      const w32 = worldMat[boneRow + 11];

      const s00 = w00 * i00 + w01 * i10 + w02 * i20;
      const s10 = w10 * i00 + w11 * i10 + w12 * i20;
      const s20 = w20 * i00 + w21 * i10 + w22 * i20;
      const s01 = w00 * i01 + w01 * i11 + w02 * i21;
      const s11 = w10 * i01 + w11 * i11 + w12 * i21;
      const s21 = w20 * i01 + w21 * i11 + w22 * i21;
      const s02 = w00 * i02 + w01 * i12 + w02 * i22;
      const s12 = w10 * i02 + w11 * i12 + w12 * i22;
      const s22 = w20 * i02 + w21 * i12 + w22 * i22;

      const stx = w00 * i03 + w01 * i13 + w02 * i23 + w30 * i33;
      const sty = w10 * i03 + w11 * i13 + w12 * i23 + w31 * i33;
      const stz = w20 * i03 + w21 * i13 + w22 * i23 + w32 * i33;

      const m00 = s00;
      const m01 = s01;
      const m02 = s02;
      const m10 = s10;
      const m11 = s11;
      const m12 = s12;
      const m20 = s20;
      const m21 = s21;
      const m22 = s22;

      const trace = m00 + m11 + m22;
      let qx: number, qy: number, qz: number, qw: number;

      if (trace > 0) {
        const s = Math.sqrt(trace + 1.0) * 2;
        qw = 0.25 * s;
        qx = (m21 - m12) / s;
        qy = (m02 - m20) / s;
        qz = (m10 - m01) / s;
      } else if (m00 > m11 && m00 > m22) {
        const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
        qw = (m21 - m12) / s;
        qx = 0.25 * s;
        qy = (m01 + m10) / s;
        qz = (m02 + m20) / s;
      } else if (m11 > m22) {
        const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
        qw = (m02 - m20) / s;
        qx = (m01 + m10) / s;
        qy = 0.25 * s;
        qz = (m12 + m21) / s;
      } else {
        const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
        qw = (m10 - m01) / s;
        qx = (m02 + m20) / s;
        qy = (m12 + m21) / s;
        qz = 0.25 * s;
      }

      const qLen = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
      if (qLen > 0) {
        const invQLen = 1 / qLen;
        qx *= invQLen;
        qy *= invQLen;
        qz *= invQLen;
        qw *= invQLen;
      }

      const out = dstBase + bone * BONE_TEX_FLOATS_PER_BONE;
      this.data[out + 0] = qx;
      this.data[out + 1] = qy;
      this.data[out + 2] = qz;
      this.data[out + 3] = qw;
      this.data[out + 4] = stx;
      this.data[out + 5] = sty;
      this.data[out + 6] = stz;
      this.data[out + 7] = ANIMATION_CONFIG.translationTexelW;
    }

    return this.firstDynamicRow + row;
  }

  public dispose(): void {
    // The texture is owned by the baked animations and disposed with them.
  }
}
