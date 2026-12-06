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
  private readonly meleeEligibleByType: Uint8Array;
  private readonly wakeRadius: number;
  private readonly wakeRadiusSq: number;
  private readonly aiActiveFlag: Uint8Array;
  private readonly engaged: Uint8Array;
  private readonly updatedFrame: Uint32Array;
  private frameCounter = 0;

  /** Tactical surround ring slots around the player (3 rings × 16 slots = 48). */
  private readonly ringCount: number;
  private readonly slotsPerRing: number;
  private readonly totalRingSlots: number;
  private readonly ringReleaseDistSq: Float32Array;
  private readonly slotOffsetX: Float32Array;
  private readonly slotOffsetZ: Float32Array;
  private readonly slotRing: Uint8Array;
  private readonly slotOwner: Int32Array;
  private readonly assignedRingSlot: Int16Array;
  private occupiedRingSlots = 0;

  /** Zero-GC preallocated buffers for crossfade candidate sorting, chunks, and separation. */
  private readonly blendCandidatesIdx: Int32Array;
  private readonly blendCandidatesDistSq: Float32Array;
  private readonly blendOrder: Int32Array;
  private readonly activeChunks: Int32Array;
  private readonly activeChunkStamp: Uint32Array;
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
    this.engaged = new Uint8Array(count);
    this.updatedFrame = new Uint32Array(count);

    const ringCfg = AI_CONFIG.surroundRings;
    this.ringCount = ringCfg.radii.length;
    this.slotsPerRing = ringCfg.slotsPerRing;
    this.totalRingSlots = this.ringCount * this.slotsPerRing;
    this.ringReleaseDistSq = new Float32Array(this.ringCount);
    this.slotOffsetX = new Float32Array(this.totalRingSlots);
    this.slotOffsetZ = new Float32Array(this.totalRingSlots);
    this.slotRing = new Uint8Array(this.totalRingSlots);
    this.slotOwner = new Int32Array(this.totalRingSlots);
    this.slotOwner.fill(-1);
    this.assignedRingSlot = new Int16Array(count);
    this.assignedRingSlot.fill(-1);

    const sectorAngle = TWO_PI / this.slotsPerRing;
    for (let r = 0; r < this.ringCount; r++) {
      const radius = ringCfg.radii[r];
      const rel = radius + ringCfg.ringReleaseMargin;
      this.ringReleaseDistSq[r] = rel * rel;
      const angleOffset = (r & 1) * ringCfg.ringAngleStagger * sectorAngle;
      for (let s = 0; s < this.slotsPerRing; s++) {
        const idx = r * this.slotsPerRing + s;
        const angle = s * sectorAngle + angleOffset;
        this.slotOffsetX[idx] = Math.sin(angle) * radius;
        this.slotOffsetZ[idx] = Math.cos(angle) * radius;
        this.slotRing[idx] = r;
      }
    }

    const aggroSq = AI_CONFIG.aggroRadius * AI_CONFIG.aggroRadius;
    let maxAttackRangeSq = 0;
    const typeCount = this.baked.rigs.length;
    this.attackRangeSq = new Float32Array(typeCount);
    this.meleeEligibleByType = new Uint8Array(typeCount);
    for (let t = 0; t < typeCount; t++) {
      const range = Math.max(
        AI_CONFIG.minAttackRange,
        this.baked.rigs[t].def.attackRange,
      );
      const rangeSq = range * range;
      this.attackRangeSq[t] = rangeSq;
      this.meleeEligibleByType[t] =
        range <= ringCfg.maxMeleeRangeForSlots ? 1 : 0;
      if (rangeSq > maxAttackRangeSq) maxAttackRangeSq = rangeSq;
    }
    this.wakeRadiusSq = Math.max(aggroSq, maxAttackRangeSq);
    this.wakeRadius = Math.sqrt(this.wakeRadiusSq);

    const blendCapacity = Math.max(
      1,
      Math.min(count, this.mesh.maxCrossfadeCandidates),
    );
    this.blendCandidatesIdx = new Int32Array(blendCapacity);
    this.blendCandidatesDistSq = new Float32Array(blendCapacity);
    this.blendOrder = new Int32Array(blendCapacity);
    this.activeChunks = new Int32Array(mesh.chunks.chunkCount);
    this.activeChunkStamp = new Uint32Array(mesh.chunks.chunkCount);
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
      const y = this.terrainHeight(this.mesh.posX[i], this.mesh.posZ[i]);
      if (y !== this.mesh.posY[i]) {
        this.mesh.posY[i] = y;
        this.mesh.markTransformDirty(i);
      }

      this.aiActiveFlag[i] = 0;
    }
  }

  /** Normalized occupancy (0..1) of the 3 melee surround rings around the player. */
  public get ringOccupancy(): number {
    return this.totalRingSlots > 0
      ? this.occupiedRingSlots / this.totalRingSlots
      : 0;
  }

  private releaseRingSlot(enemyId: number): void {
    const slot = this.assignedRingSlot[enemyId];
    if (slot >= 0) {
      this.slotOwner[slot] = -1;
      this.assignedRingSlot[enemyId] = -1;
      this.occupiedRingSlots--;
    }
  }

  private claimOrUpgradeRingSlot(
    enemyId: number,
    ex: number,
    ez: number,
    px: number,
    pz: number,
  ): number {
    const curSlot = this.assignedRingSlot[enemyId];
    const maxSearchRing =
      curSlot >= 0 ? this.slotRing[curSlot] : this.ringCount;
    if (maxSearchRing === 0) return curSlot;

    const slotsPerRing = this.slotsPerRing;
    for (let r = 0; r < maxSearchRing; r++) {
      const base = r * slotsPerRing;
      let bestSlot = -1;
      let bestDistSq = Infinity;
      for (let s = 0; s < slotsPerRing; s++) {
        const slotIdx = base + s;
        if (this.slotOwner[slotIdx] !== -1) continue;
        const sdx = px + this.slotOffsetX[slotIdx] - ex;
        const sdz = pz + this.slotOffsetZ[slotIdx] - ez;
        const dSq = sdx * sdx + sdz * sdz;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestSlot = slotIdx;
        }
      }
      if (bestSlot >= 0) {
        if (curSlot >= 0) {
          this.slotOwner[curSlot] = -1;
        } else {
          this.occupiedRingSlots++;
        }
        this.slotOwner[bestSlot] = enemyId;
        this.assignedRingSlot[enemyId] = bestSlot;
        return bestSlot;
      }
    }

    return curSlot;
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
    const ringCfg = aiCfg.surroundRings;
    const aggroSq = aiCfg.aggroRadius * aiCfg.aggroRadius;
    const deaggroSq = aiCfg.deaggroRadius * aiCfg.deaggroRadius;
    const slotClaimSq = ringCfg.slotClaimRadius * ringCfg.slotClaimRadius;
    const ring0AttackSq =
      ringCfg.ring0AttackArrivalRadius * ringCfg.ring0AttackArrivalRadius;
    const slotArrivalSq = ringCfg.slotArrivalRadius * ringCfg.slotArrivalRadius;
    const slotLeaveSq = ringCfg.slotLeaveRadius * ringCfg.slotLeaveRadius;
    const flankAlignCos = ringCfg.flankAlignCos;
    const ring0DetourBase = ringCfg.radii[0] + ringCfg.flankDetourClearance;
    const overflowHoldR = ringCfg.overflowHoldRadius;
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
      this.activeChunkStamp.fill(0);
      this.sepChunkStamp.fill(0);
      this.frameCounter = 1;
    }
    const frameId = this.frameCounter;

    let activeChunkCount = 0;
    for (let k = 0; k < chunks.activeAiChunkCount; k++) {
      const c = chunks.activeAiChunks[k];
      if (chunks.chunkHead[c] === -1 || this.activeChunkStamp[c] === frameId) {
        continue;
      }
      this.activeChunkStamp[c] = frameId;
      this.activeChunks[activeChunkCount++] = c;
    }

    const cols = chunks.cols;
    const chunkSize = chunks.chunkSize;
    const origin = chunks.origin;
    const wakeR = this.wakeRadius;
    const minWx = Math.max(0, Math.floor((px - wakeR - origin) / chunkSize));
    const maxWx = Math.min(cols - 1, Math.floor((px + wakeR - origin) / chunkSize));
    const minWz = Math.max(0, Math.floor((pz - wakeR - origin) / chunkSize));
    const maxWz = Math.min(cols - 1, Math.floor((pz + wakeR - origin) / chunkSize));
    for (let cz = minWz; cz <= maxWz; cz++) {
      const rowOffset = cz * cols;
      for (let cx = minWx; cx <= maxWx; cx++) {
        const c = rowOffset + cx;
        if (chunks.chunkHead[c] === -1 || this.activeChunkStamp[c] === frameId) {
          continue;
        }
        if (chunks.distSqToChunk(c, px, pz) <= this.wakeRadiusSq) {
          this.activeChunkStamp[c] = frameId;
          this.activeChunks[activeChunkCount++] = c;
        }
      }
    }

    if (activeChunkCount === 0) {
      this.mesh.poseBlender.endFrame();
      return;
    }

    const sepRadius = aiCfg.separationRadius;
    const sepRadiusSq = sepRadius * sepRadius;
    const slotSepRadiusSq =
      ringCfg.slotSeparationRadius * ringCfg.slotSeparationRadius;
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

        const ex = posX[i];
        const ez = posZ[i];
        const dx = px - ex;
        const dy = py - posY[i];
        const dz = pz - ez;
        const horizDistSq = dx * dx + dz * dz;
        const distSq = horizDistSq + dy * dy;

        const curState = this.state[i];
        const typeIdx = enemyType[i];
        const attackRangeSq = this.attackRangeSq[typeIdx];
        const isMelee = this.meleeEligibleByType[typeIdx] === 1;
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

        // --- Ring slot management for melee units ---
        let mySlot = this.assignedRingSlot[i];
        if (distSq > deaggroSq) {
          this.engaged[i] = 0;
          if (mySlot >= 0) {
            this.releaseRingSlot(i);
            mySlot = -1;
          }
        } else if (distSq <= attackRangeSq || distSq <= aggroSq) {
          this.engaged[i] = 1;
        }

        if (this.engaged[i] === 1 && isMelee) {
          if (
            mySlot >= 0 &&
            distSq > this.ringReleaseDistSq[this.slotRing[mySlot]]
          ) {
            this.releaseRingSlot(i);
            mySlot = -1;
          }
          if (distSq <= slotClaimSq) {
            mySlot = this.claimOrUpgradeRingSlot(i, ex, ez, px, pz);
          }
        } else if (mySlot >= 0) {
          this.releaseRingSlot(i);
          mySlot = -1;
        }
        // --- Resolve movement steering target + flanking detour ---
        let steerDx = dx;
        let steerDz = dz;
        let steerDistSq = horizDistSq;
        let isFlanking = false;
        let isWaitingHold = false;
        let slotDistSq = horizDistSq;
        let myRing = -1;

        if (mySlot >= 0) {
          myRing = this.slotRing[mySlot];
          const sx = this.slotOffsetX[mySlot];
          const sz = this.slotOffsetZ[mySlot];
          const sdx = px + sx - ex;
          const sdz = pz + sz - ez;
          slotDistSq = sdx * sdx + sdz * sdz;
          steerDx = sdx;
          steerDz = sdz;
          steerDistSq = slotDistSq;
          isWaitingHold = myRing > 0;

          const slotR = ringCfg.radii[myRing];
          const horizDist = Math.sqrt(horizDistSq);
          if (horizDist > 0.25 && slotR > 0) {
            const invH = 1 / horizDist;
            const ux = -dx * invH;
            const uz = -dz * invH;
            const align = (ux * sx + uz * sz) / slotR;
            if (align < flankAlignCos) {
              isFlanking = true;
              const cross = ux * sz - uz * sx;
              const side = cross > 1e-4 ? 1 : cross < -1e-4 ? -1 : (i & 1 ? 1 : -1);
              const rotUx = (ux - uz * side) * Math.SQRT1_2;
              const rotUz = (ux * side + uz) * Math.SQRT1_2;
              const detourR = Math.max(
                slotR + 0.5,
                Math.min(horizDist, ring0DetourBase),
              );
              steerDx = px + rotUx * detourR - ex;
              steerDz = pz + rotUz * detourR - ez;
              steerDistSq = steerDx * steerDx + steerDz * steerDz;
            }
          }

          if (
            !isFlanking &&
            myRing === 0 &&
            slotDistSq <= slotArrivalSq &&
            distSq > attackRangeSq
          ) {
            steerDx = dx;
            steerDz = dz;
            steerDistSq = horizDistSq;
          }
        } else if (isMelee && this.engaged[i] === 1 && distSq <= slotClaimSq) {
          // Overflow unit when all 48 slots are occupied: hold at outer perimeter
          if (horizDistSq > aiCfg.minTurnDistSq) {
            const invH = 1 / Math.sqrt(horizDistSq);
            const holdX = px - dx * invH * overflowHoldR;
            const holdZ = pz - dz * invH * overflowHoldR;
            steerDx = holdX - ex;
            steerDz = holdZ - ez;
            steerDistSq = steerDx * steerDx + steerDz * steerDz;
          } else {
            steerDx = 0;
            steerDz = 0;
            steerDistSq = 0;
          }
          isWaitingHold = true;
        }

        // Only allow Ring 0 attackers (once near their Ring 0 slot) or ranged units to enter STATE_ATTACK
        let canAttack = false;
        if (!isMelee) {
          canAttack = distSq <= attackRangeSq;
        } else if (myRing === 0) {
          canAttack =
            !isFlanking &&
            slotDistSq <= ring0AttackSq &&
            distSq <= attackRangeSq;
        }

        // --- State transition logic ---
        let nextState = curState;
        let restartAttack = false;
        let moved = false;

        if (curState === STATE_DANCE) {
          if (canAttack) {
            nextState = STATE_ATTACK;
          } else if (this.engaged[i] === 1) {
            if (!isWaitingHold || isFlanking || steerDistSq > slotLeaveSq) {
              nextState = STATE_CHASE;
            } else if (horizDistSq > aiCfg.minTurnDistSq) {
              const targetYaw = Math.atan2(dx, dz);
              const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
              if (newYaw !== rotY[i]) {
                rotY[i] = newYaw;
                this.mesh.markTransformDirty(i);
              }
            }
          }
        } else if (curState === STATE_CHASE) {
          if (this.engaged[i] === 0) {
            nextState = STATE_DANCE;
          } else if (canAttack) {
            nextState = STATE_ATTACK;
          } else if (isWaitingHold && !isFlanking && steerDistSq <= slotArrivalSq) {
            nextState = STATE_DANCE;
            if (horizDistSq > aiCfg.minTurnDistSq) {
              const targetYaw = Math.atan2(dx, dz);
              const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
              if (newYaw !== rotY[i]) {
                rotY[i] = newYaw;
                this.mesh.markTransformDirty(i);
              }
            }
          } else if (steerDistSq > aiCfg.minTurnDistSq) {
            const targetYaw = Math.atan2(steerDx, steerDz);
            const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
            if (newYaw !== rotY[i]) {
              rotY[i] = newYaw;
              this.mesh.markTransformDirty(i);
            }

            const steerDist = Math.sqrt(steerDistSq);
            const step = Math.min(steerDist, aiCfg.chaseSpeed * safeDt);
            const invDist = 1 / steerDist;
            posX[i] = ex + steerDx * invDist * step;
            posZ[i] = ez + steerDz * invDist * step;
            moved = true;
          } else if (horizDistSq > aiCfg.minTurnDistSq) {
            const targetYaw = Math.atan2(dx, dz);
            const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
            if (newYaw !== rotY[i]) {
              rotY[i] = newYaw;
              this.mesh.markTransformDirty(i);
            }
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
            if (canAttack) {
              restartAttack = true;
            } else if (this.engaged[i] === 0) {
              nextState = STATE_DANCE;
            } else if (isWaitingHold && !isFlanking && steerDistSq <= slotArrivalSq) {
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

        const newAiActive =
          this.engaged[i] === 1 || this.isTransitioning[i] === 1;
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
          const mySepSq = mySlot >= 0 ? slotSepRadiusSq : sepRadiusSq;
          const mySep =
            mySlot >= 0 ? ringCfg.slotSeparationRadius : sepRadius;
          let repX = 0;
          let repZ = 0;
          const curX = posX[i];
          const curZ = posZ[i];
          const cellX = Math.floor(curX * invSepCell);
          const cellZ = Math.floor(curZ * invSepCell);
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
                  const sdx = curX - posX[peer];
                  const sdz = curZ - posZ[peer];
                  const sdSq = sdx * sdx + sdz * sdz;
                  if (sdSq < mySepSq) {
                    if (sdSq > aiCfg.minSeparationDistSq) {
                      const sd = Math.sqrt(sdSq);
                      const push = (mySep - sd) / mySep;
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
            posX[i] = curX + repX * scale;
            posZ[i] = curZ + repZ * scale;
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

    // --- Process crossfade candidates (sorted by distance, nearest first) ---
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
          if (this.engaged[idx] === 0 && this.aiActiveFlag[idx] === 1) {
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
        if (this.engaged[idx] === 0 && this.aiActiveFlag[idx] === 1) {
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
