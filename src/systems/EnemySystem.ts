import type * as THREE from "three";
import { AI_CONFIG } from "../config/aiConfig";
import { ANIMATION_CONFIG } from "../config/animationConfig";
import { PLAYER_CONFIG } from "../config/controlsConfig";
import {
  ANIM_STATE_INDEX,
  type EnemyDef,
  type EnemyId,
} from "../config/enemiesConfig";
import type { AudioPoolManager } from "../core/audio";
import {
  createSurroundSteeringResult,
  SpatialHashSeparation,
  SurroundRingAllocator,
} from "../core/crowd-ai";
import type { SkinnedBatchedMeshLod } from "../core/lod";
import { SkinnedAnimationController } from "../core/playback";
import type { CombinedBakedAnimations } from "../core/skinning";

const STATE_DANCE = ANIM_STATE_INDEX.dance;
const STATE_CHASE = ANIM_STATE_INDEX.chase;
const STATE_ATTACK = ANIM_STATE_INDEX.attack;
const TWO_PI = Math.PI * 2;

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
  private readonly anim: SkinnedAnimationController;
  private readonly rings: SurroundRingAllocator;
  private readonly separation: SpatialHashSeparation;
  private readonly attackSoundPlayed: Uint8Array;
  private readonly attackRangeSq: Float32Array;
  private readonly meleeEligibleByType: Uint8Array;
  private readonly enemyIds: EnemyId[];
  private readonly wakeRadius: number;
  private readonly wakeRadiusSq: number;
  private readonly aiActiveFlag: Uint8Array;
  private readonly engaged: Uint8Array;
  private readonly updatedFrame: Uint32Array;
  private frameCounter = 0;

  private readonly activeChunks: Int32Array;
  private readonly activeChunkStamp: Uint32Array;
  private readonly sepChunks: Int32Array;
  private readonly sepChunkStamp: Uint32Array;
  private readonly _steer = createSurroundSteeringResult();

  constructor(
    private readonly mesh: SkinnedBatchedMeshLod,
    baked: CombinedBakedAnimations,
    private readonly audio: AudioPoolManager<EnemyId>,
    private readonly terrainHeight: (x: number, z: number) => number,
    enemyDefs: readonly EnemyDef[],
  ) {
    const count = mesh.maxInstances;

    this.anim = new SkinnedAnimationController(mesh, baked, {
      crossfadeDuration: ANIMATION_CONFIG.crossfadeDuration,
      minCrossfadeDurationSec: ANIMATION_CONFIG.minCrossfadeDurationSec,
      minPlaybackDurationSec: ANIMATION_CONFIG.minPlaybackDurationSec,
      maxFrameDt: ANIMATION_CONFIG.maxFrameDt,
      phaseDesyncStep: ANIMATION_CONFIG.phaseDesyncStep,
    });

    const ringCfg = AI_CONFIG.surroundRings;
    this.rings = new SurroundRingAllocator({
      maxInstances: count,
      slotsPerRing: ringCfg.slotsPerRing,
      radii: ringCfg.radii,
      ringAngleStagger: ringCfg.ringAngleStagger,
      ringReleaseMargin: ringCfg.ringReleaseMargin,
      flankAlignCos: ringCfg.flankAlignCos,
      flankDetourClearance: ringCfg.flankDetourClearance,
      overflowHoldRadius: ringCfg.overflowHoldRadius,
      minTurnDistSq: AI_CONFIG.minTurnDistSq,
    });

    this.separation = new SpatialHashSeparation({
      maxInstances: count,
      cellSize: AI_CONFIG.separationRadius,
      hashSize: AI_CONFIG.separationHashSize,
      maxChecks: AI_CONFIG.maxSeparationChecks,
      minDistSq: AI_CONFIG.minSeparationDistSq,
      fallbackGoldenAngle: AI_CONFIG.separationFallbackGoldenAngle,
      hashPrimeX: AI_CONFIG.separationHashPrimeX,
      hashPrimeZ: AI_CONFIG.separationHashPrimeZ,
    });

    this.attackSoundPlayed = new Uint8Array(count);
    this.aiActiveFlag = new Uint8Array(count);
    this.engaged = new Uint8Array(count);
    this.updatedFrame = new Uint32Array(count);

    const aggroSq = AI_CONFIG.aggroRadius * AI_CONFIG.aggroRadius;
    let maxAttackRangeSq = 0;
    const typeCount = enemyDefs.length;
    this.attackRangeSq = new Float32Array(typeCount);
    this.meleeEligibleByType = new Uint8Array(typeCount);
    this.enemyIds = new Array<EnemyId>(typeCount);

    for (let t = 0; t < typeCount; t++) {
      this.enemyIds[t] = enemyDefs[t].id;
      const range = Math.max(
        AI_CONFIG.minAttackRange,
        enemyDefs[t].attackRange,
      );
      const rangeSq = range * range;
      this.attackRangeSq[t] = rangeSq;
      this.meleeEligibleByType[t] =
        range <= ringCfg.maxMeleeRangeForSlots ? 1 : 0;
      if (rangeSq > maxAttackRangeSq) maxAttackRangeSq = rangeSq;
    }
    this.wakeRadiusSq = Math.max(aggroSq, maxAttackRangeSq);
    this.wakeRadius = Math.sqrt(this.wakeRadiusSq);

    this.activeChunks = new Int32Array(mesh.chunks.chunkCount);
    this.activeChunkStamp = new Uint32Array(mesh.chunks.chunkCount);
    this.sepChunks = new Int32Array(mesh.chunks.chunkCount);
    this.sepChunkStamp = new Uint32Array(mesh.chunks.chunkCount);

    this.anim.initAllActive(ANIM_STATE_INDEX[AI_CONFIG.initialState], true);
    for (let i = 0; i < count; i++) {
      if (mesh.active[i] === 0) continue;
      const y = this.terrainHeight(mesh.posX[i], mesh.posZ[i]);
      if (y !== mesh.posY[i]) {
        mesh.posY[i] = y;
        mesh.markTransformDirty(i);
      }
    }
  }

  public get ringOccupancy(): number {
    return this.rings.occupancy;
  }

  private buildSeparationGrid(
    activeChunkCount: number,
    sepRadius: number,
    frameId: number,
  ): void {
    const chunks = this.mesh.chunks;
    const posX = this.mesh.posX;
    const posZ = this.mesh.posZ;
    const colsX = chunks.colsX;
    const colsZ = chunks.colsZ;
    const chunkSpan = Math.max(1, Math.ceil(sepRadius / chunks.chunkSize));
    let sepChunkCount = 0;

    for (let a = 0; a < activeChunkCount; a++) {
      const c = this.activeChunks[a];
      const cx = c % colsX;
      const cz = (c / colsX) | 0;
      const minNx = Math.max(0, cx - chunkSpan);
      const maxNx = Math.min(colsX - 1, cx + chunkSpan);
      const minNz = Math.max(0, cz - chunkSpan);
      const maxNz = Math.min(colsZ - 1, cz + chunkSpan);
      for (let nz = minNz; nz <= maxNz; nz++) {
        const rowOffset = nz * colsX;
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

    this.separation.beginBuild();
    for (let s = 0; s < sepChunkCount; s++) {
      let p = chunks.chunkHead[this.sepChunks[s]];
      while (p >= 0) {
        this.separation.insert(p, posX[p], posZ[p]);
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
    const turnStep = aiCfg.turnSpeed * safeDt;

    const posX = this.mesh.posX;
    const posY = this.mesh.posY;
    const posZ = this.mesh.posZ;
    const rotY = this.mesh.rotY;
    const typeIndex = this.mesh.typeIndex;

    this.anim.beginFrame();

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

    const colsX = chunks.colsX;
    const colsZ = chunks.colsZ;
    const chunkSize = chunks.chunkSize;
    const originX = chunks.originX;
    const originZ = chunks.originZ;
    const wakeR = this.wakeRadius;
    const minWx = Math.max(0, Math.floor((px - wakeR - originX) / chunkSize));
    const maxWx = Math.min(colsX - 1, Math.floor((px + wakeR - originX) / chunkSize));
    const minWz = Math.max(0, Math.floor((pz - wakeR - originZ) / chunkSize));
    const maxWz = Math.min(colsZ - 1, Math.floor((pz + wakeR - originZ) / chunkSize));
    for (let cz = minWz; cz <= maxWz; cz++) {
      const rowOffset = cz * colsX;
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
      this.anim.endFrame();
      return;
    }

    const sepRadius = aiCfg.separationRadius;
    const maxSepStep = aiCfg.separationSpeed * safeDt;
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

        const curState = this.anim.clipIndex[i];
        const typeIdx = typeIndex[i];
        const attackRangeSq = this.attackRangeSq[typeIdx];
        const isMelee = this.meleeEligibleByType[typeIdx] === 1;

        this.anim.stepClipProgress(i, safeDt);

        if (distSq > deaggroSq) {
          this.engaged[i] = 0;
          this.rings.release(i);
        } else if (distSq <= attackRangeSq || distSq <= aggroSq) {
          this.engaged[i] = 1;
        }

        if (this.engaged[i] === 1 && isMelee) {
          if (this.rings.shouldRelease(i, distSq)) {
            this.rings.release(i);
          }
          if (distSq <= slotClaimSq) {
            this.rings.claimOrUpgrade(i, ex, ez, px, pz);
          }
        } else {
          this.rings.release(i);
        }

        this.rings.computeSteering(
          i,
          ex,
          ez,
          px,
          pz,
          distSq,
          attackRangeSq,
          slotArrivalSq,
          isMelee && this.engaged[i] === 1 && distSq <= slotClaimSq,
          this._steer,
        );
        const {
          steerDx,
          steerDz,
          steerDistSq,
          slotDistSq,
          ring: myRing,
          isFlanking,
          isWaitingHold,
        } = this._steer;

        let canAttack = false;
        if (!isMelee) {
          canAttack = distSq <= attackRangeSq;
        } else if (myRing === 0) {
          canAttack =
            !isFlanking &&
            slotDistSq <= ring0AttackSq &&
            distSq <= attackRangeSq;
        }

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
          } else if (
            isWaitingHold &&
            !isFlanking &&
            steerDistSq <= slotArrivalSq
          ) {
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

          const attackProg = this.anim.animProgress[i];
          if (
            this.attackSoundPlayed[i] === 0 &&
            attackProg >= aiCfg.attackSoundProgress
          ) {
            this.attackSoundPlayed[i] = 1;
            this.audio.play(this.enemyIds[typeIdx]);
          }

          if (attackProg >= aiCfg.attackCompleteThreshold) {
            if (canAttack) {
              restartAttack = true;
            } else if (this.engaged[i] === 0) {
              nextState = STATE_DANCE;
            } else if (
              isWaitingHold &&
              !isFlanking &&
              steerDistSq <= slotArrivalSq
            ) {
              nextState = STATE_DANCE;
            } else {
              nextState = STATE_CHASE;
            }
          }
        }

        const changed = this.anim.playClip(i, nextState, {
          restart: restartAttack,
        });
        if (changed && nextState === STATE_ATTACK) {
          this.attackSoundPlayed[i] = 0;
        }

        this.anim.stepTransition(i, safeDt, distSq);

        const newAiActive =
          this.engaged[i] === 1 || this.anim.isTransitioning[i] === 1;
        const oldAiActive = this.aiActiveFlag[i] === 1;
        if (newAiActive !== oldAiActive) {
          this.aiActiveFlag[i] = newAiActive ? 1 : 0;
          chunks.setAiActive(i, newAiActive ? 1 : -1);
        }

        const postState = this.anim.clipIndex[i];
        if (postState === STATE_CHASE || postState === STATE_ATTACK) {
          if (!sepGridBuilt) {
            this.buildSeparationGrid(activeChunkCount, sepRadius, frameId);
            sepGridBuilt = true;
          }
          const mySep =
            this.rings.assignedSlot[i] >= 0
              ? ringCfg.slotSeparationRadius
              : sepRadius;
          if (
            this.separation.applySeparation(i, posX, posZ, mySep, maxSepStep)
          ) {
            moved = true;
          }
        }

        if (moved) {
          posY[i] = this.terrainHeight(posX[i], posZ[i]);
          this.mesh.notifyMoved(i, this.aiActiveFlag[i] === 1);
        }

        i = next;
      }
    }

    this.anim.endFrame((idx) => {
      if (this.engaged[idx] === 0 && this.aiActiveFlag[idx] === 1) {
        this.aiActiveFlag[idx] = 0;
        chunks.setAiActive(idx, -1);
      }
    });
  }
}
