import * as THREE from "three";

/**
 * Grid placement options used by BatchedMeshLod.placeGrid.
 */
export interface GridOptions {
  start?: THREE.Vector3;
  spacing?: THREE.Vector3;
  columns?: number;
  scale?: number;
  rot?: THREE.Euler;
}

/**
 * Configuration for a single LOD unit.
 */
export interface LodUnitConfig {
  geometries: THREE.BufferGeometry[];
  distLod: number[];
  instancesAmount: number;
  startVertex?: number;
  unitTotalVertices?: number;
}

/**
 * Map of unit name to its LOD unit config.
 */
export type UnitsConfig = Record<string, LodUnitConfig>;

/**
 * Input data used to build bone animation textures for a skinned unit.
 *
 * Animation frames are provided as pre-baked (quat, pos) data
 * (8 floats per bone per frame) produced by SkeletonAnimationBaker.bakeClip / bakeAtlas.
 */
export interface UnitAnimationInput {
  /** Legacy .bin matrices (mat4, 16 floats per bone per frame). */
  rawMatrices?: Float32Array;
  bakedData?: Float32Array;
  boneInverses: THREE.Matrix4[];
  bonesAmount: number;
  instancesAmount: number;
  /** Total amount of frames in `bakedData` for this unit. */
  frameCount?: number;
}

/**
 * Constructor options for SkinnedBatchMaterial, extending standard material params.
 */
export interface SkinnedBatchMaterialOptions extends THREE.MeshStandardMaterialParameters {
  maps: {
    mapsArray: THREE.Texture | null;
    normalMapsArray: THREE.Texture | null;
    ormMapsArray: THREE.Texture | null;
  };
  unitsData: Record<string, UnitAnimationInput>;
  animLodDistance: THREE.Vector2;
  useAO?: boolean;
}

/**
 * Supported animation playback modes.
 */
export type AnimationMode = "loop" | "once" | "pingpong";

/**
 * Configuration for a single distance state.
 */
export interface DistanceStateConfig {
  distName: string;
  min: number;
  max: number;
  states: Record<string, { anim: string; mode: AnimationMode; speed: string | number }>;
}

/**
 * Event payload emitted when a distance state changes.
 */
export interface DistanceStateEvent {
  unitName: string;
  instanceId: number;
  matrix: THREE.Matrix4 | null;
  distance: number | null;
  stateName: string;
  distanceState: string;
  animName: string;
  speed: number;
  custom?: unknown;
}

/**
 * Event payload emitted when an animation frame is reached.
 */
export interface AnimationFrameEvent {
  unitName: string;
  instanceId: number;
  animName: string;
  frame: number;
  absoluteFrame: number;
  framesAmount: number;
  lastFrame: number;
  matrix: THREE.Matrix4 | null;
  distance: number | null;
}

/**
 * Pooled positional audio sources for a single unit type.
 */
export interface AudioSourcePool {
  count: number;
  src: THREE.PositionalAudio[];
}

/**
 * Per-unit runtime data held by SkinnedBatchMaterial.
 */
/** 
 * Per-instance animation state stored in a flat array (indexed by local instance id).
 * Zero-GC: no per-frame object creation.
 */
export interface InstanceAnimState {
  animName: string;
  mode: AnimationMode;
  speed: number;
  currentTime: number;
  currentFrame: number;
  nextFrame: number;
  mixFactor: number;
  localFrame?: number;
  currentDistanceState?: string | null;
  currentState?: string;
  lastDistanceState?: string | null;
  transitionTriggered?: boolean;
  transitionActive?: boolean;
}

/** 
 * A single distance-based state rule stored in a flat array.
 * Zero-GC: no per-frame object creation, linear scan instead of Object.entries().find().
 */
export interface DistanceRule {
  distName: string;
  min: number;
  max: number;
  states: Record<string, { anim: string; mode: AnimationMode; speed: string | number }>;
  logic: ((e: DistanceStateEvent) => void) | null;
}

/** 
 * Per-unit runtime data held by SkinnedBatchMaterial.
 */
export interface MaterialDataUnit {
  boneAtlas?: THREE.DataTexture;
  boneAtlasArr?: Float32Array;
  unitIndex?: number;
  bonesAmount?: number;
  frameCount?: number;
  unitFrameOffset?: number;
  animations?: Record<string, {
    startFrame: number;
    endFrame: number;
    fps: number;
    frameCount: number;
    duration: number;
    isTransit: boolean;
    isReversed: boolean;
    transitions: Record<string, string>;
  }>;
  instanceStatesList: InstanceAnimState[];
  distanceRules: DistanceRule[];
}
