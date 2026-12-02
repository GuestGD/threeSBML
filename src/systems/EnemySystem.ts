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
  private readonly prevState: Uint8Array;
  private readonly animProgress: Float32Array;
  private readonly prevAnimProgress: Float32Array;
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
    private readonly terrainHeight: (x: number, z: number) => number,
  ) {
    const count = mesh.totalEnemies;
    this.count = count;

    this.state = new Uint8Array(count);
    this.prevState = new Uint8Array(count);
    this.animProgress = new Float32Array(count);
    this.prevAnimProgress = new Float32Array(count);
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
      this.prevState[i] = STATE_DANCE;
      const phase = (i * 0.61803398875) % 1;
      this.animProgress[i] = phase;
      this.prevAnimProgress[i] = phase;

      const rig = this.baked.rigs[this.mesh.enemyType[i]];
      const clip = rig.clips.dance;
      const frame =
        clip.frameOffset +
        Math.floor(phase * Math.max(0, clip.frameCount - 1));
      this.prevFrame[i] = frame;
      this.currFrame[i] = frame;
      this.mesh.writeInstanceAnim(i, frame, frame, 1.0);
      this.mesh.posY[i] = this.terrainHeight(
        this.mesh.posX[i],
        this.mesh.posZ[i],
      );
      this.mesh.markTransformDirty(i);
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

    this.mesh.poseBlender.beginFrame();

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
            const nextX =
              posX[i] + dx * invDist * aiCfg.chaseSpeed * safeDt;
            const nextZ =
              posZ[i] + dz * invDist * aiCfg.chaseSpeed * safeDt;
            posX[i] = nextX;
            posZ[i] = nextZ;
            // Follow the precomputed ground LUT so crowds can walk over the
            // hill surface without per-instance height math.
            this.mesh.posY[i] = this.terrainHeight(nextX, nextZ);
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
        // Remember the outgoing clip and the exact frame it was interrupted
        // at, so the crossfade starts from the current pose instead of
        // waiting for that clip to finish.
        this.prevState[i] = curState;
        this.prevAnimProgress[i] = this.animProgress[i];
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

      let prevFrame = this.prevFrame[i];
      let currFrame = frame;
      let weight = 1.0;
      if (this.isTransitioning[i] === 1) {
        // Keep the outgoing clip playing during the crossfade. On the first
        // tick it starts from the exact interrupted frame; afterwards it
        // advances normally while blending into the new clip.
        if (this.transitionProgress[i] > 0) {
          const prevClip = rig.clips[STATE_NAMES[this.prevState[i]]];
          if (prevClip.duration > 0) {
            this.prevAnimProgress[i] += safeDt / prevClip.duration;
          }
          if (prevClip.loop) {
            this.prevAnimProgress[i] %= 1;
          } else if (this.prevAnimProgress[i] > 1) {
            this.prevAnimProgress[i] = 1;
          }
          this.prevFrame[i] =
            prevClip.frameOffset +
            Math.floor(
              this.prevAnimProgress[i] * Math.max(0, prevClip.frameCount - 1),
            );
          prevFrame = this.prevFrame[i];
        }

        this.transitionProgress[i] += safeDt / crossfadeDur;
        if (this.transitionProgress[i] >= 1) {
          this.transitionProgress[i] = 1;
          this.isTransitioning[i] = 0;
        }

        if (this.transitionProgress[i] < 1) {
          if (currentLod[i] === 0) {
            // Blend in local bone space, then feed the rebuilt skinning
            // matrices to this instance. Blending world-space matrices
            // instead stretches bone chains and creates spaghetti vertices.
            const dynamicRow = this.mesh.poseBlender.blendInstance(
              rig,
              prevFrame,
              frame,
              this.transitionProgress[i],
            );
            if (dynamicRow >= 0) {
              prevFrame = dynamicRow;
              currFrame = dynamicRow;
            }
          }
        }
      }

      this.mesh.writeInstanceAnim(i, prevFrame, currFrame, weight);
    }
  }
}