import * as THREE from "three";
import { AI_CONFIG } from "../config/aiConfig";
import {
  ANIMATION_CONFIG,
  INSTANCE_DATA_TEX_MASK,
  INSTANCE_DATA_TEX_SHIFT,
  INSTANCE_DATA_TEX_WIDTH,
} from "../config/animationConfig";
import {
  ANIM_STATE_COUNT,
  ANIM_STATE_INDEX,
  ENEMY_ANIM_STATES,
} from "../config/enemiesConfig";
import { LOD_CONFIG } from "../config/lodConfig";
import { HILL_CONFIG, computeEnemyGridDimensions } from "../config/worldConfig";
import {
  getLodInfluenceCount,
  resolveLodDistances,
  type CombinedBakedAnimations,
} from "../animation/SkeletonAnimationBaker";
import { BonePoseBlender } from "../animation/BonePoseBlender";
import { createBatchedSkinnedMaterial } from "../materials/BatchedSkinnedMaterial";
import { SpatialChunkGrid } from "./SpatialChunkGrid";

export interface GridLayoutInfo {
  cols: number;
  rows: number;
  gridWidth: number;
  gridDepth: number;
  totalEnemies: number;
}

const UP_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * In-place Hoare Quickselect: partitions `order[0..count-1]` so that the `k`
 * smallest `distSq[order[i]]` elements sit in `order[0..k-1]`. Zero allocations.
 */
export function partitionNearestIndices(
  order: Int32Array,
  distSq: Float32Array,
  count: number,
  k: number,
): void {
  if (k <= 0 || k >= count) return;
  let left = 0;
  let right = count - 1;
  const target = k - 1;

  while (left < right) {
    const mid = (left + right) >>> 1;
    const pivotIdx = order[mid];
    order[mid] = order[left];
    order[left] = pivotIdx;
    const pivot = distSq[pivotIdx];

    let i = left - 1;
    let j = right + 1;
    while (true) {
      do {
        i++;
      } while (distSq[order[i]] < pivot);
      do {
        j--;
      } while (distSq[order[j]] > pivot);
      if (i >= j) break;
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }

    if (j < target) {
      left = j + 1;
    } else {
      right = j;
    }
  }
}

function flushDirtyRowRanges(
  texture: THREE.DataTexture,
  rowMinCol: Int16Array,
  rowMaxCol: Int16Array,
): void {
  texture.clearUpdateRanges();
  for (let row = 0; row < rowMinCol.length; row++) {
    const minC = rowMinCol[row];
    const maxC = rowMaxCol[row];
    if (maxC >= minC) {
      const startTexel = row * INSTANCE_DATA_TEX_WIDTH + minC;
      texture.addUpdateRange(startTexel * 4, (maxC - minC + 1) * 4);
      rowMinCol[row] = INSTANCE_DATA_TEX_WIDTH;
      rowMaxCol[row] = -1;
    }
  }
  texture.needsUpdate = true;
}

export class SkinnedBatchedMeshLod extends THREE.Group {
  public readonly totalEnemies: number;
  public readonly gridInfo: GridLayoutInfo;
  public readonly poseBlender: BonePoseBlender;
  public readonly chunks: SpatialChunkGrid;
  public readonly bgLod: number;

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
  public readonly assignedSlot: Int32Array;

  public readonly lodCounts: Uint32Array;
  public readonly masterAnimData: Float32Array;

  public elapsed = 0;

  private readonly lodMeshes: THREE.BatchedMesh[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly geomIdByTypeLod: number[][] = [];
  private readonly defaultGeomIdByLod: number[] = [];

  private readonly lodDistSqByType: Float32Array[];

  private readonly boneTexture: THREE.DataTexture;
  private readonly timeUniform = { value: 0 };
  private readonly clipDescUniform: { value: Float32Array };
  private instanceTexturePrimed = false;

  private readonly compactInstanceDataArray: Float32Array[] = [];
  private readonly compactInstanceDataTexture: THREE.DataTexture[] = [];
  private readonly compactRowMinCol: Int16Array[] = [];
  private readonly compactRowMaxCol: Int16Array[] = [];
  private readonly compactHasDirtyRows: Uint8Array;
  private readonly compactCapacity: number[] = [];
  private readonly slotGeometryId: Int32Array[] = [];
  private readonly freeSlots: Int32Array[] = [];
  private readonly freeTop: number[] = [];
  private readonly crossfadeByLod: Uint8Array;

  private readonly bgInstanceDataArray!: Float32Array;
  private readonly bgInstanceDataTexture!: THREE.DataTexture;
  private readonly bgRowMinCol!: Int16Array;
  private readonly bgRowMaxCol!: Int16Array;
  private bgHasDirtyRows = false;
  private readonly bgVisible: Uint8Array;
  private readonly bgMatrixDirty: Uint8Array;

  private readonly dirtyMatrixList: Int32Array;
  private dirtyMatrixCount = 0;

  private readonly _tempPos = new THREE.Vector3();
  private readonly _tempQuat = new THREE.Quaternion();
  private readonly _tempScale = new THREE.Vector3();
  private readonly _tempMat = new THREE.Matrix4();
  private readonly _chunkBox = new THREE.Box3();
  private readonly _projScreenMatrix = new THREE.Matrix4();
  private readonly _frustum = new THREE.Frustum();

  private readonly candIdx: Int32Array[] = [];
  private readonly candDistSq: Float32Array[] = [];
  private readonly candOrder: Int32Array[] = [];
  private readonly candUseOrder: Uint8Array;
  private readonly candCount: Int32Array;
  private readonly acceptedCount: Int32Array;
  private readonly maxCompactDistSq: number;

  constructor(
    baked: CombinedBakedAnimations,
    enemiesDiffuseArray: THREE.CompressedTexture,
    enemiesPerType: number,
    spacing: number,
    isTouch: boolean,
    minWorldSize = 0,
  ) {
    super();

    const typeCount = baked.rigs.length;
    const totalEnemies = enemiesPerType * typeCount;
    this.totalEnemies = totalEnemies;
    this.boneTexture = baked.boneTexture;

    const gridDims = computeEnemyGridDimensions(enemiesPerType, typeCount, spacing);
    const { cols, rows, gridWidth, gridDepth } = gridDims;
    this.gridInfo = { cols, rows, gridWidth, gridDepth, totalEnemies };

    this.chunks = new SpatialChunkGrid(
      totalEnemies,
      gridWidth,
      gridDepth,
      minWorldSize,
    );

    let maxLod = 1;
    for (let t = 0; t < typeCount; t++) {
      maxLod = Math.max(maxLod, baked.rigs[t].lodGeometries.length);
    }
    this.bgLod = maxLod - 1;

    this.candUseOrder = new Uint8Array(Math.max(1, this.bgLod));
    this.candCount = new Int32Array(Math.max(1, this.bgLod));
    this.acceptedCount = new Int32Array(Math.max(1, this.bgLod));
    this.compactHasDirtyRows = new Uint8Array(Math.max(1, this.bgLod));
    this.crossfadeByLod = new Uint8Array(maxLod);

    this.lodDistSqByType = [];
    for (let t = 0; t < typeCount; t++) {
      const resolved = resolveLodDistances(
        baked.rigs[t].def.lodDistances,
        maxLod,
      );
      const distSq = new Float32Array(resolved.length);
      for (let l = 0; l < distSq.length; l++) {
        const d = resolved[l];
        distSq[l] = d * d;
      }
      this.lodDistSqByType.push(distSq);
    }

    let maxCompactDistSq = 0;
    if (this.bgLod > 0) {
      let maxThreshold = 0;
      for (let t = 0; t < typeCount; t++) {
        const thresholds = this.lodDistSqByType[t];
        const lastIdx = Math.min(this.bgLod - 1, thresholds.length - 1);
        maxThreshold = Math.max(maxThreshold, thresholds[lastIdx]);
      }
      const hysteresis = Math.max(
        LOD_CONFIG.minHysteresisFactor,
        LOD_CONFIG.hysteresisFactor,
      );
      maxCompactDistSq = maxThreshold / hysteresis + 1;
    }
    this.maxCompactDistSq = maxCompactDistSq;

    const poseBlender = new BonePoseBlender(
      baked,
      Math.min(totalEnemies, baked.dynamicRowCount),
    );
    this.poseBlender = poseBlender;

    for (let t = 0; t < typeCount; t++) {
      this.geomIdByTypeLod.push(new Array<number>(maxLod).fill(-1));
    }

    const clipDesc = new Float32Array(typeCount * ANIM_STATE_COUNT * 4);
    for (let t = 0; t < typeCount; t++) {
      const rig = baked.rigs[t];
      for (let s = 0; s < ANIM_STATE_COUNT; s++) {
        const clip = rig.clips[ENEMY_ANIM_STATES[s]];
        const o = (t * ANIM_STATE_COUNT + s) * 4;
        clipDesc[o + 0] = clip.frameOffset;
        clipDesc[o + 1] = Math.max(0, clip.frameCount - 1);
        clipDesc[o + 2] = Math.max(
          clip.duration,
          ANIMATION_CONFIG.minPlaybackDurationSec,
        );
        clipDesc[o + 3] = clip.loop ? 1 : 0;
      }
    }
    this.clipDescUniform = { value: clipDesc };

    const tierConfigs = LOD_CONFIG.tiers;

    for (let lod = 0; lod < maxLod; lod++) {
      let maxVertexCount = 0;
      let maxIndexCount = 0;
      let typesAtLod = 0;
      for (let t = 0; t < typeCount; t++) {
        const rigGeos = baked.rigs[t].lodGeometries;
        const geo = rigGeos[Math.min(lod, rigGeos.length - 1)];
        if (!geo) continue;
        maxVertexCount += geo.getAttribute("position").count;
        const index = geo.index;
        maxIndexCount += index ? index.count : 0;
        typesAtLod++;
      }
      if (typesAtLod === 0) continue;

      const tierCfg = tierConfigs[Math.min(lod, tierConfigs.length - 1)];
      const tier = tierCfg.material;
      const influenceCount = getLodInfluenceCount(lod);
      const isCompact = lod < this.bgLod;
      const useDynamicPose = isCompact && tierCfg.crossfade;
      this.crossfadeByLod[lod] = useDynamicPose ? 1 : 0;

      const rawBudget = isTouch ? tierCfg.mobileBudget : tierCfg.desktopBudget;
      const capacity = isCompact
        ? Math.min(totalEnemies, rawBudget ?? totalEnemies)
        : totalEnemies;

      let instTex: THREE.DataTexture;
      let texHeight = 1;
      let dataArray: Float32Array;
      if (isCompact) {
        texHeight = Math.max(1, Math.ceil(capacity / INSTANCE_DATA_TEX_WIDTH));
        dataArray = new Float32Array(INSTANCE_DATA_TEX_WIDTH * texHeight * 4);
        instTex = new THREE.DataTexture(
          dataArray,
          INSTANCE_DATA_TEX_WIDTH,
          texHeight,
          THREE.RGBAFormat,
          THREE.FloatType,
        );
        instTex.name = `${LOD_CONFIG.names.compactInstanceTexPrefix}${lod}`;
        instTex.minFilter = THREE.NearestFilter;
        instTex.magFilter = THREE.NearestFilter;
        instTex.generateMipmaps = false;
        instTex.flipY = false;
        instTex.needsUpdate = true;
      } else {
        texHeight = Math.max(1, Math.ceil(totalEnemies / INSTANCE_DATA_TEX_WIDTH));
        dataArray = new Float32Array(INSTANCE_DATA_TEX_WIDTH * texHeight * 4);
        instTex = new THREE.DataTexture(
          dataArray,
          INSTANCE_DATA_TEX_WIDTH,
          texHeight,
          THREE.RGBAFormat,
          THREE.FloatType,
        );
        instTex.name = LOD_CONFIG.names.bgInstanceTex;
        instTex.minFilter = THREE.NearestFilter;
        instTex.magFilter = THREE.NearestFilter;
        instTex.generateMipmaps = false;
        instTex.flipY = false;
        instTex.needsUpdate = true;
      }

      const material = createBatchedSkinnedMaterial({
        map: enemiesDiffuseArray,
        boneTexture: baked.boneTexture,
        instanceDataTexture: instTex,
        influenceCount,
        useDynamicPose,
        typeCount,
        stateCount: ANIM_STATE_COUNT,
        timeUniform: this.timeUniform,
        clipDescUniform: this.clipDescUniform,
        tier,
        color: tierCfg.color,
        roughness: tierCfg.roughness,
        metalness: tierCfg.metalness,
        envMapIntensity: tierCfg.envMapIntensity,
      });
      this.materials.push(material);

      const mesh = new THREE.BatchedMesh(
        Math.max(1, capacity),
        Math.max(1, maxVertexCount),
        Math.max(1, maxIndexCount),
        material,
      );
      mesh.frustumCulled = false;
      mesh.perObjectFrustumCulled = false;
      mesh.sortObjects = false;
      mesh.name = `${LOD_CONFIG.names.batchedEnemyPrefix}${lod}`;

      let defaultGeomId = -1;
      for (let t = 0; t < typeCount; t++) {
        const rigGeos = baked.rigs[t].lodGeometries;
        const geo = rigGeos[Math.min(lod, rigGeos.length - 1)];
        if (!geo) continue;
        const id = mesh.addGeometry(geo);
        this.geomIdByTypeLod[t][lod] = id;
        if (defaultGeomId < 0) defaultGeomId = id;
      }

      this.lodMeshes.push(mesh);
      this.defaultGeomIdByLod.push(defaultGeomId);
      this.add(mesh);

      if (isCompact) {
        if (useDynamicPose && poseBlender.rowCount < capacity) {
          console.warn(
            `[SkinnedBatchedMeshLod] dynamicPoseRows (${poseBlender.rowCount}) is smaller ` +
              `than LOD${lod} crossfade budget (${capacity}); excess transitions will hard-cut.`,
          );
        }

        this.compactCapacity.push(capacity);
        this.compactInstanceDataArray.push(dataArray);
        this.compactInstanceDataTexture.push(instTex);
        this.compactRowMinCol.push(new Int16Array(texHeight).fill(INSTANCE_DATA_TEX_WIDTH));
        this.compactRowMaxCol.push(new Int16Array(texHeight).fill(-1));
        this.slotGeometryId.push(new Int32Array(capacity).fill(defaultGeomId));
        this.freeSlots.push(new Int32Array(capacity));
        for (let s = 0; s < capacity; s++) this.freeSlots[this.freeSlots.length - 1][s] = capacity - 1 - s;
        this.freeTop.push(capacity);

        for (let s = 0; s < capacity; s++) {
          mesh.addInstance(defaultGeomId);
          mesh.setVisibleAt(s, false);
        }

        this.candIdx.push(new Int32Array(totalEnemies));
        this.candDistSq.push(new Float32Array(totalEnemies));
        this.candOrder.push(new Int32Array(totalEnemies));
      } else {
        this.bgInstanceDataArray = dataArray;
        this.bgInstanceDataTexture = instTex;
        this.bgRowMinCol = new Int16Array(texHeight).fill(INSTANCE_DATA_TEX_WIDTH);
        this.bgRowMaxCol = new Int16Array(texHeight).fill(-1);

        for (let i = 0; i < totalEnemies; i++) {
          const col = i % cols;
          const typeIdx = col % typeCount;
          const gid = this.geomIdByTypeLod[typeIdx][lod];
          const geomId = gid >= 0 ? gid : defaultGeomId;
          mesh.addInstance(geomId);
          mesh.setVisibleAt(i, false);
        }
      }
    }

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
    this.bgVisible = new Uint8Array(totalEnemies);
    this.bgMatrixDirty = new Uint8Array(totalEnemies);
    this.assignedSlot = new Int32Array(totalEnemies);
    this.assignedSlot.fill(-1);
    this.lodCounts = new Uint32Array(this.lodMeshes.length);
    this.masterAnimData = new Float32Array(totalEnemies * 4);
    this.dirtyMatrixList = new Int32Array(totalEnemies);

    const halfCols = (cols - 1) * 0.5;
    const halfRows = (rows - 1) * 0.5;
    const defaultAnimDesc = ANIM_STATE_INDEX[AI_CONFIG.initialState];

    for (let i = 0; i < totalEnemies; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const typeIdx = col % typeCount;
      const rig = baked.rigs[typeIdx];

      const x = (col - halfCols) * spacing;
      const z = (row - halfRows) * spacing;

      this.posX[i] = x;
      this.posY[i] = 0;
      this.posZ[i] = z;
      this.rotY[i] = 0;
      this.scaleVal[i] = rig.worldScale;
      this.footOffset[i] = rig.footOffset;
      this.enemyType[i] = typeIdx;
      this.texLayer[i] = rig.def.texLayer;
      this.currentLod[i] = this.bgLod;

      this.chunks.insert(i, x, z);

      this._tempPos.set(x, this.footOffset[i], z);
      this._tempQuat.setFromAxisAngle(UP_AXIS, 0);
      this._tempScale.setScalar(this.scaleVal[i]);
      this._tempMat.compose(this._tempPos, this._tempQuat, this._tempScale);
      this.lodMeshes[this.bgLod].setMatrixAt(i, this._tempMat);
      this.matrixDirty[i] = 0;

      const base = i * 4;
      this.masterAnimData[base + 0] = -1;
      this.masterAnimData[base + 1] = 0;
      this.masterAnimData[base + 2] = typeIdx * ANIM_STATE_COUNT + defaultAnimDesc;
      this.masterAnimData[base + 3] = this.texLayer[i];
      this.bgInstanceDataArray[base + 0] = -1;
      this.bgInstanceDataArray[base + 1] = 0;
      this.bgInstanceDataArray[base + 2] = typeIdx * ANIM_STATE_COUNT + defaultAnimDesc;
      this.bgInstanceDataArray[base + 3] = this.texLayer[i];
    }

    this.lodCounts.fill(0);
    this.lodCounts[this.bgLod] = totalEnemies;

    this.syncDirtyMatrices();
  }

  public supportsCrossfade(lod: number): boolean {
    return this.crossfadeByLod[lod] === 1;
  }

  public get maxCrossfadeCandidates(): number {
    let sum = 0;
    for (let lod = 0; lod < this.compactCapacity.length; lod++) {
      if (this.crossfadeByLod[lod] === 1) {
        sum += this.compactCapacity[lod];
      }
    }
    return sum;
  }

  public syncBgChunkVisibility(enemyId: number, chunkId: number): void {
    if (chunkId < 0 || this.currentLod[enemyId] !== this.bgLod) return;
    this.setBgVisible(enemyId, this.chunks.chunkVisible[chunkId] === 1);
  }

  private setBgVisible(enemyId: number, visible: boolean): void {
    const v = visible ? 1 : 0;
    if (this.bgVisible[enemyId] === v) return;
    this.bgVisible[enemyId] = v;
    this.lodMeshes[this.bgLod].setVisibleAt(enemyId, visible);
  }

  private markCompactAnimTexelDirty(lod: number, slot: number): void {
    const row = slot >>> INSTANCE_DATA_TEX_SHIFT;
    const col = slot & INSTANCE_DATA_TEX_MASK;
    const minCols = this.compactRowMinCol[lod];
    const maxCols = this.compactRowMaxCol[lod];
    if (col < minCols[row]) minCols[row] = col;
    if (col > maxCols[row]) maxCols[row] = col;
    this.compactHasDirtyRows[lod] = 1;
  }

  private markBgAnimTexelDirty(enemyId: number): void {
    const row = enemyId >>> INSTANCE_DATA_TEX_SHIFT;
    const col = enemyId & INSTANCE_DATA_TEX_MASK;
    if (col < this.bgRowMinCol[row]) this.bgRowMinCol[row] = col;
    if (col > this.bgRowMaxCol[row]) this.bgRowMaxCol[row] = col;
    this.bgHasDirtyRows = true;
  }

  private syncEnemyToBgAnimData(enemyId: number): void {
    const base = enemyId * 4;
    const master = this.masterAnimData;
    const bg = this.bgInstanceDataArray;
    const dynRow = this.crossfadeByLod[this.bgLod] === 1 ? master[base + 0] : -1;
    if (
      bg[base + 0] === dynRow &&
      bg[base + 1] === master[base + 1] &&
      bg[base + 2] === master[base + 2] &&
      bg[base + 3] === master[base + 3]
    ) {
      return;
    }
    bg[base + 0] = dynRow;
    bg[base + 1] = master[base + 1];
    bg[base + 2] = master[base + 2];
    bg[base + 3] = master[base + 3];
    this.markBgAnimTexelDirty(enemyId);
  }

  private queueMatrixSync(instanceId: number): void {
    if (this.matrixDirty[instanceId] === 0) {
      this.matrixDirty[instanceId] = 1;
      this.dirtyMatrixList[this.dirtyMatrixCount++] = instanceId;
    }
  }

  public markTransformDirty(instanceId: number): void {
    this.bgMatrixDirty[instanceId] = 1;
    this.queueMatrixSync(instanceId);
  }

  public advanceTime(dt: number): void {
    const d = Math.min(dt, ANIMATION_CONFIG.maxFrameDt);
    if (d > 0) this.elapsed += d;
    this.timeUniform.value = this.elapsed;
    if (this.instanceTexturePrimed) {
      for (let lod = 0; lod < this.compactInstanceDataTexture.length; lod++) {
        this.compactInstanceDataTexture[lod].clearUpdateRanges();
      }
      this.bgInstanceDataTexture.clearUpdateRanges();
    }
  }

  public primeRender(renderer: THREE.WebGLRenderer): void {
    renderer.initTexture(this.boneTexture);
    for (let lod = 0; lod < this.compactInstanceDataTexture.length; lod++) {
      renderer.initTexture(this.compactInstanceDataTexture[lod]);
      this.compactRowMinCol[lod].fill(INSTANCE_DATA_TEX_WIDTH);
      this.compactRowMaxCol[lod].fill(-1);
      this.compactHasDirtyRows[lod] = 0;
    }
    renderer.initTexture(this.bgInstanceDataTexture);
    this.bgRowMinCol.fill(INSTANCE_DATA_TEX_WIDTH);
    this.bgRowMaxCol.fill(-1);
    this.bgHasDirtyRows = false;
    this.instanceTexturePrimed = true;
  }

  public writeInstanceAnim(
    enemyId: number,
    dynamicRow: number,
    startTime: number,
    descriptorIndex: number,
    texLayer: number,
  ): void {
    const base = enemyId * 4;
    const arr = this.masterAnimData;
    arr[base + 0] = dynamicRow;
    arr[base + 1] = startTime;
    arr[base + 2] = descriptorIndex;
    arr[base + 3] = texLayer;

    const lod = this.currentLod[enemyId];
    if (lod < this.bgLod) {
      const slot = this.assignedSlot[enemyId];
      if (slot >= 0) {
        const cbase = slot * 4;
        const carr = this.compactInstanceDataArray[lod];
        carr[cbase + 0] = dynamicRow;
        carr[cbase + 1] = startTime;
        carr[cbase + 2] = descriptorIndex;
        carr[cbase + 3] = texLayer;
        this.markCompactAnimTexelDirty(lod, slot);
      }
    } else {
      const bbase = enemyId * 4;
      this.bgInstanceDataArray[bbase + 0] = dynamicRow;
      this.bgInstanceDataArray[bbase + 1] = startTime;
      this.bgInstanceDataArray[bbase + 2] = descriptorIndex;
      this.bgInstanceDataArray[bbase + 3] = texLayer;
      this.markBgAnimTexelDirty(enemyId);
    }
  }

  public syncDirtyMatrices(): void {
    for (let k = 0; k < this.dirtyMatrixCount; k++) {
      const id = this.dirtyMatrixList[k];
      this.matrixDirty[id] = 0;

      this._tempPos.set(
        this.posX[id],
        this.posY[id] + this.footOffset[id],
        this.posZ[id],
      );
      this._tempQuat.setFromAxisAngle(UP_AXIS, this.rotY[id]);
      this._tempScale.setScalar(this.scaleVal[id]);
      this._tempMat.compose(this._tempPos, this._tempQuat, this._tempScale);

      const lod = this.currentLod[id];
      if (lod === this.bgLod) {
        this.lodMeshes[lod].setMatrixAt(id, this._tempMat);
        this.bgMatrixDirty[id] = 0;
      } else {
        const slot = this.assignedSlot[id];
        if (slot >= 0) {
          this.lodMeshes[lod].setMatrixAt(slot, this._tempMat);
        }
      }
    }
    this.dirtyMatrixCount = 0;
  }

  public syncRenderData(): void {
    this.syncDirtyMatrices();
    if (!this.instanceTexturePrimed) return;
    for (let lod = 0; lod < this.compactInstanceDataTexture.length; lod++) {
      if (this.compactHasDirtyRows[lod] === 1) {
        flushDirtyRowRanges(
          this.compactInstanceDataTexture[lod],
          this.compactRowMinCol[lod],
          this.compactRowMaxCol[lod],
        );
        this.compactHasDirtyRows[lod] = 0;
      }
    }
    if (this.bgHasDirtyRows) {
      flushDirtyRowRanges(
        this.bgInstanceDataTexture,
        this.bgRowMinCol,
        this.bgRowMaxCol,
      );
      this.bgHasDirtyRows = false;
    }
  }

  public updateLodAndSync(camera: THREE.Camera): void {
    this.updateLods(camera);
    this.syncRenderData();
  }

  public dispose(): void {
    this.poseBlender.dispose();
    for (let lod = 0; lod < this.compactInstanceDataTexture.length; lod++) {
      this.compactInstanceDataTexture[lod].dispose();
    }
    this.bgInstanceDataTexture.dispose();
    for (let l = 0; l < this.lodMeshes.length; l++) {
      this.materials[l].dispose();
      this.remove(this.lodMeshes[l]);
      this.lodMeshes[l].dispose();
    }
    this.lodMeshes.length = 0;
    this.materials.length = 0;
  }

  public updateLods(camera: THREE.Camera): void {
    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;

    camera.updateMatrixWorld();
    this._projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(
      this._projScreenMatrix,
      camera.coordinateSystem,
      (camera as THREE.PerspectiveCamera).reversedDepth ?? false,
    );

    const budgets = this.compactCapacity;
    const bgLod = this.bgLod;
    const maxCompactDistSq = this.maxCompactDistSq;
    const hysteresisFactor = Math.max(
      LOD_CONFIG.minHysteresisFactor,
      LOD_CONFIG.hysteresisFactor,
    );
    const minChunkY = LOD_CONFIG.chunkMinY;
    const maxChunkY = HILL_CONFIG.height + LOD_CONFIG.maxEnemyHeightMargin;

    this.candCount.fill(0);
    this.candUseOrder.fill(0);

    for (let c = 0; c < this.chunks.chunkCount; c++) {
      const head = this.chunks.chunkHead[c];
      if (head === -1) {
        this.chunks.chunkVisible[c] = 0;
        continue;
      }

      this._chunkBox.min.set(this.chunks.chunkMinX[c], minChunkY, this.chunks.chunkMinZ[c]);
      this._chunkBox.max.set(this.chunks.chunkMaxX[c], maxChunkY, this.chunks.chunkMaxZ[c]);
      const inFrustum = this._frustum.intersectsBox(this._chunkBox);
      const chunkDistSq = this.chunks.distSqToChunk(c, cx, cz);
      const prevVisible = this.chunks.chunkVisible[c] === 1;

      if (!inFrustum || chunkDistSq > maxCompactDistSq) {
        if (this.chunks.chunkCompactLodCount[c] > 0) {
          let i = head;
          while (i >= 0) {
            const next = this.chunks.nextInChunk[i];
            if (this.currentLod[i] < bgLod) {
              const prevLod = this.currentLod[i];
              const slot = this.assignedSlot[i];
              if (slot >= 0) {
                this.lodMeshes[prevLod].setVisibleAt(slot, false);
                this.freeSlots[prevLod][this.freeTop[prevLod]++] = slot;
                this.assignedSlot[i] = -1;
                this.chunks.setCompactLod(i, -1);
              }
              this.currentLod[i] = bgLod;
              this.syncEnemyToBgAnimData(i);
              this.setBgVisible(i, inFrustum);
              if (this.bgMatrixDirty[i] === 1) this.queueMatrixSync(i);
            } else if (inFrustum !== prevVisible) {
              this.setBgVisible(i, inFrustum);
            }
            i = next;
          }
        } else if (inFrustum !== prevVisible) {
          let i = head;
          while (i >= 0) {
            const next = this.chunks.nextInChunk[i];
            this.setBgVisible(i, inFrustum);
            i = next;
          }
        }
        this.chunks.chunkVisible[c] = inFrustum ? 1 : 0;
        continue;
      }

      this.chunks.chunkVisible[c] = 1;

      if (!prevVisible) {
        let i = head;
        while (i >= 0) {
          const next = this.chunks.nextInChunk[i];
          if (this.currentLod[i] === bgLod) {
            this.setBgVisible(i, true);
          }
          i = next;
        }
      }

      let i = head;
      while (i >= 0) {
        const next = this.chunks.nextInChunk[i];
        const dx = this.posX[i] - cx;
        const dy = this.posY[i] - cy;
        const dz = this.posZ[i] - cz;
        const distSq = dx * dx + dy * dy + dz * dz;
        const curLod = this.currentLod[i];

        let targetLod = bgLod;
        const thresholds = this.lodDistSqByType[this.enemyType[i]];
        for (let l = 0; l < thresholds.length; l++) {
          const effDistSq = curLod <= l ? distSq * hysteresisFactor : distSq;
          if (effDistSq <= thresholds[l]) {
            targetLod = l;
            break;
          }
        }

        if (targetLod < bgLod) {
          this.candIdx[targetLod][this.candCount[targetLod]] = i;
          this.candDistSq[targetLod][this.candCount[targetLod]] = distSq;
          this.candCount[targetLod]++;
        } else if (curLod < bgLod) {
          const prevLod = curLod;
          const slot = this.assignedSlot[i];
          if (slot >= 0) {
            this.lodMeshes[prevLod].setVisibleAt(slot, false);
            this.freeSlots[prevLod][this.freeTop[prevLod]++] = slot;
            this.assignedSlot[i] = -1;
            this.chunks.setCompactLod(i, -1);
          }
          this.currentLod[i] = bgLod;
          this.syncEnemyToBgAnimData(i);
          this.setBgVisible(i, true);
          if (this.bgMatrixDirty[i] === 1) this.queueMatrixSync(i);
        }
        i = next;
      }
    }
    // --- Шаг 2: глобальные бюджеты и каскадный перелив lod -> lod + 1 ---
    for (let lod = 0; lod < bgLod; lod++) {
      const count = this.candCount[lod];
      const budget = budgets[lod] ?? this.totalEnemies;

      if (count > budget) {
        const order = this.candOrder[lod];
        for (let k = 0; k < count; k++) order[k] = k;
        this.candUseOrder[lod] = 1;
        partitionNearestIndices(order, this.candDistSq[lod], count, budget);
        for (let k = budget; k < count; k++) {
          const idx = this.candIdx[lod][order[k]];
          const dSq = this.candDistSq[lod][order[k]];
          if (lod + 1 < bgLod) {
            this.candIdx[lod + 1][this.candCount[lod + 1]] = idx;
            this.candDistSq[lod + 1][this.candCount[lod + 1]] = dSq;
            this.candCount[lod + 1]++;
          } else if (this.currentLod[idx] < bgLod) {
            const prevLod = this.currentLod[idx];
            const slot = this.assignedSlot[idx];
            if (slot >= 0) {
              this.lodMeshes[prevLod].setVisibleAt(slot, false);
              this.freeSlots[prevLod][this.freeTop[prevLod]++] = slot;
              this.assignedSlot[idx] = -1;
              this.chunks.setCompactLod(idx, -1);
            }
            this.currentLod[idx] = bgLod;
            this.syncEnemyToBgAnimData(idx);
            this.setBgVisible(idx, true);
            if (this.bgMatrixDirty[idx] === 1) this.queueMatrixSync(idx);
          }
        }
      } else {
        this.candUseOrder[lod] = 0;
      }
      this.acceptedCount[lod] = Math.min(count, budget);
    }

    // --- Шаг 3 — Фаза A: освободить старые слоты у переходящих на другой LOD ---
    for (let lod = 0; lod < bgLod; lod++) {
      const useOrder = this.candUseOrder[lod] === 1;
      const order = this.candOrder[lod];
      const indices = this.candIdx[lod];
      for (let k = 0; k < this.acceptedCount[lod]; k++) {
        const idx = indices[useOrder ? order[k] : k];
        const curLod = this.currentLod[idx];
        if (curLod !== lod && curLod < bgLod) {
          const oldSlot = this.assignedSlot[idx];
          if (oldSlot >= 0) {
            this.lodMeshes[curLod].setVisibleAt(oldSlot, false);
            this.freeSlots[curLod][this.freeTop[curLod]++] = oldSlot;
          }
          this.assignedSlot[idx] = -1;
          this.chunks.setCompactLod(idx, -1);
          this.currentLod[idx] = bgLod;
        }
      }
    }

    // --- Шаг 4 — Фаза B: выдать новые слоты + setGeometryIdAt ---
    for (let lod = 0; lod < bgLod; lod++) {
      const useOrder = this.candUseOrder[lod] === 1;
      const order = this.candOrder[lod];
      const indices = this.candIdx[lod];
      for (let k = 0; k < this.acceptedCount[lod]; k++) {
        const idx = indices[useOrder ? order[k] : k];
        if (this.currentLod[idx] === lod) continue;

        this.setBgVisible(idx, false);

        const newSlot = this.freeSlots[lod][--this.freeTop[lod]];

        const gid = this.geomIdByTypeLod[this.enemyType[idx]][lod];
        const targetGeomId = gid >= 0 ? gid : this.defaultGeomIdByLod[lod];
        if (this.slotGeometryId[lod][newSlot] !== targetGeomId) {
          this.lodMeshes[lod].setGeometryIdAt(newSlot, targetGeomId);
          this.slotGeometryId[lod][newSlot] = targetGeomId;
        }
        this.lodMeshes[lod].setVisibleAt(newSlot, true);

        const mbase = idx * 4;
        const cbase = newSlot * 4;
        const carr = this.compactInstanceDataArray[lod];
        carr[cbase + 0] = this.masterAnimData[mbase + 0];
        carr[cbase + 1] = this.masterAnimData[mbase + 1];
        carr[cbase + 2] = this.masterAnimData[mbase + 2];
        carr[cbase + 3] = this.masterAnimData[mbase + 3];
        this.markCompactAnimTexelDirty(lod, newSlot);

        this.assignedSlot[idx] = newSlot;
        this.currentLod[idx] = lod;
        this.chunks.setCompactLod(idx, 1);
        this.queueMatrixSync(idx);
      }
    }

    this.lodCounts.fill(0);
    for (let lod = 0; lod < bgLod; lod++) {
      this.lodCounts[lod] = budgets[lod] - this.freeTop[lod];
    }
    let sumCompact = 0;
    for (let lod = 0; lod < bgLod; lod++) {
      sumCompact += this.lodCounts[lod];
    }
    this.lodCounts[bgLod] = this.totalEnemies - sumCompact;
  }}
