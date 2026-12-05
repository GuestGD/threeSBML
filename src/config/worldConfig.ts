export interface GridDimensions {
  cols: number;
  rows: number;
  groupsPerRow: number;
  gridWidth: number;
  gridDepth: number;
}

export function computeEnemyGridDimensions(
  enemiesPerType: number,
  typeCount: number,
  spacing: number,
): GridDimensions {
  const total = enemiesPerType * typeCount;
  const groupsPerRow = Math.max(1, Math.round(Math.sqrt(total) / typeCount));
  const cols = groupsPerRow * typeCount;
  const rows = Math.ceil(total / cols);
  const gridWidth = Math.max(0, (cols - 1) * spacing);
  const gridDepth = Math.max(0, (rows - 1) * spacing);
  return { cols, rows, groupsPerRow, gridWidth, gridDepth };
}

export const GRID_CONFIG = {
  /** Distance between neighboring enemies in meters */
  spacing: 3.2,
  /** Extra walkable ground margin around the enemy square */
  groundMargin: 58,
  /** Minimum margin between the vantage hill outer edge and the ground edge */
  hillEdgeMargin: 4,
  /** Extra padding around the spawn grid for the spatial chunk bounds, in meters */
  chunkBoundsPadding: 128,
  /** UV repeat per meter for groundDiff / groundNorm */
  groundTextureRepeatPerMeter: 0.25,
  /** Minimum UV repeat count along each axis */
  minGroundTextureRepeat: 1,
  /** Normal map scale for ground material */
  groundNormalScale: 1.2,
} as const;


export const HILL_CONFIG = {
  /** X offset of the hill center, in meters */
  centerX: 0,
  /** Height of the vantage hill behind the player spawn, in meters */
  height: 10,
  /** Base radius of the hill, in meters */
  radius: 18,
  /** Distance from the player spawn to the hill center, in meters */
  distanceBehindSpawn: 24,
  /** Radial mesh resolution of the hill */
  segments: 96,
  rings: 40,
} as const;

export const SCENE_CONFIG = {
  environmentIntensity: 1.0,
  groundSegments: 1,
  hemiLight: {
    skyColor: 0xdbe8ff,
    groundColor: 0x3b332b,
    intensity: 1.1,
  },
  dirLight: {
    color: 0xfff4e0,
    intensity: 2.2,
    position: [40, 70, 35] as readonly [number, number, number],
  },
  groundMaterial: {
    roughness: 0.88,
    metalness: 0.04,
    hillPolygonOffsetFactor: -2,
    hillPolygonOffsetUnits: -2,
  },
  groundPosition: [0, 0, 0] as readonly [number, number, number],
  names: {
    groundMesh: "demoGround",
    hillMesh: "demoHill",
  },
} as const;
