import * as THREE from "three";

export type SoundKey = string | number;

export interface AudioPoolOptions {
  readonly maxVoicesPerType?: number;
  readonly minIntervalSec?: number;
  readonly volume?: number;
  readonly playbackRateMin?: number;
  readonly playbackRateRange?: number;
  readonly voiceVolumeMin?: number;
  readonly voiceVolumeRange?: number;
}

interface PoolBucket {
  voices: THREE.Audio[];
  cursor: number;
  lastPlayTime: number;
}

export class AudioPoolManager<TKey extends SoundKey = string> {
  private readonly listener: THREE.AudioListener;
  private readonly pools = new Map<TKey, PoolBucket>();
  private readonly minIntervalSec: number;
  private readonly playbackRateMin: number;
  private readonly playbackRateRange: number;
  private readonly voiceVolumeMin: number;
  private readonly voiceVolumeRange: number;
  private elapsed = 0;
  private disposed = false;

  constructor(
    camera: THREE.Camera,
    sounds: ReadonlyMap<TKey, AudioBuffer>,
    options: AudioPoolOptions = {},
  ) {
    this.listener = new THREE.AudioListener();
    camera.add(this.listener);
    this.listener.setMasterVolume(options.volume ?? 0.25);

    this.minIntervalSec = options.minIntervalSec ?? 0.12;
    this.playbackRateMin = options.playbackRateMin ?? 0.92;
    this.playbackRateRange = options.playbackRateRange ?? 0.16;
    this.voiceVolumeMin = options.voiceVolumeMin ?? 0.75;
    this.voiceVolumeRange = options.voiceVolumeRange ?? 0.25;

    const capacity = Math.max(1, options.maxVoicesPerType ?? 4);
    sounds.forEach((buffer, key) => {
      const voices: THREE.Audio[] = [];
      for (let i = 0; i < capacity; i++) {
        const voice = new THREE.Audio(this.listener);
        voice.setBuffer(buffer);
        voices.push(voice);
      }
      this.pools.set(key, {
        voices,
        cursor: 0,
        lastPlayTime: -Infinity,
      });
    });
  }

  public update(dt: number): void {
    this.elapsed += dt;
  }

  public unlock(onUnlocked?: () => void): void {
    if (this.disposed) return;
    const ctx = this.listener.context;
    if (ctx.state === "running") {
      onUnlocked?.();
      return;
    }
    if (ctx.state === "suspended") {
      void ctx
        .resume()
        .then(() => {
          if (!this.disposed && ctx.state === "running") {
            onUnlocked?.();
          }
        })
        .catch(() => {});
    }
  }

  public play(key: TKey): void {
    if (this.disposed) return;

    const bucket = this.pools.get(key);
    if (!bucket || bucket.voices.length === 0) return;

    if (this.elapsed - bucket.lastPlayTime < this.minIntervalSec) {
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

    if (voice.isPlaying) {
      try {
        voice.stop();
      } catch {
        /* ignore stop error on already ended source */
      }
    }

    voice.setPlaybackRate(
      this.playbackRateMin + Math.random() * this.playbackRateRange,
    );
    voice.setVolume(
      this.voiceVolumeMin + Math.random() * this.voiceVolumeRange,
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
        if (voice.isPlaying) {
          try {
            voice.stop();
          } catch {
            /* ignore */
          }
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