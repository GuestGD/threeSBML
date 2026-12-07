import * as THREE from "three";
import { GRID_CONFIG, HILL_CONFIG } from "../config/worldConfig";

export interface HillShape {
  readonly centerX: number;
  readonly centerZ: number;
  readonly radius: number;
  readonly height: number;
}

export type HeightSampler = (x: number, z: number) => number;

export interface HillField {
  readonly centralHill: HillShape;
  readonly hills: readonly HillShape[];
  readonly maxHeight: number;
  readonly sampleHeight: HeightSampler;
  readonly getChunkMaxY: (
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    heightMargin: number,
  ) => number;
}

const CELL_STRIDE = 5; // cx, cz, radius, radiusSq, height

function hashCell(ix: number, iz: number, salt: number): number {
  let h =
    Math.imul(ix, 374761393) +
    Math.imul(iz, 668265263) +
    Math.imul(salt, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function computeGroundSize(
  gridWidth: number,
  gridDepth: number,
): number {
  const maxGridSpan = Math.max(gridWidth, gridDepth);
  const minHalfFromGrid = maxGridSpan * 0.5 + GRID_CONFIG.groundMargin;
  const minHalfFromCenterHill =
    HILL_CONFIG.centerRadius + GRID_CONFIG.hillEdgeMargin;
  return Math.max(minHalfFromGrid, minHalfFromCenterHill) * 2;
}

/**
 * Generates a central hill at (0, 0) plus non-overlapping distant hills across
 * the map with O(1) analytical height queries (zero loops, zero allocations).
 */
export function createHillField(groundSize: number): HillField {
  const cfg = HILL_CONFIG;
  const halfGround = groundSize * 0.5;
  const edgeLimit = halfGround - GRID_CONFIG.hillEdgeMargin;
  const cellSize = Math.max(1, cfg.fieldSpacing);
  const invCellSize = 1 / cellSize;

  const centerActive =
    cfg.centerEnabled && cfg.centerHeight > 0 && cfg.centerRadius > 0;
  const outerActive = cfg.outerEnabled && cfg.outerHeightScale > 0;

  const centralHill: HillShape = {
    centerX: cfg.centerX,
    centerZ: cfg.centerZ,
    radius: centerActive ? cfg.centerRadius : 0,
    height: centerActive ? cfg.centerHeight : 0,
  };

  const maxCellExtent = cfg.jitterRadius + cfg.outerRadiusMax;
  const halfCells = Math.max(
    1,
    Math.ceil((halfGround + maxCellExtent) * invCellSize),
  );
  const gridDim = halfCells * 2 + 1;
  const cellData = new Float32Array(gridDim * gridDim * CELL_STRIDE);
  const hills: HillShape[] = [];
  let maxHeight = 0;

  for (let iz = -halfCells; iz <= halfCells; iz++) {
    for (let ix = -halfCells; ix <= halfCells; ix++) {
      let cx: number;
      let cz: number;
      let r: number;
      let h: number;

      if (ix === 0 && iz === 0) {
        if (!centerActive) continue;
        cx = centralHill.centerX;
        cz = centralHill.centerZ;
        r = centralHill.radius;
        h = centralHill.height;
      } else {
        if (!outerActive) continue;
        cx = ix * cellSize + (hashCell(ix, iz, 1) * 2 - 1) * cfg.jitterRadius;
        cz = iz * cellSize + (hashCell(ix, iz, 2) * 2 - 1) * cfg.jitterRadius;
        r =
          cfg.outerRadiusMin +
          hashCell(ix, iz, 3) * (cfg.outerRadiusMax - cfg.outerRadiusMin);
        h =
          (cfg.outerHeightMin +
            hashCell(ix, iz, 4) * (cfg.outerHeightMax - cfg.outerHeightMin)) *
          cfg.outerHeightScale;
      }

      if (
        Math.abs(cx) + r > edgeLimit ||
        Math.abs(cz) + r > edgeLimit ||
        r <= 0 ||
        h <= 0
      ) {
        continue;
      }

      const gx = ix + halfCells;
      const gz = iz + halfCells;
      const off = (gz * gridDim + gx) * CELL_STRIDE;
      cellData[off + 0] = cx;
      cellData[off + 1] = cz;
      cellData[off + 2] = r;
      cellData[off + 3] = r * r;
      cellData[off + 4] = h;

      hills.push({ centerX: cx, centerZ: cz, radius: r, height: h });
      if (h > maxHeight) maxHeight = h;
    }
  }

  const sampleHeight: HeightSampler = (x: number, z: number): number => {
    const gx = Math.round(x * invCellSize) + halfCells;
    if (gx < 0 || gx >= gridDim) return 0;
    const gz = Math.round(z * invCellSize) + halfCells;
    if (gz < 0 || gz >= gridDim) return 0;

    const off = (gz * gridDim + gx) * CELL_STRIDE;
    const r = cellData[off + 2];
    if (r <= 0) return 0;

    const dx = x - cellData[off + 0];
    if (dx <= -r || dx >= r) return 0;
    const dz = z - cellData[off + 1];
    if (dz <= -r || dz >= r) return 0;

    const dSq = dx * dx + dz * dz;
    if (dSq >= cellData[off + 3]) return 0;

    const t = 1 - Math.sqrt(dSq) / r;
    return cellData[off + 4] * t * t * (3 - 2 * t);
  };

  const getChunkMaxY = (
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    heightMargin: number,
  ): number => {
    const minGx = Math.max(
      0,
      Math.floor((minX - maxCellExtent) * invCellSize + 0.5) + halfCells,
    );
    const maxGx = Math.min(
      gridDim - 1,
      Math.floor((maxX + maxCellExtent) * invCellSize + 0.5) + halfCells,
    );
    const minGz = Math.max(
      0,
      Math.floor((minZ - maxCellExtent) * invCellSize + 0.5) + halfCells,
    );
    const maxGz = Math.min(
      gridDim - 1,
      Math.floor((maxZ + maxCellExtent) * invCellSize + 0.5) + halfCells,
    );

    let maxTerrainY = 0;
    for (let gz = minGz; gz <= maxGz; gz++) {
      for (let gx = minGx; gx <= maxGx; gx++) {
        const off = (gz * gridDim + gx) * CELL_STRIDE;
        const r = cellData[off + 2];
        if (r <= 0) continue;

        const cx = cellData[off + 0];
        const cz = cellData[off + 1];
        const dx = cx < minX ? minX - cx : cx > maxX ? cx - maxX : 0;
        const dz = cz < minZ ? minZ - cz : cz > maxZ ? cz - maxZ : 0;
        const dSq = dx * dx + dz * dz;
        if (dSq >= cellData[off + 3]) continue;

        const t = 1 - Math.sqrt(dSq) / r;
        const y = cellData[off + 4] * t * t * (3 - 2 * t);
        if (y > maxTerrainY) maxTerrainY = y;
      }
    }

    return maxTerrainY + heightMargin;
  };

  return {
    centralHill,
    hills,
    maxHeight,
    sampleHeight,
    getChunkMaxY,
  };
}

/**
 * Builds one merged radial-disc geometry for all active hills in the field
 * (single draw call) with world-space UVs matching the flat ground plane.
 */
export function createHillsGeometry(
  field: HillField,
  groundSize: number,
  segments = HILL_CONFIG.segments,
  rings = HILL_CONFIG.rings,
): THREE.BufferGeometry {
  const hills = field.hills;
  const vertsPerHill = 1 + rings * segments;
  const indicesPerHill = segments * 3 + (rings - 1) * segments * 6;
  const totalVerts = hills.length * vertsPerHill;
  const totalIndices = hills.length * indicesPerHill;

  const positions = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices =
    totalVerts <= 65535
      ? new Uint16Array(totalIndices)
      : new Uint32Array(totalIndices);

  let vCursor = 0;
  let iCursor = 0;

  for (let hIdx = 0; hIdx < hills.length; hIdx++) {
    const shape = hills[hIdx];
    const baseVertex = vCursor;

    const pushVertex = (x: number, z: number): void => {
      const y = field.sampleHeight(x, z);
      const p3 = vCursor * 3;
      const p2 = vCursor * 2;
      positions[p3 + 0] = x;
      positions[p3 + 1] = y;
      positions[p3 + 2] = z;
      uvs[p2 + 0] = x / groundSize + 0.5;
      uvs[p2 + 1] = 0.5 - z / groundSize;
      vCursor++;
    };

    pushVertex(shape.centerX, shape.centerZ);

    for (let ring = 1; ring <= rings; ring++) {
      const radius = (shape.radius * ring) / rings;
      for (let segment = 0; segment < segments; segment++) {
        const angle = (segment / segments) * Math.PI * 2;
        pushVertex(
          shape.centerX + Math.cos(angle) * radius,
          shape.centerZ + Math.sin(angle) * radius,
        );
      }
    }

    for (let segment = 0; segment < segments; segment++) {
      const a = baseVertex + 1 + segment;
      const b = baseVertex + 1 + ((segment + 1) % segments);
      indices[iCursor++] = baseVertex;
      indices[iCursor++] = b;
      indices[iCursor++] = a;
    }

    for (let ring = 1; ring < rings; ring++) {
      const inner = baseVertex + 1 + (ring - 1) * segments;
      const outer = baseVertex + 1 + ring * segments;
      for (let segment = 0; segment < segments; segment++) {
        const next = (segment + 1) % segments;
        const a = inner + segment;
        const b = inner + next;
        const c = outer + segment;
        const d = outer + next;
        indices[iCursor++] = a;
        indices[iCursor++] = b;
        indices[iCursor++] = d;
        indices[iCursor++] = a;
        indices[iCursor++] = d;
        indices[iCursor++] = c;
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}
