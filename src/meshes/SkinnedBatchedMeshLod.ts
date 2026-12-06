import * as THREE from "three";
import { AI_CONFIG } from "../config/aiConfig";
import {
  ANIMATION_CONFIG,
  DATA_TEXTURE_CONFIG,
  INSTANCE_DATA_TEX_MASK,
  INSTANCE_DATA_TEX_SHIFT,
  INSTANCE_DATA_TEX_WIDTH,
  SKINNING_ATTRS,
} from "../config/animationConfig";
import {
  ANIM_STATE_COUNT,
  ANIM_STATE_INDEX,
  ENEMY_ANIM_STATES,
} from "../config/enemiesConfig";
import { IMPOSTOR_CONFIG } from "../config/impostorConfig";
import { LOD_CONFIG } from "../config/lodConfig";
import { computeEnemyGridDimensions } from "../config/worldConfig";
import {
  getLodInfluenceCount,
  resolveLodDistances,
  type CombinedBakedAnimations,
} from "../animation/SkeletonAnimationBaker";
import type { BakedImpostorAtlas } from "../animation/ImpostorAtlasBaker";
import { BonePoseBlender } from "../animation/BonePoseBlender";
import { createBatchedSkinnedMaterial } from "../materials/BatchedSkinnedMaterial";
import { createImpostorMaterial } from "../materials/ImpostorMaterial";
import type { HillShape } from "../world/Terrain";
import { SpatialChunkGrid } from "./SpatialChunkGrid";

export interface GridLayoutInfo {
  cols: number;
  rows: number;
  gridWidth: number;
  gridDepth: number;
  totalEnemies: number;
}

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

function createFloatDataTexture(
  data: Float32Array,
  width: number,
  height: number,
  name: string,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    data,
    width,
    height,
    DATA_TEXTURE_CONFIG.format,
    DATA_TEXTURE_CONFIG.type,
  );
  tex.name = name;
  tex.minFilter = DATA_TEXTURE_CONFIG.minFilter;
  tex.magFilter = DATA_TEXTURE_CONFIG.magFilter;
  tex.generateMipmaps = DATA_TEXTURE_CONFIG.generateMipmaps;
  tex.flipY = DATA_TEXTURE_CONFIG.flipY;
  tex.needsUpdate = true;
  return tex;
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

  private readonly impostorAtlas: BakedImpostorAtlas;
  private readonly impostorGeometry: THREE.InstancedBufferGeometry;
  private readonly impostorMaterial: THREE.ShaderMaterial;
  private readonly impostorMesh: THREE.Mesh;
  private readonly impostorPosData: Float32Array;
  private readonly impostorAnimData: Float32Array;
  private readonly impostorPosAttr: THREE.InstancedBufferAttribute;
  private readonly impostorAnimAttr: THREE.InstancedBufferAttribute;
  private impostorDirty = true;
  private readonly bgVisible: Uint8Array;

  private readonly dirtyMatrixList: Int32Array;
  private dirtyMatrixCount = 0;

  private readonly _tempMat = new THREE.Matrix4();
  private readonly _chunkBox = new THREE.Box3();
  private readonly _projScreenMatrix = new THREE.Matrix4();
  private readonly _frustum = new THREE.Frustum();
  private readonly _camDir = new THREE.Vector3();
  private crowdCompression = 0;
  private readonly lodMinScales: Float32Array;
  private readonly lodScaleSqByLevel: Float32Array;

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
    minWorldSize: number,
    hill: HillShape | undefined,
    impostorAtlas: BakedImpostorAtlas,
  ) {
    super();

    const typeCount = baked.rigs.length;
    const totalEnemies = enemiesPerType * typeCount;
    this.totalEnemies = totalEnemies;
    this.boneTexture = baked.boneTexture;
    this.impostorAtlas = impostorAtlas;

    const gridDims = computeEnemyGridDimensions(enemiesPerType, typeCount, spacing);
    const { cols, rows, gridWidth, gridDepth } = gridDims;
    this.gridInfo = { cols, rows, gridWidth, gridDepth, totalEnemies };

    this.chunks = new SpatialChunkGrid(
      totalEnemies,
      gridWidth,
      gridDepth,
      minWorldSize,
      hill,
    );

    let maxMeshLod = 1;
    for (let t = 0; t < typeCount; t++) {
      maxMeshLod = Math.max(maxMeshLod, baked.rigs[t].lodGeometries.length);
    }
    this.bgLod = maxMeshLod;
    const totalLods = maxMeshLod + 1;

    this.candUseOrder = new Uint8Array(Math.max(1, this.bgLod));
    this.candCount = new Int32Array(Math.max(1, this.bgLod));
    this.acceptedCount = new Int32Array(Math.max(1, this.bgLod));
    this.compactHasDirtyRows = new Uint8Array(Math.max(1, this.bgLod));
    this.crossfadeByLod = new Uint8Array(totalLods);

    const minScalesCfg = LOD_CONFIG.adaptiveLod.minDistanceScales;
    this.lodMinScales = new Float32Array(Math.max(1, this.bgLod));
    this.lodScaleSqByLevel = new Float32Array(Math.max(1, this.bgLod));
    for (let l = 0; l < this.lodMinScales.length; l++) {
      this.lodMinScales[l] =
        minScalesCfg[Math.min(l, minScalesCfg.length - 1)] ?? 1;
      this.lodScaleSqByLevel[l] = 1;
    }

    this.lodDistSqByType = [];
    for (let t = 0; t < typeCount; t++) {
      const resolved = resolveLodDistances(
        baked.rigs[t].def.lodDistances,
        totalLods,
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
      maxCompactDistSq =
        maxThreshold / hysteresis + LOD_CONFIG.compactDistMarginSq;
    }
    this.maxCompactDistSq = maxCompactDistSq;

    const poseBlender = new BonePoseBlender(
      baked,
      Math.min(totalEnemies, baked.dynamicRowCount),
    );
    this.poseBlender = poseBlender;

    for (let t = 0; t < typeCount; t++) {
      this.geomIdByTypeLod.push(new Array<number>(maxMeshLod).fill(-1));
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

    for (let lod = 0; lod < maxMeshLod; lod++) {
      let maxVertexCount = 0;
      let maxIndexCount = 0;
      let typesAtLod = 0;
      for (let t = 0; t < typeCount; t++) {
        const rigGeos = baked.rigs[t].lodGeometries;
        const geo = rigGeos[Math.min(lod, rigGeos.length - 1)];
        if (!geo) continue;
        maxVertexCount += geo.getAttribute(SKINNING_ATTRS.position).count;
        const index = geo.index;
        maxIndexCount += index ? index.count : 0;
        typesAtLod++;
      }
      if (typesAtLod === 0) continue;

      const tierCfg = tierConfigs[Math.min(lod, tierConfigs.length - 1)];
      const tier = tierCfg.material;
      const influenceCount = getLodInfluenceCount(lod);
      const useDynamicPose = tierCfg.crossfade;
      this.crossfadeByLod[lod] = useDynamicPose ? 1 : 0;

      const rawBudget = isTouch ? tierCfg.mobileBudget : tierCfg.desktopBudget;
      const capacity = Math.min(totalEnemies, rawBudget ?? totalEnemies);

      const texHeight = Math.max(1, Math.ceil(capacity / INSTANCE_DATA_TEX_WIDTH));
      const dataArray = new Float32Array(INSTANCE_DATA_TEX_WIDTH * texHeight * 4);
      const instTex = createFloatDataTexture(
        dataArray,
        INSTANCE_DATA_TEX_WIDTH,
        texHeight,
        LOD_CONFIG.names.compactInstanceTexPrefix + lod,
      );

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
      mesh.name = LOD_CONFIG.names.batchedEnemyPrefix + lod;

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

      if (useDynamicPose && poseBlender.rowCount < capacity) {
        console.warn(
          "[SkinnedBatchedMeshLod] dynamicPoseRows (" + poseBlender.rowCount + ") is smaller " +
            "than LOD" + lod + " crossfade budget (" + capacity + "); excess transitions will hard-cut.",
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
    }

    // --- Impostor tier (bgLod): lightweight InstancedBufferGeometry ---
    const plane = new THREE.PlaneGeometry(1, 1);
    const impostorGeo = new THREE.InstancedBufferGeometry();
    impostorGeo.index = plane.index!.clone();
    impostorGeo.setAttribute(
      SKINNING_ATTRS.position,
      plane.getAttribute(SKINNING_ATTRS.position).clone(),
    );
    impostorGeo.setAttribute(
      SKINNING_ATTRS.uv,
      plane.getAttribute(SKINNING_ATTRS.uv).clone(),
    );
    plane.dispose();

    const impostorCapacity = Math.max(1, totalEnemies);
    this.impostorPosData = new Float32Array(impostorCapacity * 4);
    this.impostorAnimData = new Float32Array(impostorCapacity * 4);
    this.impostorPosAttr = new THREE.InstancedBufferAttribute(
      this.impostorPosData,
      4,
    );
    this.impostorPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.impostorAnimAttr = new THREE.InstancedBufferAttribute(
      this.impostorAnimData,
      4,
    );
    this.impostorAnimAttr.setUsage(THREE.DynamicDrawUsage);

    impostorGeo.setAttribute("aInstancePosScale", this.impostorPosAttr);
    impostorGeo.setAttribute("aInstanceAnim", this.impostorAnimAttr);
    impostorGeo.instanceCount = 0;

    this.impostorGeometry = impostorGeo;
    this.impostorMaterial = createImpostorMaterial({
      atlas: impostorAtlas,
      typeCount,
      timeUniform: this.timeUniform,
    });
    this.impostorMesh = new THREE.Mesh(impostorGeo, this.impostorMaterial);
    this.impostorMesh.frustumCulled = false;
    this.impostorMesh.name = IMPOSTOR_CONFIG.names.impostorMesh;
    this.add(this.impostorMesh);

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
    this.assignedSlot = new Int32Array(totalEnemies);
    this.assignedSlot.fill(-1);
    this.lodCounts = new Uint32Array(totalLods);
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
      this.matrixDirty[i] = 0;

      const base = i * 4;
      this.masterAnimData[base + 0] = -1;
      this.masterAnimData[base + 1] = 0;
      this.masterAnimData[base + 2] = typeIdx * ANIM_STATE_COUNT + defaultAnimDesc;
      this.masterAnimData[base + 3] = this.texLayer[i];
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

  private writeTransformMatrix(id: number): void {
    const angle = this.rotY[id];
    const s = this.scaleVal[id];
    const cs = Math.cos(angle) * s;
    const sn = Math.sin(angle) * s;
    const te = this._tempMat.elements;
    te[0] = cs;
    te[1] = 0;
    te[2] = -sn;
    te[3] = 0;
    te[4] = 0;
    te[5] = s;
    te[6] = 0;
    te[7] = 0;
    te[8] = sn;
    te[9] = 0;
    te[10] = cs;
    te[11] = 0;
    te[12] = this.posX[id];
    te[13] = this.posY[id] + this.footOffset[id];
    te[14] = this.posZ[id];
    te[15] = 1;
  }

  private setBgVisible(enemyId: number, visible: boolean): void {
    const v = visible ? 1 : 0;
    if (this.bgVisible[enemyId] === v) return;
    this.bgVisible[enemyId] = v;
    this.impostorDirty = true;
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

  private queueMatrixSync(instanceId: number): void {
    if (this.matrixDirty[instanceId] === 0) {
      this.matrixDirty[instanceId] = 1;
      this.dirtyMatrixList[this.dirtyMatrixCount++] = instanceId;
    }
  }

  public markTransformDirty(instanceId: number): void {
    if (this.currentLod[instanceId] < this.bgLod) {
      this.queueMatrixSync(instanceId);
    } else if (this.bgVisible[instanceId] === 1) {
      this.impostorDirty = true;
    }
  }

  public advanceTime(dt: number): void {
    const d = Math.min(dt, ANIMATION_CONFIG.maxFrameDt);
    if (d > 0) this.elapsed += d;
    this.timeUniform.value = this.elapsed;
    if (this.instanceTexturePrimed) {
      for (let lod = 0; lod < this.compactInstanceDataTexture.length; lod++) {
        this.compactInstanceDataTexture[lod].clearUpdateRanges();
      }
    }
  }

  public primeRender(renderer: THREE.WebGLRenderer): void {
    renderer.initTexture(this.boneTexture);
    renderer.initTexture(this.impostorAtlas.texture);
    for (let lod = 0; lod < this.compactInstanceDataTexture.length; lod++) {
      renderer.initTexture(this.compactInstanceDataTexture[lod]);
      this.compactRowMinCol[lod].fill(INSTANCE_DATA_TEX_WIDTH);
      this.compactRowMaxCol[lod].fill(-1);
      this.compactHasDirtyRows[lod] = 0;
    }
    this.instanceTexturePrimed = true;
    this.impostorMesh.visible = this.impostorGeometry.instanceCount > 0;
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
    } else if (this.bgVisible[enemyId] === 1) {
      this.impostorDirty = true;
    }
  }

  public syncDirtyMatrices(): void {
    for (let k = 0; k < this.dirtyMatrixCount; k++) {
      const id = this.dirtyMatrixList[k];
      this.matrixDirty[id] = 0;

      const lod = this.currentLod[id];
      if (lod < this.bgLod) {
        const slot = this.assignedSlot[id];
        if (slot >= 0) {
          this.writeTransformMatrix(id);
          this.lodMeshes[lod].setMatrixAt(slot, this._tempMat);
        }
      }
    }
    this.dirtyMatrixCount = 0;
  }

  private syncImpostors(): void {
    if (!this.impostorDirty) return;
    this.impostorDirty = false;

    let count = 0;
    const bgLod = this.bgLod;
    const chunks = this.chunks;
    const posData = this.impostorPosData;
    const animData = this.impostorAnimData;
    const master = this.masterAnimData;

    for (let c = 0; c < chunks.chunkCount; c++) {
      if (chunks.chunkVisible[c] === 0) continue;
      let i = chunks.chunkHead[c];
      while (i >= 0) {
        if (this.currentLod[i] === bgLod) {
          const out = count * 4;
          const mbase = i * 4;
          posData[out + 0] = this.posX[i];
          posData[out + 1] = this.posY[i];
          posData[out + 2] = this.posZ[i];
          posData[out + 3] = this.rotY[i];
          animData[out + 0] = master[mbase + 1];
          animData[out + 1] = master[mbase + 2];
          animData[out + 2] = this.enemyType[i];
          animData[out + 3] = 0;
          count++;
        }
        i = chunks.nextInChunk[i];
      }
    }

    this.impostorGeometry.instanceCount = count;
    if (this.instanceTexturePrimed) {
      this.impostorMesh.visible = count > 0;
    }
    if (count > 0) {
      if (this.instanceTexturePrimed) {
        this.impostorPosAttr.clearUpdateRanges();
        this.impostorPosAttr.addUpdateRange(0, count * 4);
        this.impostorAnimAttr.clearUpdateRanges();
        this.impostorAnimAttr.addUpdateRange(0, count * 4);
      }
      this.impostorPosAttr.needsUpdate = true;
      this.impostorAnimAttr.needsUpdate = true;
    }
  }

  public syncRenderData(): void {
    this.syncDirtyMatrices();
    this.syncImpostors();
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
    for (let l = 0; l < this.lodMeshes.length; l++) {
      this.materials[l].dispose();
      this.remove(this.lodMeshes[l]);
      this.lodMeshes[l].dispose();
    }
    this.lodMeshes.length = 0;
    this.materials.length = 0;
    this.remove(this.impostorMesh);
    this.impostorGeometry.dispose();
    this.impostorMaterial.dispose();
  }

  public updateLods(
    camera: THREE.Camera,
    dt = 0,
    crowdOccupancy = 0,
  ): void {
    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;

    const adapt = LOD_CONFIG.adaptiveLod;
    const occSpan = Math.max(1e-4, adapt.fullOccupancy - adapt.startOccupancy);
    const targetCompression = Math.max(
      0,
      Math.min(1, (crowdOccupancy - adapt.startOccupancy) / occSpan),
    );
    if (dt > 0) {
      const blend = 1 - Math.exp(-adapt.smoothSpeed * dt);
      this.crowdCompression +=
        (targetCompression - this.crowdCompression) * blend;
    } else {
      this.crowdCompression = targetCompression;
    }
    const comp = this.crowdCompression;
    for (let l = 0; l < this.lodScaleSqByLevel.length; l++) {
      const s = 1 - comp * (1 - this.lodMinScales[l]);
      this.lodScaleSqByLevel[l] = s * s;
    }
    const furthestScaleSq =
      this.lodScaleSqByLevel[this.lodScaleSqByLevel.length - 1];

    camera.updateMatrixWorld();
    camera.getWorldDirection(this._camDir);
    const fdx = this._camDir.x;
    const fdy = this._camDir.y;
    const fdz = this._camDir.z;
    const nearKeepRadiusSq = adapt.nearKeepRadiusSq;
    const nearConeCosSq = adapt.nearConeCos * adapt.nearConeCos;

    this._projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(
      this._projScreenMatrix,
      camera.coordinateSystem,
      (camera as THREE.PerspectiveCamera).reversedDepth ?? false,
    );

    const budgets = this.compactCapacity;
    const bgLod = this.bgLod;
    const effectiveMaxCompactDistSq = this.maxCompactDistSq * furthestScaleSq;
    const hysteresisFactor = Math.max(
      LOD_CONFIG.minHysteresisFactor,
      LOD_CONFIG.hysteresisFactor,
    );
    const minChunkY = LOD_CONFIG.chunkMinY;

    this.candCount.fill(0);
    this.candUseOrder.fill(0);

    for (let c = 0; c < this.chunks.chunkCount; c++) {
      const head = this.chunks.chunkHead[c];
      if (head === -1) {
        this.chunks.chunkVisible[c] = 0;
        continue;
      }

      this._chunkBox.min.set(this.chunks.chunkMinX[c], minChunkY, this.chunks.chunkMinZ[c]);
      this._chunkBox.max.set(
        this.chunks.chunkMaxX[c],
        this.chunks.chunkMaxY[c],
        this.chunks.chunkMaxZ[c],
      );
      const inFrustum = this._frustum.intersectsBox(this._chunkBox);
      const chunkDistSq = this.chunks.distSqToChunk(c, cx, cz);
      const prevVisible = this.chunks.chunkVisible[c] === 1;

      if (!inFrustum || chunkDistSq > effectiveMaxCompactDistSq) {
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
              this.setBgVisible(i, inFrustum);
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
        const dy = this.posY[i] + 0.9 - cy;
        const dz = this.posZ[i] - cz;
        const distSq = dx * dx + dy * dy + dz * dz;
        const curLod = this.currentLod[i];

        let targetLod = bgLod;
        let behindCamera = false;
        if (distSq > nearKeepRadiusSq) {
          const dot = dx * fdx + dy * fdy + dz * fdz;
          if (dot < 0 && dot * dot > nearConeCosSq * distSq) {
            behindCamera = true;
          }
        }
        if (!behindCamera) {
          const thresholds = this.lodDistSqByType[this.enemyType[i]];
          const scalesSq = this.lodScaleSqByLevel;
          for (let l = 0; l < thresholds.length; l++) {
            const effDistSq = curLod <= l ? distSq * hysteresisFactor : distSq;
            if (effDistSq <= thresholds[l] * scalesSq[l]) {
              targetLod = l;
              break;
            }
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
          this.setBgVisible(i, true);
        }
        i = next;
      }
    }
    // --- Step 2: global budgets and cascading overflow lod -> lod + 1 ---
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
            this.setBgVisible(idx, true);
          }
        }
      } else {
        this.candUseOrder[lod] = 0;
      }
      this.acceptedCount[lod] = Math.min(count, budget);
    }

    // --- Step 3 — Phase A: release old slots of instances changing LOD ---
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

    // --- Step 4 — Phase B: allocate new slots + setGeometryIdAt ---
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
  }
}
