import * as THREE from "three";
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
  private readonly worldQ: Float32Array;
  private readonly worldT: Float32Array;
  private readonly worldS: Float32Array;
  private nextRow = 0;

  constructor(baked: CombinedBakedAnimations, rowCount: number) {
    this.rowCount = Math.max(1, rowCount);
    this.texWidth = baked.boneTexWidth;
    // The dynamic pool lives immediately after the static frames in the same
    // texture, so the shader samples a single sampler with a plain row index.
    this.firstDynamicRow = Math.max(1, baked.totalFrames);
    this.localData = baked.localBoneData;
    this.maxBones = Math.max(1, baked.maxBones);

    this.data = baked.boneData;
    this.texture = baked.boneTexture;

    this.worldQ = new Float32Array(this.maxBones * 4);
    this.worldT = new Float32Array(this.maxBones * 3);
    this.worldS = new Float32Array(this.maxBones);
  }

  /** Resets the row allocator. Call once before updating all enemies. */
  public beginFrame(): void {
    this.nextRow = 0;
    // Drop the previous frame's upload ranges so they cannot pile up (the
    // texture keeps stale ranges whenever a frame uploads no new row).
    this.texture.clearUpdateRanges();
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
    if (this.nextRow >= this.rowCount) return -1;

    const row = this.nextRow++;
    const t = weight < 0 ? 0 : weight > 1 ? 1 : weight;

    const src = this.localData;
    const width = this.texWidth;
    const order = rig.boneOrder;
    const parentIndices = rig.parentBoneIndices;
    const bindQ = rig.boneInverseQuats;
    const bindT = rig.boneInversePositions;
    const prevBase = prevFrame * width * 4;
    const currBase = currFrame * width * 4;
    const dstBase = (this.firstDynamicRow + row) * width * 4;
    const dst = this.data;
    const worldQ = this.worldQ;
    const worldT = this.worldT;
    const worldS = this.worldS;

    for (let o = 0; o < order.length; o++) {
      const bone = order[o];
      const boneOffset = bone * 8;
      const prevOffset = prevBase + boneOffset;
      const currOffset = currBase + boneOffset;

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
      const lscale =
        src[prevOffset + 7] +
        (src[currOffset + 7] - src[prevOffset + 7]) * t;

      // --- Compose world transform from the blended local one -------------
      const parent = parentIndices[bone];
      let wx: number;
      let wy: number;
      let wz: number;
      let ww: number;
      let wtx: number;
      let wty: number;
      let wtz: number;
      let ws: number;

      if (parent >= 0) {
        const p = parent * 4;
        const pqx = worldQ[p + 0];
        const pqy = worldQ[p + 1];
        const pqz = worldQ[p + 2];
        const pqw = worldQ[p + 3];
        const pScale = worldS[parent];

        // Rotate the parent-scaled local translation by the parent rotation.
        const stx = ltx * pScale;
        const sty = lty * pScale;
        const stz = ltz * pScale;
        const cx = pqy * stz - pqz * sty;
        const cy = pqz * stx - pqx * stz;
        const cz = pqx * sty - pqy * stx;
        const ccx = pqy * cz - pqz * cy;
        const ccy = pqz * cx - pqx * cz;
        const ccz = pqx * cy - pqy * cx;
        const pt = parent * 3;
        wtx = worldT[pt + 0] + stx + 2 * (ccx + pqw * cx);
        wty = worldT[pt + 1] + sty + 2 * (ccy + pqw * cy);
        wtz = worldT[pt + 2] + stz + 2 * (ccz + pqw * cz);

        // worldQ = parentQ * localQ
        wx = pqw * lx + pqx * lw + pqy * lz - pqz * ly;
        wy = pqw * ly + pqy * lw + pqz * lx - pqx * lz;
        wz = pqw * lz + pqz * lw + pqx * ly - pqy * lx;
        ww = pqw * lw - pqx * lx - pqy * ly - pqz * lz;
        ws = pScale * lscale;
      } else {
        wx = lx;
        wy = ly;
        wz = lz;
        ww = lw;
        wtx = ltx;
        wty = lty;
        wtz = ltz;
        ws = lscale;
      }

      const wq = bone * 4;
      worldQ[wq + 0] = wx;
      worldQ[wq + 1] = wy;
      worldQ[wq + 2] = wz;
      worldQ[wq + 3] = ww;
      const wt = bone * 3;
      worldT[wt + 0] = wtx;
      worldT[wt + 1] = wty;
      worldT[wt + 2] = wtz;
      worldS[bone] = ws;

      // --- Skinning matrix = world * boneInverse --------------------------
      const bq = bone * 4;
      const bqx = bindQ[bq + 0];
      const bqy = bindQ[bq + 1];
      const bqz = bindQ[bq + 2];
      const bqw = bindQ[bq + 3];

      // The world scale multiplies the inverse-bind translation. The
      // resulting skinning matrix itself is unit scale (asserted at bake).
      const bxv = bindT[bone * 3 + 0] * ws;
      const byv = bindT[bone * 3 + 1] * ws;
      const bzv = bindT[bone * 3 + 2] * ws;

      // Rotate the inverse-bind translation by the world rotation.
      const icx = wy * bzv - wz * byv;
      const icy = wz * bxv - wx * bzv;
      const icz = wx * byv - wy * bxv;
      const iccx = wy * icz - wz * icy;
      const iccy = wz * icx - wx * icz;
      const iccz = wx * icy - wy * icx;

      const out = dstBase + boneOffset;
      dst[out + 4] = wtx + bxv + 2 * (iccx + ww * icx);
      dst[out + 5] = wty + byv + 2 * (iccy + ww * icy);
      dst[out + 6] = wtz + bzv + 2 * (iccz + ww * icz);
      dst[out + 0] = ww * bqx + wx * bqw + wy * bqz - wz * bqy;
      dst[out + 1] = ww * bqy + wy * bqw + wz * bqx - wx * bqz;
      dst[out + 2] = ww * bqz + wz * bqw + wx * bqy - wy * bqx;
      dst[out + 3] = ww * bqw - wx * bqx - wy * bqy - wz * bqz;
      dst[out + 7] = 1.0;
    }

    // Upload only the freshly written row instead of the whole bone texture.
    this.texture.addUpdateRange(dstBase, width * 4);
    this.texture.needsUpdate = true;
    return this.firstDynamicRow + row;
  }

  public dispose(): void {
    // The texture is owned by the baked animations and disposed with them.
  }
}
