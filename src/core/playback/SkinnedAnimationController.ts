import type * as THREE from "three";
import {
  DEFAULT_BAKE_CONFIG,
  type CombinedBakedAnimations,
} from "../skinning";
import {
  partitionNearestIndices,
  type SkinnedBatchedMeshLod,
} from "../lod";

export interface SkinnedAnimationControllerOptions {
  readonly crossfadeDuration?: number;
  readonly minCrossfadeDurationSec?: number;
  readonly minPlaybackDurationSec?: number;
  readonly maxFrameDt?: number;
  /** Golden-ratio offset used by `desyncInitialPhases`. Default: 0.61803398875. */
  readonly phaseDesyncStep?: number;
}

export interface PlayClipOptions {
  readonly restart?: boolean;
  readonly crossfade?: boolean;
  readonly force?: boolean;
}

/**
 * Manages per-instance clip playback, non-looping clip progress tracking,
 * and distance-prioritized local-space crossfades via BonePoseBlender.
 */
export class SkinnedAnimationController {
  public readonly maxInstances: number;
  public readonly clipIndex: Uint8Array;
  public readonly prevClipIndex: Uint8Array;
  public readonly animProgress: Float32Array;
  public readonly prevAnimProgress: Float32Array;
  public readonly startTime: Float32Array;
  public readonly isTransitioning: Uint8Array;
  public readonly transitionProgress: Float32Array;

  private readonly dirtyAnim: Uint8Array;
  private readonly crossfadeDuration: number;
  private readonly minPlaybackDurationSec: number;
  private readonly maxFrameDt: number;
  private readonly phaseDesyncStep: number;

  private readonly blendCandidatesIdx: Int32Array;
  private readonly blendCandidatesDistSq: Float32Array;
  private readonly blendOrder: Int32Array;
  private candidateCount = 0;

  constructor(
    private readonly mesh: SkinnedBatchedMeshLod,
    private readonly baked: CombinedBakedAnimations,
    options: SkinnedAnimationControllerOptions = {},
  ) {
    const count = mesh.maxInstances;
    this.maxInstances = count;
    const minCrossfade = options.minCrossfadeDurationSec ?? 0.01;
    this.crossfadeDuration = Math.max(
      minCrossfade,
      options.crossfadeDuration ?? 0.18,
    );
    this.minPlaybackDurationSec =
      options.minPlaybackDurationSec ?? DEFAULT_BAKE_CONFIG.minPlaybackDurationSec;
    this.maxFrameDt = options.maxFrameDt ?? 0.05;
    this.phaseDesyncStep = options.phaseDesyncStep ?? 0.61803398875;

    this.clipIndex = new Uint8Array(count);
    this.prevClipIndex = new Uint8Array(count);
    this.animProgress = new Float32Array(count);
    this.prevAnimProgress = new Float32Array(count);
    this.startTime = new Float32Array(count);
    this.isTransitioning = new Uint8Array(count);
    this.transitionProgress = new Float32Array(count).fill(1);
    this.dirtyAnim = new Uint8Array(count);

    const blendCapacity = Math.max(
      1,
      Math.min(count, mesh.maxCrossfadeCandidates),
    );
    this.blendCandidatesIdx = new Int32Array(blendCapacity);
    this.blendCandidatesDistSq = new Float32Array(blendCapacity);
    this.blendOrder = new Int32Array(blendCapacity);
  }

  public initInstance(id: number, clipIdx: number, phase = 0): void {
    const typeIdx = this.mesh.typeIndex[id];
    const rig = this.baked.rigs[typeIdx];
    const clip = rig.clips[clipIdx];
    const safeDur = Math.max(clip.duration, this.minPlaybackDurationSec);
    const wrappedPhase = clip.loop
      ? ((phase % 1) + 1) % 1
      : Math.max(0, Math.min(1, phase));

    this.clipIndex[id] = clipIdx;
    this.prevClipIndex[id] = clipIdx;
    this.animProgress[id] = wrappedPhase;
    this.prevAnimProgress[id] = wrappedPhase;
    this.isTransitioning[id] = 0;
    this.transitionProgress[id] = 1;
    this.dirtyAnim[id] = 0;

    const startedAt = this.mesh.elapsed - wrappedPhase * safeDur;
    this.startTime[id] = startedAt;
    this.mesh.writeInstanceAnim(
      id,
      -1,
      startedAt,
      this.mesh.getClipDescriptorIndex(typeIdx, clipIdx),
      this.mesh.texLayer[id],
    );
  }

  public initAllActive(clipIdx = 0, desyncPhases = true): void {
    for (let i = 0; i < this.maxInstances; i++) {
      if (this.mesh.active[i] === 0) continue;
      const phase = desyncPhases ? (i * this.phaseDesyncStep) % 1 : 0;
      this.initInstance(i, clipIdx, phase);
    }
  }

  public canStartTransition(id: number): boolean {
    return (
      this.isTransitioning[id] === 0 ||
      !this.mesh.supportsCrossfade(this.mesh.currentLod[id])
    );
  }

  public getProgress(id: number): number {
    const typeIdx = this.mesh.typeIndex[id];
    const clip = this.baked.rigs[typeIdx].clips[this.clipIndex[id]];
    if (!clip.loop) return this.animProgress[id];
    return this.computeGpuProgress(id, this.mesh.elapsed, clip.duration, true);
  }

  public isClipFinished(id: number, threshold = 0.999): boolean {
    const typeIdx = this.mesh.typeIndex[id];
    const clip = this.baked.rigs[typeIdx].clips[this.clipIndex[id]];
    return !clip.loop && this.animProgress[id] >= threshold;
  }

  public stepClipProgress(id: number, dt: number): void {
    const typeIdx = this.mesh.typeIndex[id];
    const clip = this.baked.rigs[typeIdx].clips[this.clipIndex[id]];
    if (!clip.loop && clip.duration > 0) {
      let p = this.animProgress[id] + dt / clip.duration;
      if (p > 1) p = 1;
      this.animProgress[id] = p;
    }
  }

  public playClip(
    id: number,
    nextClipIdx: number,
    options: PlayClipOptions = {},
  ): boolean {
    const curClipIdx = this.clipIndex[id];
    const restart = options.restart ?? false;
    const force = options.force ?? false;

    if (!force && !this.canStartTransition(id)) return false;
    if (nextClipIdx === curClipIdx && !restart) return false;

    const typeIdx = this.mesh.typeIndex[id];
    const rig = this.baked.rigs[typeIdx];
    const curClip = rig.clips[curClipIdx];
    const outgoingProgress = !curClip.loop
      ? this.animProgress[id]
      : this.computeGpuProgress(
          id,
          this.mesh.elapsed,
          curClip.duration,
          curClip.loop,
        );

    this.prevClipIndex[id] = curClipIdx;
    this.prevAnimProgress[id] = outgoingProgress;
    this.clipIndex[id] = nextClipIdx;
    this.animProgress[id] = 0;
    this.startTime[id] = this.mesh.elapsed;

    const allowCrossfade =
      (options.crossfade ?? true) &&
      this.mesh.supportsCrossfade(this.mesh.currentLod[id]);
    if (allowCrossfade) {
      this.isTransitioning[id] = 1;
      this.transitionProgress[id] = 0;
    } else {
      this.isTransitioning[id] = 0;
      this.transitionProgress[id] = 1;
    }
    this.dirtyAnim[id] = 1;
    return true;
  }

  public beginFrame(): void {
    this.candidateCount = 0;
    this.mesh.poseBlender.beginFrame();
  }

  /**
   * Advances active crossfade transition for `id` and either queues it for
   * local-space bone blending or writes the static clip descriptor.
   */
  public stepTransition(id: number, dt: number, distSq: number): void {
    let needWrite = this.dirtyAnim[id] === 1;
    this.dirtyAnim[id] = 0;
    let queuedForBlend = false;

    const typeIdx = this.mesh.typeIndex[id];
    const rig = this.baked.rigs[typeIdx];

    if (this.isTransitioning[id] === 1) {
      needWrite = true;

      if (this.transitionProgress[id] > 0) {
        const prevClip = rig.clips[this.prevClipIndex[id]];
        if (prevClip.duration > 0) {
          this.prevAnimProgress[id] += dt / prevClip.duration;
        }
        if (prevClip.loop) {
          this.prevAnimProgress[id] %= 1;
        } else if (this.prevAnimProgress[id] > 1) {
          this.prevAnimProgress[id] = 1;
        }
      }

      this.transitionProgress[id] += dt / this.crossfadeDuration;

      if (this.transitionProgress[id] >= 1) {
        this.transitionProgress[id] = 1;
        this.isTransitioning[id] = 0;
        needWrite = true;
      } else if (!this.mesh.supportsCrossfade(this.mesh.currentLod[id])) {
        this.isTransitioning[id] = 0;
        this.transitionProgress[id] = 1;
        needWrite = true;
      } else if (this.candidateCount < this.blendCandidatesIdx.length) {
        this.blendCandidatesIdx[this.candidateCount] = id;
        this.blendCandidatesDistSq[this.candidateCount] = distSq;
        this.candidateCount++;
        queuedForBlend = true;
      } else {
        this.isTransitioning[id] = 0;
        this.transitionProgress[id] = 1;
        needWrite = true;
      }
    }

    if (!queuedForBlend && needWrite) {
      this.mesh.writeInstanceAnim(
        id,
        -1,
        this.startTime[id],
        this.mesh.getClipDescriptorIndex(typeIdx, this.clipIndex[id]),
        this.mesh.texLayer[id],
      );
    }
  }
  /**
   * Resolves queued crossfade blends (nearest-first up to PoseBlender capacity),
   * hard-cuts overflow instances, and uploads dynamic bone rows.
   */
  public endFrame(onHardCutOverflow?: (id: number) => void): void {
    const candidateCount = this.candidateCount;
    if (candidateCount > 0) {
      const capacity = this.mesh.poseBlender.rowCount;
      for (let k = 0; k < candidateCount; k++) {
        this.blendOrder[k] = k;
      }

      if (candidateCount > capacity) {
        partitionNearestIndices(
          this.blendOrder,
          this.blendCandidatesDistSq,
          candidateCount,
          capacity,
        );
      }

      const blendLimit = Math.min(candidateCount, capacity);
      const elapsed = this.mesh.elapsed;
      const rigs = this.baked.rigs;

      for (let k = 0; k < blendLimit; k++) {
        const idx = this.blendCandidatesIdx[this.blendOrder[k]];
        const curClipIdx = this.clipIndex[idx];
        const typeIdx = this.mesh.typeIndex[idx];
        const rig = rigs[typeIdx];
        const clip = rig.clips[curClipIdx];
        const prevClip = rig.clips[this.prevClipIndex[idx]];

        const progressIn = clip.loop
          ? this.computeGpuProgress(idx, elapsed, clip.duration, true)
          : this.animProgress[idx];
        const inFrame =
          clip.frameOffset +
          Math.floor(progressIn * Math.max(0, clip.frameCount - 1));
        const outFrame =
          prevClip.frameOffset +
          Math.floor(
            this.prevAnimProgress[idx] * Math.max(0, prevClip.frameCount - 1),
          );

        const row = this.mesh.poseBlender.blendInstance(
          rig,
          outFrame,
          inFrame,
          this.transitionProgress[idx],
        );

        if (row >= 0) {
          this.mesh.writeInstanceAnim(
            idx,
            row,
            this.startTime[idx],
            this.mesh.getClipDescriptorIndex(typeIdx, curClipIdx),
            this.mesh.texLayer[idx],
          );
        } else {
          this.isTransitioning[idx] = 0;
          this.transitionProgress[idx] = 1;
          onHardCutOverflow?.(idx);
          this.mesh.writeInstanceAnim(
            idx,
            -1,
            this.startTime[idx],
            this.mesh.getClipDescriptorIndex(typeIdx, curClipIdx),
            this.mesh.texLayer[idx],
          );
        }
      }

      for (let k = blendLimit; k < candidateCount; k++) {
        const idx = this.blendCandidatesIdx[this.blendOrder[k]];
        const typeIdx = this.mesh.typeIndex[idx];
        this.isTransitioning[idx] = 0;
        this.transitionProgress[idx] = 1;
        onHardCutOverflow?.(idx);
        this.mesh.writeInstanceAnim(
          idx,
          -1,
          this.startTime[idx],
          this.mesh.getClipDescriptorIndex(typeIdx, this.clipIndex[idx]),
          this.mesh.texLayer[idx],
        );
      }
    }

    this.candidateCount = 0;
    this.mesh.poseBlender.endFrame();
  }

  /**
   * Standalone update loop for projects without a custom chunk-based AI loop.
   */
  public updateAll(dt: number, referencePos: THREE.Vector3): void {
    const safeDt = Math.min(dt, this.maxFrameDt);
    const rx = referencePos.x;
    const ry = referencePos.y;
    const rz = referencePos.z;
    const posX = this.mesh.posX;
    const posY = this.mesh.posY;
    const posZ = this.mesh.posZ;
    const active = this.mesh.active;

    this.beginFrame();
    for (let i = 0; i < this.maxInstances; i++) {
      if (active[i] === 0) continue;
      this.stepClipProgress(i, safeDt);
      const dx = posX[i] - rx;
      const dy = posY[i] - ry;
      const dz = posZ[i] - rz;
      this.stepTransition(i, safeDt, dx * dx + dy * dy + dz * dz);
    }
    this.endFrame();
  }

  private computeGpuProgress(
    id: number,
    elapsed: number,
    duration: number,
    loop: boolean,
  ): number {
    const raw =
      (elapsed - this.startTime[id]) /
      Math.max(duration, this.minPlaybackDurationSec);
    if (loop) {
      const frac = raw - Math.floor(raw);
      return frac < 0 ? frac + 1 : frac;
    }
    return raw < 0 ? 0 : raw > 1 ? 1 : raw;
  }
}


