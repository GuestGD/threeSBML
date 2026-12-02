import * as THREE from "three";
import { DEMO_CONFIG, type EnemyAnimState } from "../config/demoConfig";
import type {
  BakedClipInfo,
  CombinedBakedAnimations,
} from "../animation/SkeletonAnimationBaker";
import type { SkinnedBatchedMeshLod } from "../meshes/SkinnedBatchedMeshLod";
import type { AudioPoolManager } from "../audio/AudioPoolManager";

const STATE_DANCE = 0;
const STATE_CHASE = 1;
const STATE_ATTACK = 2;

const STATE_NAMES: readonly EnemyAnimState[] = ["dance", "chase", "attack"];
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
  private readonly count: number;
  private readonly state: Uint8Array;
  private readonly animProgress: Float32Array;
  private readonly prevFrame: Uint32Array;
  private readonly currFrame: Uint32Array;
  private readonly isTransitioning: Uint8Array;
  private readonly transitionProgress: Float32Array;
  private readonly attackCooldown: Float32Array;
  private readonly attackSoundPlayed: Uint8Array;
  private readonly attackRangeSq: Float32Array;
  private readonly stopRangeSq: Float32Array;

  constructor(
    private readonly mesh: SkinnedBatchedMeshLod,
    private readonly baked: CombinedBakedAnimations,
    private readonly audio: AudioPoolManager,
  ) {
    const count = mesh.totalEnemies;
    this.count = count;

    this.state = new Uint8Array(count);
    this.animProgress = new Float32Array(count);
    this.prevFrame = new Uint32Array(count);
    this.currFrame = new Uint32Array(count);
    this.isTransitioning = new Uint8Array(count);
    this.transitionProgress = new Float32Array(count);
    this.attackCooldown = new Float32Array(count);
    this.attackSoundPlayed = new Uint8Array(count);

    // Per-type attack engagement distances. Ranged enemies (soldier) keep
    // their distance, melee enemies close in.
    const typeCount = this.baked.rigs.length;
    this.attackRangeSq = new Float32Array(typeCount);
    this.stopRangeSq = new Float32Array(typeCount);
    for (let t = 0; t < typeCount; t++) {
      const range = Math.max(0.1, this.baked.rigs[t].def.attackRange);
      this.attackRangeSq[t] = range * range;
      const stop = range * 0.9;
      this.stopRangeSq[t] = stop * stop;
    }

    // Desynchronize initial dance phase deterministically across instances
    for (let i = 0; i < count; i++) {
      this.state[i] = STATE_DANCE;
      const phase = (i * 0.61803398875) % 1;
      this.animProgress[i] = phase;

      const rig = this.baked.rigs[this.mesh.enemyType[i]];
      const clip = rig.clips.dance;
      const frame =
        clip.frameOffset +
        Math.floor(phase * Math.max(0, clip.frameCount - 1));
      this.prevFrame[i] = frame;
      this.currFrame[i] = frame;
      this.mesh.writeInstanceAnim(i, frame, frame, 1.0);
    }
  }

  public update(dt: number, playerPos: THREE.Vector3): void {
    const safeDt = Math.min(dt, 0.05);
    const px = playerPos.x;
    const pz = playerPos.z;

    const aiCfg = DEMO_CONFIG.ai;
    const aggroSq = aiCfg.aggroRadius * aiCfg.aggroRadius;
    const deaggroSq = aiCfg.deaggroRadius * aiCfg.deaggroRadius;
    const crossfadeDur = Math.max(0.01, DEMO_CONFIG.animation.crossfadeDuration);
    const turnStep = aiCfg.turnSpeed * safeDt;

    const posX = this.mesh.posX;
    const posZ = this.mesh.posZ;
    const rotY = this.mesh.rotY;
    const enemyType = this.mesh.enemyType;
    const currentLod = this.mesh.currentLod;
    const rigs = this.baked.rigs;

    for (let i = 0; i < this.count; i++) {
      if (this.attackCooldown[i] > 0) {
        this.attackCooldown[i] = Math.max(0, this.attackCooldown[i] - safeDt);
      }

      const dx = px - posX[i];
      const dz = pz - posZ[i];
      const distSq = dx * dx + dz * dz;

      const curState = this.state[i];
      const typeIdx = enemyType[i];
      const attackRangeSq = this.attackRangeSq[typeIdx];
      const stopRangeSq = this.stopRangeSq[typeIdx];
      let nextState = curState;
      let restartAttack = false;

      if (curState === STATE_DANCE) {
        if (distSq <= aggroSq) {
          nextState = STATE_CHASE;
        }
      } else if (curState === STATE_CHASE) {
        if (distSq > deaggroSq) {
          nextState = STATE_DANCE;
        } else if (
          distSq <= attackRangeSq &&
          this.attackCooldown[i] <= 0
        ) {
          nextState = STATE_ATTACK;
        } else {
          // Rotate and run toward player until inside this type's own attack
          // range. Ranged types stop far away, melee types close in.
          const targetYaw = Math.atan2(dx, dz);
          const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
          if (newYaw !== rotY[i]) {
            rotY[i] = newYaw;
            this.mesh.markTransformDirty(i);
          }

          if (distSq > stopRangeSq) {
            const invDist = 1 / Math.sqrt(distSq);
            posX[i] += dx * invDist * aiCfg.chaseSpeed * safeDt;
            posZ[i] += dz * invDist * aiCfg.chaseSpeed * safeDt;
            this.mesh.markTransformDirty(i);
          }
        }
      } else {
        // STATE_ATTACK: face player and play sound once at hit frame
        const targetYaw = Math.atan2(dx, dz);
        const newYaw = rotateTowards(rotY[i], targetYaw, turnStep);
        if (newYaw !== rotY[i]) {
          rotY[i] = newYaw;
          this.mesh.markTransformDirty(i);
        }

        if (
          this.attackSoundPlayed[i] === 0 &&
          this.animProgress[i] >= aiCfg.attackSoundProgress
        ) {
          this.attackSoundPlayed[i] = 1;
          this.audio.playAttack(rigs[typeIdx].def.id);
        }

        if (this.animProgress[i] >= 0.999) {
          this.attackCooldown[i] = aiCfg.attackCooldown;
          if (distSq > deaggroSq) {
            nextState = STATE_DANCE;
          } else if (distSq <= attackRangeSq) {
            // Still in range: chain another attack instead of falling back
            // to chase/dance, which made enemies run around between hits.
            restartAttack = true;
          } else {
            nextState = STATE_CHASE;
          }
        }
      }

      if (nextState !== curState || restartAttack) {
        this.prevFrame[i] = this.currFrame[i];
        this.state[i] = nextState;
        this.animProgress[i] = 0;
        this.isTransitioning[i] = 1;
        this.transitionProgress[i] = 0;
        if (nextState === STATE_ATTACK) {
          this.attackSoundPlayed[i] = 0;
        }
      }

      // Advance active clip progress
      const rig = rigs[typeIdx];
      const clip: BakedClipInfo = rig.clips[STATE_NAMES[this.state[i]]];

      if (clip.duration > 0) {
        this.animProgress[i] += safeDt / clip.duration;
      }
      if (clip.loop) {
        this.animProgress[i] %= 1;
      } else if (this.animProgress[i] > 1) {
        this.animProgress[i] = 1;
      }

      const frame =
        clip.frameOffset +
        Math.floor(this.animProgress[i] * Math.max(0, clip.frameCount - 1));
      this.currFrame[i] = frame;

      let weight = 1.0;
      if (this.isTransitioning[i] === 1) {
        this.transitionProgress[i] += safeDt / crossfadeDur;
        if (this.transitionProgress[i] >= 1) {
          this.transitionProgress[i] = 1;
          this.isTransitioning[i] = 0;
        }
        // Skip crossfade interpolation on distant LODs to save bone fetches
        weight = currentLod[i] === 0 ? this.transitionProgress[i] : 1.0;
      }

      this.mesh.writeInstanceAnim(i, this.prevFrame[i], frame, weight);
    }
  }
}