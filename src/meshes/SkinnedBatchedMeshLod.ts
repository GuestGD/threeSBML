import * as THREE from "three";
import type { CombinedBakedAnimations } from "../animation/SkeletonAnimationBaker";
import { BonePoseBlender } from "../animation/BonePoseBlender";
import { BatchedSkinnedMaterial } from "../materials/BatchedSkinnedMaterial";

export interface GridLayoutInfo {
  cols: number;
  rows: number;
  gridWidth: number;
  gridDepth: number;
  totalEnemies: number;
}

const INSTANCE_DATA_TEX_WIDTH = 256;
const UP_AXIS = new THREE.Vector3(0, 1, 0);
/** How many simultaneous localized crossfade poses can be blended per frame. */
const DYNAMIC_POSE_POOL_ROWS = 96;

export class SkinnedBatchedMeshLod extends THREE.BatchedMesh {
  public readonly totalEnemies: number;
  public readonly gridInfo: GridLayoutInfo;
  /** Builds hierarchy-correct crossfade poses for nearby enemies. */
  public readonly poseBlender: BonePoseBlender;

  // SoA transform & metadata arrays
  public readonly posX: Float32Array;
  public readonly posY: Float32Array;
  public readonly posZ: Float32Array;
  public readonly rotY: Float32Array;
  public readonly scaleVal: Float32Array;
  public readonly footOffset: Float32Array;
  public readonly enemyType: Uint8Array;
  public readonly texLayer: Uint8Array;
  public readonly currentLod: Uint8Array;
  public readonly matrixDirty: Uint8Array;

  /** Visible/assigned LOD breakdown updated every frame by updateLodAndSync */
  public readonly lodCounts: Uint32Array;

  private readonly lodGeomIds: number[][];
  private readonly lodDistSqByType: Float32Array[];

  private readonly instanceDataArray: Float32Array;
  private readonly instanceDataTexture: THREE.DataTexture;
  private readonly skinnedMaterial: BatchedSkinnedMaterial;

  // Reusable scratch objects (Zero-GC hot path)
  private readonly _tempPos = new THREE.Vector3();
  private readonly _tempQuat = new THREE.Quaternion();
  private readonly _tempScale = new THREE.Vector3();
  private readonly _tempMat = new THREE.Matrix4();

  constructor(
    baked: CombinedBakedAnimations,
    enemiesDiffuseArray: THREE.CompressedTexture,
    enemiesPerType: number,
    spacing: number,
  ) {
    const typeCount = baked.rigs.length;
    const totalEnemies = enemiesPerType * typeCount;

    let maxVertexCount = 0;
    let maxIndexCount = 0;
    for (let r = 0; r < typeCount; r++) {
      const geos = baked.rigs[r].lodGeometries;
      for (let l = 0; l < geos.length; l++) {
        maxVertexCount += geos[l].getAttribute("position").count;
        const index = geos[l].index;
        maxIndexCount += index ? index.count : 0;
      }
    }

    const texHeight = Math.max(
      1,
      Math.ceil((totalEnemies * 2) / INSTANCE_DATA_TEX_WIDTH),
    );
    const instanceDataArray = new Float32Array(
      INSTANCE_DATA_TEX_WIDTH * texHeight * 4,
    );
    const instanceDataTexture = new THREE.DataTexture(
      instanceDataArray,
      INSTANCE_DATA_TEX_WIDTH,
      texHeight,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    instanceDataTexture.name = "batchedInstanceDataTexture";
    instanceDataTexture.minFilter = THREE.NearestFilter;
    instanceDataTexture.magFilter = THREE.NearestFilter;
    instanceDataTexture.generateMipmaps = false;
    instanceDataTexture.flipY = false;
    instanceDataTexture.needsUpdate = true;

    const poseBlender = new BonePoseBlender(
      baked,
      Math.max(1, Math.min(totalEnemies, DYNAMIC_POSE_POOL_ROWS)),
    );

    const material = new BatchedSkinnedMaterial({
      map: enemiesDiffuseArray,
      boneTexture: baked.boneTexture,
      dynamicBoneTexture: poseBlender.texture,
      staticBoneRows: Math.max(1, baked.totalFrames),
      instanceDataTexture,
      instanceDataTexWidth: INSTANCE_DATA_TEX_WIDTH,
      roughness: 0.78,
      metalness: 0.08,
      envMapIntensity: 0.9,
    });

    super(totalEnemies, maxVertexCount, maxIndexCount, material);

    this.totalEnemies = totalEnemies;
    this.poseBlender = poseBlender;
    this.instanceDataArray = instanceDataArray;
    this.instanceDataTexture = instanceDataTexture;
    this.skinnedMaterial = material;

    // Keep outer BatchedMesh always active so per-instance frustum culling works cleanly
    this.frustumCulled = false;
    this.perObjectFrustumCulled = true;
    this.sortObjects = false;

    this.posX = new Float32Array(totalEnemies);
    this.posY = new Float32Array(totalEnemies);
    this.posZ = new Float32Array(totalEnemies);
    this.rotY = new Float32Array(totalEnemies);
    this.scaleVal = new Float32Array(totalEnemies);
    this.footOffset = new Float32Array(totalEnemies);
    this.enemyType = new Uint8Array(totalEnemies);
    this.texLayer = new Uint8Array(totalEnemies);
    this.currentLod = new Uint8Array(totalEnemies);
    this.matrixDirty = new Uint8Array(totalEnemies);

    this.lodDistSqByType = [];
    this.lodGeomIds = [];

    let maxLodCount = 1;
    for (let r = 0; r < typeCount; r++) {
      const rig = baked.rigs[r];
      if (rig.lodGeometries.length > maxLodCount) {
        maxLodCount = rig.lodGeometries.length;
      }

      const distSq = new Float32Array(rig.lodDistances.length);
      for (let l = 0; l < rig.lodDistances.length; l++) {
        distSq[l] = rig.lodDistances[l] * rig.lodDistances[l];
      }
      this.lodDistSqByType.push(distSq);

      const ids: number[] = [];
      for (let l = 0; l < rig.lodGeometries.length; l++) {
        ids.push(this.addGeometry(rig.lodGeometries[l]));
      }
      this.lodGeomIds.push(ids);
    }

    this.lodCounts = new Uint32Array(maxLodCount);

    // Compute square-ish grid with rows of 3-enemy triplets (mutant, soldier, zombie)
    const groupsPerRow = Math.max(
      1,
      Math.round(Math.sqrt(totalEnemies) / typeCount),
    );
    const cols = groupsPerRow * typeCount;
    const rows = Math.ceil(totalEnemies / cols);
    const gridWidth = Math.max(0, (cols - 1) * spacing);
    const gridDepth = Math.max(0, (rows - 1) * spacing);

    this.gridInfo = {
      cols,
      rows,
      gridWidth,
      gridDepth,
      totalEnemies,
    };

    const halfCols = (cols - 1) * 0.5;
    const halfRows = (rows - 1) * 0.5;

    for (let i = 0; i < totalEnemies; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const typeIdx = col % typeCount;
      const rig = baked.rigs[typeIdx];

      const x = (col - halfCols) * spacing;
      const z = (row - halfRows) * spacing;

      const instId = this.addInstance(this.lodGeomIds[typeIdx][0]);

      this.posX[instId] = x;
      this.posY[instId] = 0;
      this.posZ[instId] = z;
      this.rotY[instId] = 0;
      this.scaleVal[instId] = rig.worldScale;
      this.footOffset[instId] = rig.footOffset;
      this.enemyType[instId] = typeIdx;
      this.texLayer[instId] = rig.def.texLayer;
      this.currentLod[instId] = 0;
      this.matrixDirty[instId] = 1;

      const initialDance = rig.clips.dance;
      this.writeInstanceAnim(
        instId,
        initialDance.frameOffset,
        initialDance.frameOffset,
        1.0,
      );
    }

    // Flush initial matrices
    this.syncDirtyMatrices();
  }

  public markTransformDirty(instanceId: number): void {
    this.matrixDirty[instanceId] = 1;
  }

  public writeInstanceAnim(
    instanceId: number,
    prevFrame: number,
    currFrame: number,
    blendWeight: number,
  ): void {
    const base = instanceId * 8; // 2 RGBA texels = 8 floats
    const arr = this.instanceDataArray;

    arr[base + 0] = prevFrame;
    arr[base + 1] = currFrame;
    arr[base + 2] = blendWeight;
    arr[base + 3] = this.enemyType[instanceId];

    arr[base + 4] = this.texLayer[instanceId];
    arr[base + 5] = 0;
    arr[base + 6] = 0;
    arr[base + 7] = 0;
  }

  public updateLodAndSync(cameraPos: THREE.Vector3): void {
    const cx = cameraPos.x;
    const cy = cameraPos.y;
    const cz = cameraPos.z;

    this.lodCounts.fill(0);

    for (let i = 0; i < this.totalEnemies; i++) {
      const dx = this.posX[i] - cx;
      const dy = this.posY[i] - cy;
      const dz = this.posZ[i] - cz;
      const distSq = dx * dx + dy * dy + dz * dz;

      const typeIdx = this.enemyType[i];
      const thresholds = this.lodDistSqByType[typeIdx];

      // Find the first distance threshold the instance is inside of. When it
      // is beyond every threshold, it uses the last (lowest detail) LOD.
      let targetLod = thresholds.length;
      for (let l = 0; l < thresholds.length; l++) {
        if (distSq <= thresholds[l]) {
          targetLod = l;
          break;
        }
      }
      this.lodCounts[targetLod]++;

      if (targetLod !== this.currentLod[i]) {
        this.currentLod[i] = targetLod;
        this.setGeometryIdAt(i, this.lodGeomIds[typeIdx][targetLod]);
      }
    }

    this.syncDirtyMatrices();
    this.instanceDataTexture.needsUpdate = true;
  }

  private syncDirtyMatrices(): void {
    for (let i = 0; i < this.totalEnemies; i++) {
      if (this.matrixDirty[i] === 0) continue;
      this.matrixDirty[i] = 0;

      this._tempPos.set(
        this.posX[i],
        this.posY[i] + this.footOffset[i],
        this.posZ[i],
      );
      this._tempQuat.setFromAxisAngle(UP_AXIS, this.rotY[i]);
      this._tempScale.setScalar(this.scaleVal[i]);
      this._tempMat.compose(this._tempPos, this._tempQuat, this._tempScale);
      this.setMatrixAt(i, this._tempMat);
    }
  }

  public override dispose(): this {
    this.poseBlender.dispose();
    this.instanceDataTexture.dispose();
    this.skinnedMaterial.dispose();
    super.dispose();
    return this;
  }
}