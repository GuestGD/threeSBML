import type { EnemyAnimState, EnemyId } from "./enemiesConfig";

export const IMPOSTOR_CONFIG = {
  /** Pixel resolution of one sprite cell in the impostor atlas (cellSize × cellSize) */
  cellSize: 48,
  /** Maximum texture dimension for the atlas (safe for mobile WebGL2 MAX_TEXTURE_SIZE) */
  maxAtlasSize: 2048,
  /** Number of horizontal azimuth angles around Y (360° / azimuthCount) */
  azimuthCount: 12,
  /** Elevation angles in degrees baked per frame (low ground view + elevated hill view) */
  elevationsDeg: [6, 24] as readonly [number, number],
  /** Midpoint threshold in degrees to switch from low to high elevation sprite */
  elevationSwitchDeg: 15,
  /** Number of evenly sampled frames baked per animation state */
  framesPerState: {
    dance: 20,
    chase: 6,
    attack: 6,
  } as Readonly<Record<EnemyAnimState, number>>,
  /** Playback speed multiplier per enemy type and animation state (impostors only) */
  clipSpeeds: {
    soldier: { dance: 1.2, chase: 1.0, attack: 1.0 },
    mutant: { dance: 1.25, chase: 1.0, attack: 1.0 },
    zombie: { dance: 2.0, chase: 1.0, attack: 1.0 },
  } as Readonly<Record<EnemyId, Readonly<Record<EnemyAnimState, number>>>>,
  /** World-space quad size multiplier relative to enemy targetHeight (extra margin prevents mip bleed) */
  quadSizeFactor: 1.42,
  /** Orthographic baking camera distance and frustum depth */
  bakeCameraDistance: 10,
  bakeCameraNear: 0.1,
  bakeCameraFar: 25,
  /** Mesh LOD index used as source when baking sprites */
  bakeSourceLod: 1,
  /** Neutral mid-tone RGB used as transparent clear color to prevent dark outline halos */
  bakeClearColor: 0x6e6a62,
  /** Alpha cutout threshold in impostor fragment shader (compensated for mip thinning) */
  alphaTest: 0.38,
  /** Mipmap LOD bias for crisp silhouettes at distance */
  mipBias: -0.5,
  /** Sub-texel inset to prevent bilinear filtering bleed across view cells inside a layer */
  atlasTexelPad: 0.5,
  /** Resource names */
  names: {
    atlasTexture: "enemyImpostorAtlas",
    impostorMesh: "enemyImpostors",
  },
} as const;
