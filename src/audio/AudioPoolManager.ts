import * as THREE from "three";
import { AUDIO_CONFIG } from "../config/audioConfig";
import type { EnemyId } from "../config/enemiesConfig";

interface PoolBucket {
  voices: THREE.Audio[];
  cursor: number;
  lastPlayTime: number;
}

export class AudioPoolManager {
  private readonly listener: THREE.AudioListener;
  private readonly pools = new Map<EnemyId, PoolBucket>();
  private elapsed = 0;
  private disposed = false;

  constructor(
    camera: THREE.Camera,
    attackSounds: Map<EnemyId, AudioBuffer>,
  ) {
    this.listener = new THREE.AudioListener();
    camera.add(this.listener);
    this.listener.setMasterVolume(AUDIO_CONFIG.volume);

    const capacity = AUDIO_CONFIG.maxVoicesPerType;
    attackSounds.forEach((buffer, enemyId) => {
      const voices: THREE.Audio[] = [];
      for (let i = 0; i < capacity; i++) {
        const voice = new THREE.Audio(this.listener);
        voice.setBuffer(buffer);
        voices.push(voice);
      }
      this.pools.set(enemyId, {
        voices,
        cursor: 0,
        lastPlayTime: -Infinity,
      });
    });
  }

  public update(dt: number): void {
    this.elapsed += dt;
  }

  /**
   * Resumes the shared AudioContext from inside a user gesture. Mobile
   * browsers keep audio suspended until a gesture reaches the context, and the
   * context is created after the "START" tap, so the first in-game touch has
   * to unlock it.
   */
  public unlock(): void {
    if (this.disposed) return;
    const ctx = this.listener.context;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
  }

  public playAttack(enemyId: EnemyId): void {
    if (this.disposed) return;

    const bucket = this.pools.get(enemyId);
    if (!bucket || bucket.voices.length === 0) return;

    if (this.elapsed - bucket.lastPlayTime < AUDIO_CONFIG.minIntervalSec) {
      return;
    }

    const ctx = this.listener.context;
    if (ctx.state !== "running") {
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
      return;
    }

    const voice = bucket.voices[bucket.cursor];
    bucket.cursor = (bucket.cursor + 1) % bucket.voices.length;
    bucket.lastPlayTime = this.elapsed;

    // Guard against Three.js Audio desync where isPlaying stays true after source ends
    if (voice.source === null && voice.isPlaying) {
      try {
        voice.stop();
      } catch {
        /* ignore stop error on desynced voice */
      }
    }
    if (voice.isPlaying) {
      try {
        voice.stop();
      } catch {
        /* ignore stop error on already ended source */
      }
    }

    const audioCfg = AUDIO_CONFIG;
    voice.setPlaybackRate(
      audioCfg.playbackRateMin + Math.random() * audioCfg.playbackRateRange,
    );
    voice.setVolume(
      audioCfg.voiceVolumeMin + Math.random() * audioCfg.voiceVolumeRange,
    );
    try {
      voice.play();
    } catch {
      /* ignore autoplay restriction before first user gesture */
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.pools.forEach((bucket) => {
      for (let i = 0; i < bucket.voices.length; i++) {
        const voice = bucket.voices[i];
        if (voice.source === null && voice.isPlaying) {
          try {
            voice.stop();
          } catch {
            /* ignore */
          }
        }
        try {
          voice.stop();
        } catch {
          /* ignore */
        }
        try {
          voice.disconnect();
        } catch {
          /* ignore */
        }
        try {
          voice.gain.disconnect();
        } catch {
          /* ignore */
        }
      }
      bucket.voices.length = 0;
    });
    this.pools.clear();

    try {
      this.listener.gain.disconnect();
    } catch {
      /* ignore */
    }
    this.listener.removeFromParent();
  }
}