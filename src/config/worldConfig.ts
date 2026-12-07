export interface GridDimensions {
  cols: number;
  rows: number;
  groupsPerRow: number;
  gridWidth: number;
  gridDepth: number;
}

export interface EnemyGridLayout extends GridDimensions {
  posX: Float32Array;
  posZ: Float32Array;
  typeIndex: Uint8Array;
}

export const GRID_CONFIG = {
  /** Distance between neighboring enemies in meters */
  spacing: 3.2,
  /** Extra clearing beyond the central hill radius where enemies do not spawn */
  centralHillClearance: 2.0,
  /** Spawn clearing around (0, 0) when the central hill is disabled or flat */
  flatSpawnClearRadius: 10.0,
  /** Extra walkable ground margin around the enemy square (large enough for outer hills) */
  groundMargin: 96,
  /** Minimum margin between any hill outer edge and the ground edge */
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
  // --- Central hill (player spawn) ---
  /** Set to false (or centerHeight: 0) to flatten the central spawn area */
  centerEnabled: true,
  centerHeight: 10,
  centerRadius: 18,
  centerX: 0,
  centerZ: 0,

  // --- Distant hills across the map ---
  /** Set to false (or outerHeightScale: 0) to keep only the central hill */
  outerEnabled: true,
  /** Global height multiplier for all outer hills (e.g. 0 = flat, 1 = default, 1.5 = taller) */
  outerHeightScale: 0.25,
  outerHeightMin: 6,
  outerHeightMax: 13,
  outerRadiusMin: 13,
  outerRadiusMax: 22,
  /** Distance between distant hill cells across the map, in meters */
  fieldSpacing: 72,
  /** Deterministic bounds for outer hills (jitterRadius + outerRadiusMax < fieldSpacing * 0.5 prevents overlap) */
  jitterRadius: 11,

  // --- Hill mesh tessellation ---
  segments: 48,
  rings: 20,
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

export function getDefaultCentralClearRadius(): number {
  if (!HILL_CONFIG.centerEnabled || HILL_CONFIG.centerHeight <= 0) {
    return GRID_CONFIG.flatSpawnClearRadius;
  }
  return HILL_CONFIG.centerRadius + GRID_CONFIG.centralHillClearance;
}

export function computeEnemyGridDimensions(
  enemiesPerType: number,
  typeCount: number,
  spacing: number,
  clearRadius = getDefaultCentralClearRadius(),
): GridDimensions {
  const total = enemiesPerType * typeCount;
  if (total <= 0) {
    return { cols: 0, rows: 0, groupsPerRow: 1, gridWidth: 0, gridDepth: 0 };
  }

  const clearSq = clearRadius * clearRadius;
  let placed = 0;
  let maxRing = 1;

  for (let ring = 1; placed < total; ring++) {
    maxRing = ring;
    for (let i = -ring; i < ring; i++) {
      // Top, right, bottom, left edges of Chebyshev ring
      const edges: readonly [number, number][] = [
        [i, -ring],
        [ring, i],
        [-i, ring],
        [-ring, -i],
      ];
      for (let e = 0; e < 4; e++) {
        const x = edges[e][0] * spacing;
        const z = edges[e][1] * spacing;
        if (x * x + z * z >= clearSq) {
          placed++;
        }
      }
    }
  }

  const side = maxRing * 2 + 1;
  const gridWidth = Math.max(0, (side - 1) * spacing);
  return {
    cols: side,
    rows: side,
    groupsPerRow: Math.max(1, Math.round(side / Math.max(1, typeCount))),
    gridWidth,
    gridDepth: gridWidth,
  };
}

export function buildEnemyGridLayout(
  enemiesPerType: number,
  typeCount: number,
  spacing: number,
  clearRadius = getDefaultCentralClearRadius(),
): EnemyGridLayout {
  const total = enemiesPerType * typeCount;
  const posX = new Float32Array(total);
  const posZ = new Float32Array(total);
  const typeIndex = new Uint8Array(total);

  if (total <= 0) {
    return {
      cols: 0,
      rows: 0,
      groupsPerRow: 1,
      gridWidth: 0,
      gridDepth: 0,
      posX,
      posZ,
      typeIndex,
    };
  }

  const clearSq = clearRadius * clearRadius;
  const ringGx: number[] = [];
  const ringGz: number[] = [];
  let placed = 0;
  let minGx = Infinity;
  let maxGx = -Infinity;
  let minGz = Infinity;
  let maxGz = -Infinity;

  const pushCell = (gx: number, gz: number): void => {
    posX[placed] = gx * spacing;
    posZ[placed] = gz * spacing;
    typeIndex[placed] = placed % typeCount;
    if (gx < minGx) minGx = gx;
    if (gx > maxGx) maxGx = gx;
    if (gz < minGz) minGz = gz;
    if (gz > maxGz) maxGz = gz;
    placed++;
  };

  for (let ring = 1; placed < total; ring++) {
    ringGx.length = 0;
    ringGz.length = 0;

    // Walk perimeter clockwise so partial outer rings distribute evenly 360 deg
    for (let gx = -ring; gx < ring; gx++) {
      const x = gx * spacing;
      const z = -ring * spacing;
      if (x * x + z * z >= clearSq) {
        ringGx.push(gx);
        ringGz.push(-ring);
      }
    }
    for (let gz = -ring; gz < ring; gz++) {
      const x = ring * spacing;
      const z = gz * spacing;
      if (x * x + z * z >= clearSq) {
        ringGx.push(ring);
        ringGz.push(gz);
      }
    }
    for (let gx = ring; gx > -ring; gx--) {
      const x = gx * spacing;
      const z = ring * spacing;
      if (x * x + z * z >= clearSq) {
        ringGx.push(gx);
        ringGz.push(ring);
      }
    }
    for (let gz = ring; gz > -ring; gz--) {
      const x = -ring * spacing;
      const z = gz * spacing;
      if (x * x + z * z >= clearSq) {
        ringGx.push(-ring);
        ringGz.push(gz);
      }
    }

    const validCount = ringGx.length;
    if (validCount === 0) continue;

    const remaining = total - placed;
    if (validCount <= remaining) {
      for (let i = 0; i < validCount; i++) {
        pushCell(ringGx[i], ringGz[i]);
      }
    } else {
      for (let k = 0; k < remaining; k++) {
        const idx = Math.floor((k * validCount) / remaining);
        pushCell(ringGx[idx], ringGz[idx]);
      }
    }
  }

  const cols = maxGx - minGx + 1;
  const rows = maxGz - minGz + 1;
  const gridWidth = Math.max(0, (cols - 1) * spacing);
  const gridDepth = Math.max(0, (rows - 1) * spacing);

  return {
    cols,
    rows,
    groupsPerRow: Math.max(1, Math.round(cols / Math.max(1, typeCount))),
    gridWidth,
    gridDepth,
    posX,
    posZ,
    typeIndex,
  };
}
