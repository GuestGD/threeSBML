import type * as THREE from "three";
import {
  BONE_TEX_FLOATS_PER_BONE,
  DEFAULT_BAKE_CONFIG,
  INVERSE_BIND_MATRIX_STRIDE,
  LOCAL_BONE_STRIDE,
  WORLD_MATRIX_STRIDE,
} from "./constants";

export interface BonePoseBlenderSource {
  readonly boneTexture: THREE.DataTexture;
  readonly boneData: Float32Array;
  readonly localBoneData: Float32Array;
  readonly boneTexWidth: number;
  readonly maxBones: number;
  readonly totalFrames: number;
}

export interface BlendableRigHierarchy {
  readonly boneOrder: Uint16Array;
  readonly parentBoneIndices: Int16Array;
  readonly boneInverseMatrices: Float32Array;
}

export interface BonePoseBlenderOptions {
  readonly translationTexelW?: number;
}

/**
 * Performs animation crossfades in bone-local space and writes the resulting
 * skinning matrices into the dynamic tail rows of a shared RGBA32F bone texture.
 */
export class BonePoseBlender {
  public readonly texture: THREE.DataTexture;
  public readonly rowCount: number;
  public readonly firstDynamicRow: number;

  private readonly data: Float32Array;
  private readonly texWidth: number;
  private readonly localData: Float32Array;
  private readonly maxBones: number;
  private readonly translationTexelW: number;
  private readonly worldMatrices: Float32Array;
  private nextRow = 0;

  constructor(
    source: BonePoseBlenderSource,
    rowCount: number,
    options: BonePoseBlenderOptions = {},
  ) {
    this.rowCount = Math.max(0, rowCount);
    this.texWidth = source.boneTexWidth;
    this.firstDynamicRow = source.totalFrames;
    this.localData = source.localBoneData;
    this.maxBones = Math.max(1, source.maxBones);
    this.translationTexelW =
      options.translationTexelW ?? DEFAULT_BAKE_CONFIG.translationTexelW;

    this.data = source.boneData;
    this.texture = source.boneTexture;
    this.worldMatrices = new Float32Array(this.maxBones * WORLD_MATRIX_STRIDE);
  }

  public beginFrame(): void {
    this.nextRow = 0;
    this.texture.clearUpdateRanges();
  }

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

  public blendInstance(
    rig: BlendableRigHierarchy,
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

      const ltx =
        src[prevOffset + 4] + (src[currOffset + 4] - src[prevOffset + 4]) * t;
      const lty =
        src[prevOffset + 5] + (src[currOffset + 5] - src[prevOffset + 5]) * t;
      const ltz =
        src[prevOffset + 6] + (src[currOffset + 6] - src[prevOffset + 6]) * t;

      const lsx =
        src[prevOffset + 7] + (src[currOffset + 7] - src[prevOffset + 7]) * t;
      const lsy =
        src[prevOffset + 8] + (src[currOffset + 8] - src[prevOffset + 8]) * t;
      const lsz =
        src[prevOffset + 9] + (src[currOffset + 9] - src[prevOffset + 9]) * t;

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

      const ib = bone * INVERSE_BIND_MATRIX_STRIDE;
      const i00 = boneInverseMatrices[ib + 0];
      const i10 = boneInverseMatrices[ib + 1];
      const i20 = boneInverseMatrices[ib + 2];
      const i01 = boneInverseMatrices[ib + 4];
      const i11 = boneInverseMatrices[ib + 5];
      const i21 = boneInverseMatrices[ib + 6];
      const i02 = boneInverseMatrices[ib + 8];
      const i12 = boneInverseMatrices[ib + 9];
      const i22 = boneInverseMatrices[ib + 10];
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

      const m00 = w00 * i00 + w01 * i10 + w02 * i20;
      const m10 = w10 * i00 + w11 * i10 + w12 * i20;
      const m20 = w20 * i00 + w21 * i10 + w22 * i20;
      const m01 = w00 * i01 + w01 * i11 + w02 * i21;
      const m11 = w10 * i01 + w11 * i11 + w12 * i21;
      const m21 = w20 * i01 + w21 * i11 + w22 * i21;
      const m02 = w00 * i02 + w01 * i12 + w02 * i22;
      const m12 = w10 * i02 + w11 * i12 + w12 * i22;
      const m22 = w20 * i02 + w21 * i12 + w22 * i22;

      const stx = w00 * i03 + w01 * i13 + w02 * i23 + w30 * i33;
      const sty = w10 * i03 + w11 * i13 + w12 * i23 + w31 * i33;
      const stz = w20 * i03 + w21 * i13 + w22 * i23 + w32 * i33;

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
      this.data[out + 7] = this.translationTexelW;
    }

    return this.firstDynamicRow + row;
  }

  public dispose(): void {
    // Texture lifecycle is owned by the baked animations source.
  }
}