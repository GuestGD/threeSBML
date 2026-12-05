import * as THREE from "three";
import { AI_CONFIG } from "../config/aiConfig";
import { ANIMATION_CONFIG } from "../config/animationConfig";
import { PLAYER_CONFIG } from "../config/controlsConfig";
import {
  ANIM_STATE_COUNT,
  ANIM_STATE_INDEX,
  ENEMY_ANIM_STATES,
} from "../config/enemiesConfig";
import type { CombinedBakedAnimations } from "../animation/SkeletonAnimationBaker";
import {
  partitionNearestIndices,
  type SkinnedBatchedMeshLod,
} from "../meshes/SkinnedBatchedMeshLod";
import type { AudioPoolManager } from "../audio/AudioPoolManager";

const STATE_DANCE = ANIM_STATE_INDEX.dance;
const STATE_CHASE = ANIM_STATE_INDEX.chase;
const STATE_ATTACK = ANIM_STATE_INDEX.attack;
const TWO_PI = Math.PI * 2;
const SEP_HASH_SIZE = AI_CONFIG.separationHashSize;
const SEP_HASH_MASK = SEP_HASH_SIZE - 1;

function rotateTowards(
  current: number,
  target: number,
  maxStep: number,
): number {
  let diff = target - current;
  while (diff > Math.PI) diff -= TWO_PI;
  while (diff < -Math.PI) diff += TWO_PI;
  if (Math.abs(diff) <= maxStep) return target;
  return current + Math.sign(diff) * maxStep;
}

export class EnemySystem {
  private readonly count: number;
  private readonly state: Uint8Array;
  private readonly prevState: Uint8Array;
  private readonly animProgress: Float32Array;
  private readonly prevAnimProgress: Float32Array;
  /** Simulation time (seconds) at which the current clip started. */
  private readonly startTime: Float32Array;
  private readonly isTransitioning: Uint8Array;
  private readonly transitionProgress: Float32Array;
  private readonly attackSoundPlayed: Uint8Array;
  private readonly attackRangeSq: Float32Array;
  private readonly wakeRadiusSq: number;
  private readonly aiActiveFlag: Uint8Array;
  private readonly updatedFrame: Uint32Array;
  private frameCounter = 0;
  /** Zero-GC preallocated buffers for crossfade candidate sorting and separation. */
  private readonly blendCandidatesIdx: Int32Array;
  private readonly blendCandidatesDistSq: Float32Array;
  private readonly blendOrder: Int32Array;
  private readonly activeChunks: Int32Array;
  private readonly sepChunks: Int32Array;
  private readonly sepChunkStamp: Uint32Array;
  private readonly sepHead = new Int32Array(SEP_HASH_SIZE);
  private readonly sepNext: Int32Array;

  constructor(
    private readonly mesh: SkinnedBatchedMeshLod,
    private readonly baked: CombinedBakedAnimations,
    private readonly audio: AudioPoolManager,
    private readonly terrainHeight: (x: number, z: number) => number,
  ) {
    const count = mesh.totalEnemies;
    this.count = count;

    this.state = new Uint8Array(count);
    this.prevState = new Uint8Array(count);
    this.animProgress = new Float32Array(count);
    this.prevAnimProgress = new Float32Array(count);
    this.startTime = new Float32Array(count);
    this.isTransitioning = new Uint8Array(count);
    this.transitionProgress = new Float32Array(count);
    this.attackSoundPlayed = new Uint8Array(count);
    this.aiActiveFlag = new Uint8Array(count);
    this.updatedFrame = new Uint32Array(count);

    const aggroSq = AI_CONFIG.aggroRadius * AI_CONFIG.aggroRadius;
    let maxAttackRangeSq = 0;
    const typeCount = this.baked.rigs.length;
    this.attackRangeSq = new Float32Array(typeCount);
    for (let t = 0; t < typeCount; t++) {
      const range = Math.max(
        AI_CONFIG.minAttackRange,
        this.baked.rigs[t].def.attackRange,
      );
      const rangeSq = range * range;
      this.attackRangeSq[t] = rangeSq;
      if (rangeSq > maxAttackRangeSq) maxAttackRangeSq = rangeSq;
    }
    this.wakeRadiusSq = Math.max(aggroSq, maxAttackRangeSq);

    const blendCapacity = Math.max(
      1,
      Math.min(count, this.mesh.maxCrossfadeCandidates),
    );
    this.blendCandidatesIdx = new Int32Array(blendCapacity);
    this.blendCandidatesDistSq = new Float32Array(blendCapacity);
    this.blendOrder = new Int32Array(blendCapacity);
    this.activeChunks = new Int32Array(mesh.chunks.chunkCount);
    this.sepChunks = new Int32Array(mesh.chunks.chunkCount);
    this.sepChunkStamp = new Uint32Array(mesh.chunks.chunkCount);
    this.sepNext = new Int32Array(count);

    const initialStateKey = AI_CONFIG.initialState;
    const initialStateIdx = ANIM_STATE_INDEX[initialStateKey];
    const phaseStep = ANIMATION_CONFIG.phaseDesyncStep;
    const minPlayDur = ANIMATION_CONFIG.minPlaybackDurationSec;

    for (let i = 0; i < count; i++) {
      this.state[i] = initialStateIdx;
      this.prevState[i] = initialStateIdx;
      const phase = (i * phaseStep) % 1;
      this.animProgress[i] = phase;
      this.prevAnimProgress[i] = phase;

      const typeIdx = this.mesh.enemyType[i];
      const clip = this.baked.rigs[typeIdx].clips[initialStateKey];
      const startedAt = -phase * Math.max(clip.duration, minPlayDur);
      this.startTime[i] = startedAt;

      this.mesh.writeInstanceAnim(
        i,
        -1,
        startedAt,
        typeIdx * ANIM_STATE_COUNT + initialStateIdx,
        this.mesh.texLayer[i],
      );
      const y = this.terrainHeight(
        this.mesh.posX[i],
        this.mesh.posZ[i],
      );
      if (y !== this.mesh.posY[i]) {
        this.mesh.posY[i] = y;
        this.mesh.markTransformDirty(i);
      }

      this.aiActiveFlag[i] = 0;
    }
  }

  private computeGpuAnimProgress(
    i: number,
    elapsed: number,
    clip: { duration: number; loop: boolean; frameCount: number; frameOffset: number },
  ): number {
    const raw =
      (elapsed - this.startTime[i]) /
      Math.max(clip.duration, ANIMATION_CONFIG.minPlaybackDurationSec);
    if (clip.loop) {
      const frac = raw - Math.floor(raw);
      return frac < 0 ? frac + 1 : frac;
    }
    return raw < 0 ? 0 : raw > 1 ? 1 : raw;
  }

  private buildSeparationGrid(
    activeChunkCount: number,
    sepRadius: number,
    invSepCell: number,
    frameId: number,
  ): void {
    const chunks = this.mesh.chunks;
    const posX = this.mesh.posX;
    const posZ = this.mesh.posZ;
    const cols = chunks.cols;
    const chunkSpan = Math.max(1, Math.ceil(sepRadius / chunks.chunkSize));
    let sepChunkCount = 0;

    for (let a = 0; a < activeChunkCount; a++) {
      const c = this.activeChunks[a];
      const cx = c % cols;
      const cz = (c / cols) | 0;
      const minNx = Math.max(0, cx - chunkSpan);
      const maxNx = Math.min(cols - 1, cx + chunkSpan);
      const minNz = Math.max(0, cz - chunkSpan);
      const maxNz = Math.min(cols - 1, cz + chunkSpan);
      for (let nz = minNz; nz <= maxNz; nz++) {
        const rowOffset = nz * cols;
        for (let nx = minNx; nx <= maxNx; nx++) {
          const nc = rowOffset + nx;
          if (
            chunks.chunkHead[nc] === -1 ||
            this.sepChunkStamp[nc] === frameId
          ) {
            continue;
          }
          this.sepChunkStamp[nc] = frameId;
          this.sepChunks[sepChunkCount++] = nc;
        }
      }
    }

    this.sepHead.fill(-1);
    for (let s = 0; s < sepChunkCount; s++) {
      let p = chunks.chunkHead[this.sepChunks[s]];
      while (p >= 0) {
        const cellX = Math.floor(posX[p] * invSepCell);
        const cellZ = Math.floor(posZ[p] * invSepCell);
        const bucket =
          (Math.imul(cellX, AI_CONFIG.separationHashPrimeX) ^
            Math.imul(cellZ, AI_CONFIG.separationHashPrimeZ)) &
          SEP_HASH_MASK;
        this.sepNext[p] = this.sepHead[bucket];
        this.sepHead[bucket] = p;
        p = chunks.nextInChunk[p];
      }
    }
  }

  public update(dt: number, playerPos: THREE.Vector3): void {
    const safeDt = Math.min(dt, ANIMATION_CONFIG.maxFrameDt);
    const px = playerPos.x;
    const py = playerPos.y - PLAYER_CONFIG.eyeHeight;
    const pz = playerPos.z;

    const aiCfg = AI_CONFIG;
    const aggroSq = aiCfg.aggroRadius * aiCfg.aggroRadius;
    const deaggroSq = aiCfg.deaggroRadius * aiCfg.deaggroRadius;
    const crossfadeDur = Math.max(
      ANIMATION_CONFIG.minCrossfadeDurationSec,
      ANIMATION_CONFIG.crossfadeDuration,
    );
    const turnStep = aiCfg.turnSpeed * safeDt;
    const elapsed = this.mesh.elapsed;

    const posX = this.mesh.posX;
    const posY = this.mesh.posY;
    const posZ = this.mesh.posZ;
    const rotY = this.mesh.rotY;
    const enemyType = this.mesh.enemyType;
    const texLayer = this.mesh.texLayer;
    const currentLod = this.mesh.currentLod;
    const rigs = this.baked.rigs;

    this.mesh.poseBlender.beginFrame();

    let candidateCount = 0;

    const chunks = this.mesh.chunks;
    this.frameCounter = (this.frameCounter + 1) >>> 0;
    if (this.frameCounter === 0) {
      this.updatedFrame.fill(0);
      this.sepChunkStamp.fill(0);
      this.frameCounter = 1;
    }
    const frameId = this.frameCounter;

    let activeChunkCount = 0;
    for (let c = 0; c < chunks.chunkCount; c++) {
      if (chunks.chunkHead[c] === -1) continue;
      if (
        chunks.chunkAiActiveCount[c] === 0 &&
        chunks.distSqToChunk(c, px, pz) > this.wakeRadiusSq
      ) {
        continue;
      }
      this.activeChunks[activeChunkCount++] = c;
    }

    if (activeChunkCount === 0) {
      this.mesh.poseBlender.endFrame();
      return;
    }

    const sepRadius = aiCfg.separationRadius;
    const sepRadiusSq = sepRadius * sepRadius;
    const invSepCell = 1 / sepRadius;
    const maxSepStep = aiCfg.separationSpeed * safeDt;
    const maxSepChecks = aiCfg.maxSeparationChecks;
    let sepGridBuilt = false;

    for (let a = 0; a < activeChunkCount; a++) {
      const c = this.activeChunks[a];
      let i = chunks.chunkHead[c];
      while (i >= 0) {
        const next = chunks.nextInChunk[i];
        if (this.updatedFrame[i] === frameId) {
          i = next;
          continue;
        }
        this.updatedFrame[i] = frameId;

        const dx = px - posX[i];
        const dy = py - posY[i];
        const dz = pz - posZ[i];
        const horizDistSq = dx * dx + dz * dz;
        const distSq = horizDistSq + dy * dy;

        const curState = this.state[i];
        const typeIdx = enemyType[i];
        const attackRangeSq = this.attackRangeSq[typeIdx];
        const rig = rigs[typeIdx];
        const clip = rig.clips[ENEMY_ANIM_STATES[curState]];

        if (curState === STATE_ATTACK && clip.duration > 0) {
          this.animProgress[i] += safeDt / clip.duration;
          if (clip.loop) {
            this.animProgress[i] %= 1;
          } else if (this.animProgress[i] > 1) {
            this.animProgress[i] = 1;
          }
        }

        // --- 2. State transition logic ---
        let nextState = curState;
        let restartAttack = false;
        let moved = false;

        if (curState === STATE_DANCE) {
          if (distSq <= attackRangeSq) {
            nextState = STATE_ATTACK;
          } else if (distSq <= aggroSq) {
            nextState = STATE_CHASE;
          }
        } else if (curState === STATE_CHASE) {
          if (distSq > deaggroSq) {
            nextState = STATE_DANCE;
          } else if (distSq <= attackRangeSq) {
            nextState = STATE_ATTACK;
          } else if (horizDistSq > aiCfg.minTurnDistSq) {
            const targetYaw = Math.atan2(dx, dz);
            const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
            if (newYaw !== rotY[i]) {
              rotY[i] = newYaw;
              this.mesh.markTransformDirty(i);
            }

            const invDist = 1 / Math.sqrt(horizDistSq);
            posX[i] += dx * invDist * aiCfg.chaseSpeed * safeDt;
            posZ[i] += dz * invDist * aiCfg.chaseSpeed * safeDt;
            moved = true;
          }
        } else {
          if (horizDistSq > aiCfg.minTurnDistSq) {
            const targetYaw = Math.atan2(dx, dz);
            const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
            if (newYaw !== rotY[i]) {
              rotY[i] = newYaw;
              this.mesh.markTransformDirty(i);
            }
          }

          if (
            this.attackSoundPlayed[i] === 0 &&
            this.animProgress[i] >= aiCfg.attackSoundProgress
          ) {
            this.attackSoundPlayed[i] = 1;
            this.audio.playAttack(rigs[typeIdx].def.id);
          }

          if (this.animProgress[i] >= aiCfg.attackCompleteThreshold) {
            if (distSq <= attackRangeSq) {
              restartAttack = true;
            } else if (distSq > deaggroSq) {
              nextState = STATE_DANCE;
            } else {
              nextState = STATE_CHASE;
            }
          }
        }

        const canTransition =
          this.isTransitioning[i] === 0 ||
          !this.mesh.supportsCrossfade(currentLod[i]);
        const changed = canTransition && (nextState !== curState || restartAttack);

        if (changed) {
          const outgoingProgress =
            curState === STATE_ATTACK
              ? this.animProgress[i]
              : this.computeGpuAnimProgress(i, elapsed, clip);
          this.prevState[i] = curState;
          this.prevAnimProgress[i] = outgoingProgress;
          this.state[i] = nextState;
          this.animProgress[i] = 0;
          this.startTime[i] = elapsed;
          this.isTransitioning[i] = 1;
          this.transitionProgress[i] = 0;
          if (nextState === STATE_ATTACK) {
            this.attackSoundPlayed[i] = 0;
          }
        }

        let needWrite = changed;
        const dynamicRow = -1;
        let queuedForBlend = false;

        if (this.isTransitioning[i] === 1) {
          needWrite = true;

          if (this.transitionProgress[i] > 0) {
            const prevClip = rig.clips[ENEMY_ANIM_STATES[this.prevState[i]]];
            if (prevClip.duration > 0) {
              this.prevAnimProgress[i] += safeDt / prevClip.duration;
            }
            if (prevClip.loop) {
              this.prevAnimProgress[i] %= 1;
            } else if (this.prevAnimProgress[i] > 1) {
              this.prevAnimProgress[i] = 1;
            }
          }

          this.transitionProgress[i] += safeDt / crossfadeDur;

          if (this.transitionProgress[i] >= 1) {
            this.transitionProgress[i] = 1;
            this.isTransitioning[i] = 0;
            needWrite = true;
          } else if (!this.mesh.supportsCrossfade(currentLod[i])) {
            this.isTransitioning[i] = 0;
            this.transitionProgress[i] = 1;
            needWrite = true;
          } else if (candidateCount < this.blendCandidatesIdx.length) {
            this.blendCandidatesIdx[candidateCount] = i;
            this.blendCandidatesDistSq[candidateCount] = distSq;
            candidateCount++;
            queuedForBlend = true;
          } else {
            this.isTransitioning[i] = 0;
            this.transitionProgress[i] = 1;
            needWrite = true;
          }
        }

        if (!queuedForBlend && needWrite) {
          this.mesh.writeInstanceAnim(
            i,
            dynamicRow,
            this.startTime[i],
            typeIdx * ANIM_STATE_COUNT + this.state[i],
            texLayer[i],
          );
        }

        const newAiActive = this.state[i] !== STATE_DANCE || this.isTransitioning[i] === 1;
        const oldAiActive = this.aiActiveFlag[i] === 1;
        if (newAiActive !== oldAiActive) {
          this.aiActiveFlag[i] = newAiActive ? 1 : 0;
          chunks.setAiActive(i, newAiActive ? 1 : -1);
        }
        const postState = this.state[i];
        if (postState === STATE_CHASE || postState === STATE_ATTACK) {
          if (!sepGridBuilt) {
            this.buildSeparationGrid(activeChunkCount, sepRadius, invSepCell, frameId);
            sepGridBuilt = true;
          }
          let repX = 0;
          let repZ = 0;
          const ex = posX[i];
          const ez = posZ[i];
          const cellX = Math.floor(ex * invSepCell);
          const cellZ = Math.floor(ez * invSepCell);
          let checks = 0;

          for (let ox = -1; ox <= 1 && checks < maxSepChecks; ox++) {
            for (let oz = -1; oz <= 1 && checks < maxSepChecks; oz++) {
              const bucket =
                (Math.imul(cellX + ox, aiCfg.separationHashPrimeX) ^
                  Math.imul(cellZ + oz, aiCfg.separationHashPrimeZ)) &
                SEP_HASH_MASK;
              let peer = this.sepHead[bucket];
              while (peer >= 0 && checks < maxSepChecks) {
                if (peer !== i) {
                  checks++;
                  const sdx = ex - posX[peer];
                  const sdz = ez - posZ[peer];
                  const sdSq = sdx * sdx + sdz * sdz;
                  if (sdSq < sepRadiusSq) {
                    if (sdSq > aiCfg.minSeparationDistSq) {
                      const sd = Math.sqrt(sdSq);
                      const push = (sepRadius - sd) / sepRadius;
                      repX += (sdx / sd) * push;
                      repZ += (sdz / sd) * push;
                    } else {
                      const angle = i * aiCfg.separationFallbackGoldenAngle;
                      repX += Math.cos(angle);
                      repZ += Math.sin(angle);
                    }
                  }
                }
                peer = this.sepNext[peer];
              }
            }
          }

          if (repX !== 0 || repZ !== 0) {
            const repLen = Math.sqrt(repX * repX + repZ * repZ);
            const scale = (Math.min(1, repLen) * maxSepStep) / repLen;
            posX[i] = ex + repX * scale;
            posZ[i] = ez + repZ * scale;
            moved = true;
          }
        }

        if (moved) {
          posY[i] = this.terrainHeight(posX[i], posZ[i]);
          this.mesh.markTransformDirty(i);
          const prevChunk = chunks.enemyChunk[i];
          const newChunk = chunks.move(
            i,
            posX[i],
            posZ[i],
            this.aiActiveFlag[i] === 1,
            currentLod[i] < this.mesh.bgLod,
          );
          if (newChunk !== prevChunk && currentLod[i] === this.mesh.bgLod) {
            this.mesh.syncBgChunkVisibility(i, newChunk);
          }
        }

        i = next;
      }
    }

    // --- 4. Process crossfade candidates (sorted by distance, nearest first) ---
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

      for (let k = 0; k < blendLimit; k++) {
        const idx = this.blendCandidatesIdx[this.blendOrder[k]];
        const curState = this.state[idx];
        const typeIdx = this.mesh.enemyType[idx];
        const rig = rigs[typeIdx];
        const clip = rig.clips[ENEMY_ANIM_STATES[curState]];
        const prevClip = rig.clips[ENEMY_ANIM_STATES[this.prevState[idx]]];

        const progressIn =
          curState !== STATE_ATTACK
            ? this.computeGpuAnimProgress(idx, elapsed, clip)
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
            typeIdx * ANIM_STATE_COUNT + curState,
            this.mesh.texLayer[idx],
          );
        } else {
          // Protective fallback: pool exhausted, hard-cut
          this.isTransitioning[idx] = 0;
          this.transitionProgress[idx] = 1;
          if (curState === STATE_DANCE && this.aiActiveFlag[idx] === 1) {
            this.aiActiveFlag[idx] = 0;
            chunks.setAiActive(idx, -1);
          }
          this.mesh.writeInstanceAnim(
            idx,
            -1,
            this.startTime[idx],
            typeIdx * ANIM_STATE_COUNT + curState,
            this.mesh.texLayer[idx],
          );
        }
      }

      // Overflow: hard-cut the remaining candidates (they skip the blend entirely)
      for (let k = blendLimit; k < candidateCount; k++) {
        const idx = this.blendCandidatesIdx[this.blendOrder[k]];
        const typeIdx = this.mesh.enemyType[idx];
        this.isTransitioning[idx] = 0;
        this.transitionProgress[idx] = 1;
        if (this.state[idx] === STATE_DANCE && this.aiActiveFlag[idx] === 1) {
          this.aiActiveFlag[idx] = 0;
          chunks.setAiActive(idx, -1);
        }
        this.mesh.writeInstanceAnim(
          idx,
          -1,
          this.startTime[idx],
          typeIdx * ANIM_STATE_COUNT + this.state[idx],
          this.mesh.texLayer[idx],
        );
      }
    }

    this.mesh.poseBlender.endFrame();
  }
}
