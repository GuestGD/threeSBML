import * as THREE from "three";
import type { GridOptions, LodUnitConfig, UnitsConfig } from "./types";

const _playerPos = new THREE.Vector3();
const _center = new THREE.Vector3();
const _mat = new THREE.Matrix4();

interface LodPair {
  geometryId: number;
  instanceId: number;
}

interface LodInfoUnit {
  lodBase: Int32Array;
  lodDist: Float32Array;
  lodCount: number;
  unitDist: Record<number, number>;
}

export class BatchedMeshLod extends THREE.BatchedMesh {
  units: UnitsConfig;
  lodPairs: Record<string, LodPair[]>;
  mapIndex: Record<string, number>;
  lodInfo: Record<string, LodInfoUnit>;
  matrices: Record<string, Float32Array>;

  constructor(units: UnitsConfig, material: THREE.Material) {
    const { maxInstances, maxVertices, maxIndices } = countCapacity(units);

    super(maxInstances, maxVertices, maxIndices, material);

    // This is used to set attributes per all lods of one unit easily. Global buffer (one Float32 for all vertices)
    const unitIndexBuf = new Uint8Array(maxVertices);
    const instanceIndexBuf = new Uint16Array(maxVertices);
    const mapIndexBuf = new Uint8Array(maxVertices);
    const instanceAmountBuf = new Uint16Array(maxVertices);

    let vertexCursor = 0;
    let globalInstanceCursor = 0;

    this.units = units;
    this.lodPairs = {};
    this.mapIndex = {};

    Object.entries(units).forEach(
      ([unitName, { geometries, instancesAmount = 0 }], unitIndex) => {
        this.units[unitName]!.startVertex = vertexCursor;
        this.units[unitName]!.unitTotalVertices = 0;

        this.lodPairs[unitName] = [];
        this.mapIndex[unitName] = unitIndex; // Initialize mapIndex for each unit

        let unitTotalVertices = 0;

        for (let i = 0; i < instancesAmount; i++) {
          for (const geom of geometries) {
            const cloned = geom.clone(); // IMPORTANT: clone
            const geomId = this.addGeometry(cloned);
            const instId = this.addInstance(geomId);
            this.lodPairs[unitName].push({
              geometryId: geomId,
              instanceId: instId,
            });

            const vc = geom.attributes.position.count;
            unitTotalVertices += vc;

            unitIndexBuf.fill(unitIndex, vertexCursor, vertexCursor + vc);

            instanceIndexBuf.fill(i, vertexCursor, vertexCursor + vc);

            mapIndexBuf.fill(unitIndex, vertexCursor, vertexCursor + vc);

            instanceAmountBuf.fill(
              instancesAmount,
              vertexCursor,
              vertexCursor + vc
            );

            vertexCursor += vc;
            globalInstanceCursor += 1;
          }
        }

        this.units[unitName]!.unitTotalVertices = unitTotalVertices;
      }
    );

    this.geometry.setAttribute(
      "unitIndex",
      new THREE.BufferAttribute(unitIndexBuf, 1, false)
    );
    this.geometry.setAttribute(
      "instanceIndex",
      new THREE.BufferAttribute(instanceIndexBuf, 1, false)
    );
    this.geometry.setAttribute(
      "mapIndex",
      new THREE.BufferAttribute(mapIndexBuf, 1, false)
    );
    this.geometry.setAttribute(
      "instancesAmount",
      new THREE.BufferAttribute(instanceAmountBuf, 1, false)
    );

    // FIX: needsUpdate belongs on the BufferAttribute, not on the TypedArray
    this.geometry.attributes.unitIndex.needsUpdate = true;
    this.geometry.attributes.instanceIndex.needsUpdate = true;
    this.geometry.attributes.mapIndex.needsUpdate = true;
    /* ------------------------------------------------------------- */
    /* ------------------------------------------------------------- */

    this.lodInfo = {};

    for (const [unitName, { distLod, instancesAmount }] of Object.entries(
      units
    )) {
      const lodCount = distLod.length + 1;
      this.lodInfo[unitName] = {
        lodBase: new Int32Array(instancesAmount), // base index for each instance - the same for all lods
        lodDist: new Float32Array(distLod), // distance thresholds
        lodCount,
        unitDist: {},
      };

      for (let i = 0; i < instancesAmount; i++) {
        this.lodInfo[unitName].lodBase[i] = i * lodCount;
      }
    }

    this.matrices = {};

    for (const [unitName, { instancesAmount }] of Object.entries(units)) {
      this.matrices[unitName] = new Float32Array(instancesAmount * 16);
    }

    this.material = material;
  }

  update(camera: THREE.Camera): void {
    const camPos = _playerPos.setFromMatrixPosition(camera.matrixWorld);

    for (const [
      unitName,
      { lodBase, lodDist, lodCount, unitDist },
    ] of Object.entries(this.lodInfo)) {
      const matrices = this.matrices[unitName];
      const pairs = this.lodPairs[unitName];

      for (let i = 0; i < lodBase.length; i++) {
        // 1. read matrix
        _mat.fromArray(matrices, i * 16);

        // 2. distance check
        const instancePos = _center.setFromMatrixPosition(_mat);

        const dist = camPos.distanceTo(instancePos);

        // 3. pick LoD
        let lod = 0;
        while (lod < lodDist.length && dist > lodDist[lod]) lod++;

        // 4. absolute index in pairs array
        const absIndex = lodBase[i] + lod;

        // 5. set matrix for the chosen LoD instance
        const { instanceId } = pairs[absIndex];
        this.setMatrixAt(instanceId, _mat);

        unitDist[i] = dist; // Update every unit current distance

        // 6. hide the rest
        for (let l = 0; l < lodCount; l++) {
          const other = pairs[lodBase[i] + l].instanceId;
          this.setVisibleAt(other, l === lod);
        }
      }
    }

    this.updateMatrixWorld(true);

    this.computeBoundingBox();
    this.computeBoundingSphere();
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

    const unitStartVertex = this.units[unitName]!.startVertex!;
    const unitTotalVertices = this.units[unitName]!.unitTotalVertices!;
    const unitEndVertex = unitStartVertex + unitTotalVertices;

    const mapIndexAttr = this.geometry.attributes.mapIndex
      .array as Uint8Array;
    mapIndexAttr.fill(value, unitStartVertex, unitEndVertex);

    this.geometry.attributes.mapIndex.needsUpdate = true;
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

function countCapacity(units: UnitsConfig): {
  maxInstances: number;
  maxVertices: number;
  maxIndices: number;
} {
  let maxInstances = 0;

  for (const { geometries, instancesAmount = 0 } of Object.values(units)) {
    maxInstances += instancesAmount * geometries.length;
  }

  // sum vertices & indices across all clones
  let maxVertices = 0;
  let maxIndices = 0;
  for (const { geometries, instancesAmount = 0 } of Object.values(units)) {
    for (const geo of geometries) {
      maxVertices += geo.attributes.position.count * instancesAmount;
      maxIndices += (geo.index?.count ?? 0) * instancesAmount;
    }
  }

  return { maxInstances, maxVertices, maxIndices };
}