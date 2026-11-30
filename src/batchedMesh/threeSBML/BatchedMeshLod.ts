import * as THREE from "three";
import type { GridOptions, LodUnitConfig, UnitsConfig } from "./types";

const _playerPos = new THREE.Vector3();
const _center = new THREE.Vector3();
const _mat = new THREE.Matrix4();

interface LodInfoUnit {
  lodDist: Float32Array;
  lodDistSq: Float32Array;
  lodCount: number;
  unitDist: Record<number, number>;
}

// Meta texture is packed 128 texels per row: texel x = id & 127, y = id >> 7
const META_TEX_WIDTH = 128;

export class BatchedMeshLod extends THREE.BatchedMesh {
  units: UnitsConfig;
  mapIndex: Record<string, number>;
  lodInfo: Record<string, LodInfoUnit>;
  matrices: Record<string, Float32Array>;
  lodGeoIds: Record<string, number[]>; // unitName -> [geometryId per LOD]
  instanceIds: Record<string, number[]>; // unitName -> [global instance id per local index]
  instanceMetaTexture: THREE.DataTexture;
  instanceLastLod: Int8Array; // per global instance id, -1 = uninitialized
  instanceMatrixDirty: Uint8Array; // per global instance id

  constructor(units: UnitsConfig, material: THREE.Material) {
    const { maxInstances, maxVertices, maxIndices } = countCapacity(units);

    super(maxInstances, maxVertices, maxIndices, material);

    this.units = units;
    this.lodGeoIds = {};
    this.instanceIds = {};
    this.mapIndex = {};

    Object.entries(units).forEach(
      ([unitName, { geometries, instancesAmount = 0 }], unitIndex) => {
        this.units[unitName]!.unitTotalVertices = 0;

        this.lodGeoIds[unitName] = [];
        this.instanceIds[unitName] = [];
        this.mapIndex[unitName] = unitIndex; // default map index for the unit

        let unitTotalVertices = 0;

        // 1 geometry per LOD (no clones). Every LOD geometry is added exactly once.
        for (const geom of geometries) {
          if (geom.boundingSphere === null) {
            geom.computeBoundingSphere(); // required for per-object frustum culling
          }
          const geomId = this.addGeometry(geom);
          this.lodGeoIds[unitName].push(geomId);
          unitTotalVertices += geom.attributes.position.count;
        }

        this.units[unitName]!.unitTotalVertices = unitTotalVertices;

        // Honest instancing: exactly 1 instance per enemy, starting on LOD 0.
        for (let i = 0; i < instancesAmount; i++) {
          const instId = this.addInstance(this.lodGeoIds[unitName]![0]);
          this.instanceIds[unitName]!.push(instId);
        }
      }
    );

    // Per-vertex instance attributes removed.
    // Per-instance data (unitIndex, mapIndex, globalManageRow, localInstanceId)
    // is now read from the instanceMetaTexture DataTexture in the vertex shader
    // via getIndirectIndex(gl_DrawID).

    // Compact 2D packed instance meta texture (DataTexture).
    // Layout per instance (texel): R = unitIndex, G = mapIndex,
    // B = globalManageRow (row in instanceManageTexture), A = localInstanceId.
    const width = META_TEX_WIDTH;
    const height = Math.max(1, Math.ceil(maxInstances / width));
    const metaArr = new Float32Array(width * height * 4);

    let globalManageRow = 0;
    Object.entries(units).forEach(
      ([unitName, { instancesAmount = 0 }], unitIndex) => {
        const instIds = this.instanceIds[unitName]!;
        for (let i = 0; i < instancesAmount; i++) {
          const instId = instIds[i];
          const x = instId & 127;
          const y = instId >> 7;
          const offset = (y * width + x) * 4;
          metaArr[offset + 0] = unitIndex; // R: unitIndex
          metaArr[offset + 1] = unitIndex; // G: mapIndex (default)
          metaArr[offset + 2] = globalManageRow; // B: globalManageRow
          metaArr[offset + 3] = i; // A: localInstanceId
          globalManageRow += 1;
        }
      }
    );

    const instanceMetaTexture = new THREE.DataTexture(
      metaArr,
      width,
      height,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    instanceMetaTexture.needsUpdate = true;
    instanceMetaTexture.flipY = false;
    instanceMetaTexture.minFilter = THREE.NearestFilter;
    instanceMetaTexture.magFilter = THREE.NearestFilter;
    instanceMetaTexture.generateMipmaps = false;
    this.instanceMetaTexture = instanceMetaTexture;

    this.lodInfo = {};

    for (const [unitName, { distLod, instancesAmount }] of Object.entries(
      units
    )) {
      const lodCount = distLod.length + 1;
      this.lodInfo[unitName] = {
        lodDist: new Float32Array(distLod),
        lodDistSq: new Float32Array(distLod.map((d) => d * d)),
        lodCount,
        unitDist: {},
      };

      for (let i = 0; i < instancesAmount; i++) {
        this.lodInfo[unitName]!.unitDist[i] = 0;
      }
    }

    // Per-instance LOD and matrix dirty flags (indexed by global instance id)
    this.instanceLastLod = new Int8Array(maxInstances);
    this.instanceLastLod.fill(-1);
    this.instanceMatrixDirty = new Uint8Array(maxInstances);

    this.matrices = {};

    for (const [unitName, { instancesAmount }] of Object.entries(units)) {
      this.matrices[unitName] = new Float32Array(instancesAmount * 16);
    }

    // One bounding sphere for the whole batch so object-level frustum culling
    // never discards the batch. Per-instance culling is still performed by
    // perObjectFrustumCulled using each base geometry's bounding sphere.
    this.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 100000);
  }

  update(camera: THREE.Camera): void {
    const camPos = _playerPos.setFromMatrixPosition(camera.matrixWorld);

    for (const [
      unitName,
      { lodDist, lodDistSq, unitDist },
    ] of Object.entries(this.lodInfo)) {
      const matrices = this.matrices[unitName];
      const instIds = this.instanceIds[unitName];
      const lodGeo = this.lodGeoIds[unitName];

      for (let i = 0; i < instIds.length; i++) {
        const instId = instIds[i];

        // 1. read matrix
        _mat.fromArray(matrices, i * 16);

        // 2. squared distance to camera (avoid Math.sqrt per instance here)
        const instancePos = _center.setFromMatrixPosition(_mat);
        const distSq = camPos.distanceToSquared(instancePos);

        // 3. pick LoD using precomputed squared thresholds
        let lod = 0;
        while (lod < lodDist.length && distSq > lodDistSq[lod]) lod++;

        // 4. switch geometry only when the LoD changes
        if (lod !== this.instanceLastLod[instId]) {
          this.setGeometryIdAt(instId, lodGeo[lod]!);
          this.instanceLastLod[instId] = lod;
        }

        // 5. upload matrix only when it was marked dirty by setMatrix()
        if (this.instanceMatrixDirty[instId] === 1) {
          this.setMatrixAt(instId, _mat);
          this.instanceMatrixDirty[instId] = 0;
        }

        // Real distance kept for the external API
        // (AnimationStateEvent.distance, getUnitInstanceDistance, stopDistance).
        unitDist[i] = Math.sqrt(distSq);
      }
    }

    this.updateMatrixWorld(true);
  }
  setMatrix(
    unitName: string,
    instanceIndex: number,
    matrix4: THREE.Matrix4
  ): THREE.Matrix4 | null {
    if (!this.matrices?.[unitName]) {
      console.error(`Unit ${unitName} does not exist.`);
      return null;
    }

    const matrices = this.matrices[unitName];
    const offset = instanceIndex * 16;
    if (offset < 0 || offset + 15 >= matrices.length) {
      console.error(
        `Instance index ${instanceIndex} is out of range for unit ${unitName}.`
      );
      return null;
    }

    matrix4.toArray(matrices, offset);

    const instId = this.instanceIds[unitName]![instanceIndex];
    this.instanceMatrixDirty[instId] = 1;

    return matrix4;
  }

  getMatrix(unitName: string, instanceIndex: number): THREE.Matrix4 | null {
    if (!this.matrices?.[unitName]) {
      console.error(`Unit ${unitName} does not exist.`);
      return null;
    }

    const matrices = this.matrices[unitName];
    const offset = instanceIndex * 16;
    if (offset < 0 || offset + 15 >= matrices.length) {
      console.error(
        `Instance index ${instanceIndex} is out of range for unit ${unitName}.`
      );
      return null;
    }

    const matrix4 = new THREE.Matrix4();

    return matrix4.fromArray(this.matrices[unitName], instanceIndex * 16);
  }

  setMapIndex(unitName: string, value: number): void {
    if (!(unitName in this.mapIndex)) {
      console.error(`Unit ${unitName} does not exist.`);
      return;
    }

    const instIds = this.instanceIds[unitName];
    const data = this.instanceMetaTexture.image.data as Float32Array;
    const width = this.instanceMetaTexture.image.width;

    for (let i = 0; i < instIds.length; i++) {
      const instId = instIds[i];
      const x = instId & 127;
      const y = instId >> 7;
      const offset = (y * width + x) * 4 + 1; // G channel
      data[offset] = value;
    }

    this.instanceMetaTexture.needsUpdate = true;
    this.mapIndex[unitName] = value;
  }

  getUnitInstancesAmount(unitName: string): number {
    if (!this.units[unitName]) {
      console.error(`Unit ${unitName} does not exist.`);
      return 0;
    }

    return this.units[unitName]!.instancesAmount;
  }

  getUnitInstanceDistance(
    unitName: string,
    instanceIndex: number
  ): number | undefined {
    if (!this.lodInfo?.[unitName]?.unitDist?.[instanceIndex]) {
      console.error(`Unit ${unitName} unitDist does not exist.`);
      return undefined;
    }

    return this.lodInfo[unitName]!.unitDist[instanceIndex];
  }
  unitLookAt(
    unitName: string,
    instanceIndex: number = 0,
    targetVector: THREE.Vector3 = new THREE.Vector3(0, 0, 0),
    rotationOffset: number = Math.PI
  ): void {
    if (!unitName || !targetVector) {
      console.warn(
        "UnitLookAt error! Set unitName, instanceIndex and targetVector"
      );
      return;
    }

    const matrix = this.getMatrix(unitName, instanceIndex);
    if (!matrix) return;

    const position = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();

    matrix.decompose(position, quaternion, scale);

    // Direction to camera/any other Vector3 object, flattened to XZ plane
    const dir = new THREE.Vector3()
      .subVectors(targetVector, position)
      .setY(0)
      .normalize();

    const lookAtMatrix = new THREE.Matrix4().lookAt(
      position,
      position.clone().add(dir),
      new THREE.Vector3(0, 1, 0) // World up
    );

    lookAtMatrix.multiply(
      new THREE.Matrix4().makeRotationY(rotationOffset)
    );

    const lookQuaternion = new THREE.Quaternion().setFromRotationMatrix(
      lookAtMatrix
    );

    const finalMatrix = new THREE.Matrix4();
    finalMatrix.compose(position, lookQuaternion, scale);

    this.setMatrix(unitName, instanceIndex, finalMatrix);
  }

  unitMoveTowards(
    unitName: string,
    instanceIndex: number,
    targetVector: THREE.Vector3,
    lerpFactor: number,
    stopDistance: number = 0,
    rotateToTarget: boolean = false
  ): void {
    if (!unitName || !targetVector) return;

    const dist = this.getUnitInstanceDistance(unitName, instanceIndex);
    if (stopDistance > 0 && dist !== undefined && dist <= stopDistance) return;

    const matrix = this.getMatrix(unitName, instanceIndex);
    if (!matrix) return;

    const pos = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    matrix.decompose(pos, quat, scale);

    // Keep original Y
    const currentY = pos.y;
    const xzTarget = new THREE.Vector3(
      targetVector.x,
      currentY,
      targetVector.z
    );

    // Horizontal lerp
    pos.lerp(xzTarget, lerpFactor);

    if (rotateToTarget) {
      const dir = new THREE.Vector3()
        .subVectors(xzTarget, pos)
        .setY(0)
        .normalize();

      const look = new THREE.Matrix4()
        .lookAt(pos, pos.clone().add(dir), new THREE.Vector3(0, 1, 0))
        .multiply(new THREE.Matrix4().makeRotationY(Math.PI));

      quat.setFromRotationMatrix(look);
    }

    const final = new THREE.Matrix4().compose(pos, quat, scale);
    this.setMatrix(unitName, instanceIndex, final);
  }

  /**
   * @param unitName
   * @param count
   * @param opts
   */
  placeGrid(unitName: string, count: number, opts: GridOptions = {}): void {
    const start = opts.start ?? new THREE.Vector3(0, 0, 0);
    const spacing = opts.spacing ?? new THREE.Vector3(600, 0, 600);
    const columns = opts.columns ?? Math.ceil(Math.sqrt(count));
    const scale = opts.scale ?? 200;
    const rot = opts.rot ?? new THREE.Euler(0, 0, 0);

    const pos = new THREE.Vector3();
    const scl = new THREE.Vector3(scale, scale, scale);
    const quat = new THREE.Quaternion().setFromEuler(rot);
    const mat = new THREE.Matrix4();

    for (let i = 0; i < count; i++) {
      const col = i % columns;
      const row = Math.floor(i / columns);

      pos
        .copy(start)
        .add(
          new THREE.Vector3(col * spacing.x, row * spacing.y, row * spacing.z)
        );

      mat.compose(pos, quat, scl);
      this.setMatrix(unitName, i, mat);
    }
  }
}

/**
 * Sort the 4 (skinIndex, skinWeight) pairs of every vertex by descending
 * weight, done once on the CPU at load time. After this call skinWeight.x is
 * the strongest weight and skinWeight.x + skinWeight.y are the two strongest,
 * so the vertex shader no longer needs a bubble-sort pass.
 */
export function sortSkinWeights(geometry: THREE.BufferGeometry): void {
  const skinIndexAttr = geometry.attributes.skinIndex;
  const skinWeightAttr = geometry.attributes.skinWeight;
  if (!skinIndexAttr || !skinWeightAttr) return;

  const count = skinIndexAttr.count;
  const idx = [0, 0, 0, 0];
  const w = [0, 0, 0, 0];

  for (let i = 0; i < count; i++) {
    idx[0] = skinIndexAttr.getComponent(i, 0);
    idx[1] = skinIndexAttr.getComponent(i, 1);
    idx[2] = skinIndexAttr.getComponent(i, 2);
    idx[3] = skinIndexAttr.getComponent(i, 3);
    w[0] = skinWeightAttr.getComponent(i, 0);
    w[1] = skinWeightAttr.getComponent(i, 1);
    w[2] = skinWeightAttr.getComponent(i, 2);
    w[3] = skinWeightAttr.getComponent(i, 3);

    // selection sort descending by weight (4 items, trivial cost)
    for (let a = 0; a < 4; a++) {
      let best = a;
      for (let b = a + 1; b < 4; b++) {
        if (w[b] > w[best]) best = b;
      }
      if (best !== a) {
        const tw = w[a];
        w[a] = w[best];
        w[best] = tw;
        const ti = idx[a];
        idx[a] = idx[best];
        idx[best] = ti;
      }
    }

    skinIndexAttr.setComponent(i, 0, idx[0]);
    skinIndexAttr.setComponent(i, 1, idx[1]);
    skinIndexAttr.setComponent(i, 2, idx[2]);
    skinIndexAttr.setComponent(i, 3, idx[3]);
    skinWeightAttr.setComponent(i, 0, w[0]);
    skinWeightAttr.setComponent(i, 1, w[1]);
    skinWeightAttr.setComponent(i, 2, w[2]);
    skinWeightAttr.setComponent(i, 3, w[3]);
  }

  skinIndexAttr.needsUpdate = true;
  skinWeightAttr.needsUpdate = true;
}

function countCapacity(units: UnitsConfig): {
  maxInstances: number;
  maxVertices: number;
  maxIndices: number;
} {
  let maxInstances = 0;
  let maxVertices = 0;
  let maxIndices = 0;

  for (const { geometries, instancesAmount = 0 } of Object.values(units)) {
    // exactly 1 instance per enemy
    maxInstances += instancesAmount;

    for (const geo of geometries) {
      maxVertices += geo.attributes.position.count;
      maxIndices += geo.index?.count ?? 0;
    }
  }

  return { maxInstances, maxVertices, maxIndices };
}