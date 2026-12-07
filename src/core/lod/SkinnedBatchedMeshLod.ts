import * as THREE from "three";
import {
  BonePoseBlender,
  createBatchedSkinnedMaterial,
  DEFAULT_BAKE_CONFIG,
  DEFAULT_SKINNING_ATTRS,
  INSTANCE_DATA_TEX_MASK,
  INSTANCE_DATA_TEX_SHIFT,
  INSTANCE_DATA_TEX_WIDTH,
  type CombinedBakedAnimations,
  type SkinnedMaterialTier,
} from "../skinning";
import {
  createImpostorMaterial,
  type BakedImpostorAtlas,
} from "../impostors";
import { partitionNearestIndices } from "./quickselect";
import { resolveLodDistances } from "./lodDistances";
import {
  SpatialChunkGrid,
  type SpatialChunkGridOptions,
} from "./SpatialChunkGrid";

export interface SkinnedLodTierConfig {
  readonly budget: number | null;
  readonly material: SkinnedMaterialTier;
  readonly influences: 1 | 2 | 4;
  readonly crossfade: boolean;
  readonly color?: THREE.ColorRepresentation;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly envMapIntensity?: number;
}

export interface SkinnedCrowdBuffers {
  readonly posX?: Float32Array;
  readonly posY?: Float32Array;
  readonly posZ?: Float32Array;
  readonly rotY?: Float32Array;
  readonly scaleVal?: Float32Array;
  readonly footOffset?: Float32Array;
  readonly typeIndex?: Uint8Array;
  readonly texLayer?: Uint8Array;
  readonly animData?: Float32Array;
}

export interface SkinnedBatchedMeshLodOptions {
  readonly maxInstances: number;
  readonly baked: CombinedBakedAnimations;
  readonly tiers: readonly SkinnedLodTierConfig[];
  readonly diffuseMap?: THREE.Texture;
  readonly useMapArray?: boolean;
  readonly lodDistancesByType?: readonly (readonly number[])[];
  readonly defaultLodDistances?: readonly number[];
  readonly impostorAtlas?: BakedImpostorAtlas;
  readonly impostorMaterialOptions?: {
    readonly elevationSwitchDeg?: number;
    readonly alphaTest?: number;
    readonly mipBias?: number;
    readonly atlasTexelPad?: number;
  };
  readonly chunks?: SpatialChunkGrid;
  readonly chunkGrid?: Omit<SpatialChunkGridOptions, "maxInstances">;
  readonly buffers?: SkinnedCrowdBuffers;
  readonly poseBlender?: BonePoseBlender;
  readonly hysteresisFactor?: number;
  readonly minHysteresisFactor?: number;
  readonly compactDistMarginSq?: number;
  readonly maxFrameDt?: number;
  readonly minPlaybackDurationSec?: number;
  readonly adaptiveLod?: {
    readonly minDistanceScales?: readonly number[];
    readonly startOccupancy?: number;
    readonly fullOccupancy?: number;
    readonly smoothSpeed?: number;
    readonly nearConeCos?: number;
    readonly nearKeepRadiusSq?: number;
  };
  readonly names?: {
    readonly compactInstanceTexPrefix?: string;
    readonly batchedEnemyPrefix?: string;
    readonly impostorMesh?: string;
  };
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
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  tex.name = name;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.flipY = false;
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

function assertBufferLength(
  buf: ArrayLike<number> | undefined,
  minLength: number,
  label: string,
): void {
  if (buf && buf.length < minLength) {
    throw new Error(
      `[SkinnedBatchedMeshLod] External buffer "${label}" length (${buf.length}) is smaller than maxInstances (${minLength}).`,
    );
  }
}

export class SkinnedBatchedMeshLod extends THREE.Group {
  public readonly maxInstances: number;
  public activeCount = 0;
  public readonly poseBlender: BonePoseBlender;
  public readonly chunks: SpatialChunkGrid;
  public readonly bgLod: number;

  public readonly posX: Float32Array;
  public readonly posY: Float32Array;
  public readonly posZ: Float32Array;
  public readonly rotY: Float32Array;
  public readonly scaleVal: Float32Array;
  public readonly footOffset: Float32Array;
  public readonly typeIndex: Uint8Array;
  public readonly texLayer: Uint8Array;
  public readonly currentLod: Uint8Array;
  public readonly active: Uint8Array;
  public readonly matrixDirty: Uint8Array;
  public readonly assignedSlot: Int32Array;

  public readonly lodCounts: Uint32Array;
  public readonly masterAnimData: Float32Array;
  public readonly rigClipOffsets: Int32Array;
  public readonly rigDefaultScale: Float32Array;
  public readonly rigDefaultFootOffset: Float32Array;
  public readonly rigDefaultTexLayer: Uint8Array;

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

  private readonly impostorAtlas: BakedImpostorAtlas | null;
  private readonly impostorGeometry: THREE.InstancedBufferGeometry | null = null;
  private readonly impostorMaterial: THREE.ShaderMaterial | null = null;
  private readonly impostorMesh: THREE.Mesh | null = null;
  private readonly impostorPosData: Float32Array | null = null;
  private readonly impostorAnimData: Float32Array | null = null;
  private readonly impostorPosAttr: THREE.InstancedBufferAttribute | null = null;
  private readonly impostorAnimAttr: THREE.InstancedBufferAttribute | null = null;
  private impostorDirty = false;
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

  private readonly maxFrameDt: number;
  private readonly hysteresisFactor: number;
  private readonly adaptStartOccupancy: number;
  private readonly adaptFullOccupancy: number;
  private readonly adaptSmoothSpeed: number;
  private readonly adaptNearConeCosSq: number;
  private readonly adaptNearKeepRadiusSq: number;

  private readonly candIdx: Int32Array[] = [];
  private readonly candDistSq: Float32Array[] = [];
  private readonly candOrder: Int32Array[] = [];
  private readonly candUseOrder: Uint8Array;
  private readonly candCount: Int32Array;
  private readonly acceptedCount: Int32Array;
  private readonly maxCompactDistSq: number;

  constructor(options: SkinnedBatchedMeshLodOptions) {
    super();

    const maxInstances = Math.max(0, Math.floor(options.maxInstances));
    const baked = options.baked;
    const typeCount = baked.rigs.length;
    if (typeCount === 0) {
      throw new Error("[SkinnedBatchedMeshLod] baked.rigs must not be empty.");
    }
    if (options.tiers.length === 0) {
      throw new Error("[SkinnedBatchedMeshLod] options.tiers must not be empty.");
    }

    this.maxInstances = maxInstances;
    this.boneTexture = baked.boneTexture;
    this.impostorAtlas = options.impostorAtlas ?? null;
    this.maxFrameDt = options.maxFrameDt ?? 0.05;

    const minHyst = options.minHysteresisFactor ?? 0.05;
    this.hysteresisFactor = Math.max(minHyst, options.hysteresisFactor ?? 0.82);

    const adaptCfg = options.adaptiveLod;
    this.adaptStartOccupancy = adaptCfg?.startOccupancy ?? 0.35;
    this.adaptFullOccupancy = adaptCfg?.fullOccupancy ?? 1.0;
    this.adaptSmoothSpeed = adaptCfg?.smoothSpeed ?? 2.5;
    const nearConeCos = adaptCfg?.nearConeCos ?? -0.15;
    this.adaptNearConeCosSq = nearConeCos * nearConeCos;
    this.adaptNearKeepRadiusSq = adaptCfg?.nearKeepRadiusSq ?? 4.0;

    this.chunks =
      options.chunks ??
      new SpatialChunkGrid({
        maxInstances,
        ...options.chunkGrid,
      });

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

    const minScalesCfg = adaptCfg?.minDistanceScales ?? [0.5, 0.6, 0.68, 0.75];
    this.lodMinScales = new Float32Array(Math.max(1, this.bgLod));
    this.lodScaleSqByLevel = new Float32Array(Math.max(1, this.bgLod));
    for (let l = 0; l < this.lodMinScales.length; l++) {
      this.lodMinScales[l] =
        minScalesCfg[Math.min(l, minScalesCfg.length - 1)] ?? 1;
      this.lodScaleSqByLevel[l] = 1;
    }

    const defaultDistances = options.defaultLodDistances ?? [14, 28, 46, 90];
    this.lodDistSqByType = [];
    for (let t = 0; t < typeCount; t++) {
      const raw = options.lodDistancesByType?.[t] ?? defaultDistances;
      const resolved = resolveLodDistances(raw, totalLods);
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
      maxCompactDistSq =
        maxThreshold / this.hysteresisFactor +
        (options.compactDistMarginSq ?? 1);
    }
    this.maxCompactDistSq = maxCompactDistSq;

    this.poseBlender =
      options.poseBlender ??
      new BonePoseBlender(baked, Math.min(maxInstances, baked.dynamicRowCount));

    for (let t = 0; t < typeCount; t++) {
      this.geomIdByTypeLod.push(new Array<number>(maxMeshLod).fill(-1));
    }

    this.rigClipOffsets = new Int32Array(typeCount);
    this.rigDefaultScale = new Float32Array(typeCount);
    this.rigDefaultFootOffset = new Float32Array(typeCount);
    this.rigDefaultTexLayer = new Uint8Array(typeCount);

    let totalDescriptors = 0;
    for (let t = 0; t < typeCount; t++) {
      const rig = baked.rigs[t];
      this.rigClipOffsets[t] = totalDescriptors;
      this.rigDefaultScale[t] = rig.worldScale;
      this.rigDefaultFootOffset[t] = rig.footOffset;
      this.rigDefaultTexLayer[t] = rig.texLayer;
      totalDescriptors += rig.clips.length;
    }

    const minPlayDur =
      options.minPlaybackDurationSec ?? DEFAULT_BAKE_CONFIG.minPlaybackDurationSec;
    const clipDesc = new Float32Array(Math.max(1, totalDescriptors) * 4);
    for (let t = 0; t < typeCount; t++) {
      const rig = baked.rigs[t];
      const baseDesc = this.rigClipOffsets[t];
      for (let c = 0; c < rig.clips.length; c++) {
        const clip = rig.clips[c];
        const o = (baseDesc + c) * 4;
        clipDesc[o + 0] = clip.frameOffset;
        clipDesc[o + 1] = Math.max(0, clip.frameCount - 1);
        clipDesc[o + 2] = Math.max(clip.duration, minPlayDur);
        clipDesc[o + 3] = clip.loop ? 1 : 0;
      }
    }
    this.clipDescUniform = { value: clipDesc };

    const tierConfigs = options.tiers;
    const posAttrName = DEFAULT_SKINNING_ATTRS.position;
    const compactTexPrefix =
      options.names?.compactInstanceTexPrefix ?? "compactInstanceDataLod";
    const meshPrefix = options.names?.batchedEnemyPrefix ?? "batchedLod";

    for (let lod = 0; lod < maxMeshLod; lod++) {
      let maxVertexCount = 0;
      let maxIndexCount = 0;
      let typesAtLod = 0;
      for (let t = 0; t < typeCount; t++) {
        const rigGeos = baked.rigs[t].lodGeometries;
        const geo = rigGeos[Math.min(lod, rigGeos.length - 1)];
        if (!geo) continue;
        maxVertexCount += geo.getAttribute(posAttrName).count;
        const index = geo.index;
        maxIndexCount += index ? index.count : 0;
        typesAtLod++;
      }
      if (typesAtLod === 0) continue;

      const tierCfg = tierConfigs[Math.min(lod, tierConfigs.length - 1)];
      const useDynamicPose = tierCfg.crossfade;
      this.crossfadeByLod[lod] = useDynamicPose ? 1 : 0;

      const capacity = Math.min(maxInstances, tierCfg.budget ?? maxInstances);

      const texHeight = Math.max(
        1,
        Math.ceil(capacity / INSTANCE_DATA_TEX_WIDTH),
      );
      const dataArray = new Float32Array(
        INSTANCE_DATA_TEX_WIDTH * texHeight * 4,
      );
      const instTex = createFloatDataTexture(
        dataArray,
        INSTANCE_DATA_TEX_WIDTH,
        texHeight,
        compactTexPrefix + lod,
      );

      const material = createBatchedSkinnedMaterial({
        map: options.diffuseMap,
        useMapArray: options.useMapArray,
        boneTexture: baked.boneTexture,
        instanceDataTexture: instTex,
        influenceCount: tierCfg.influences,
        useDynamicPose,
        clipDescCount: Math.max(1, totalDescriptors),
        timeUniform: this.timeUniform,
        clipDescUniform: this.clipDescUniform,
        tier: tierCfg.material,
        color: tierCfg.color,
        roughness: tierCfg.roughness,
        metalness: tierCfg.metalness,
        envMapIntensity: tierCfg.envMapIntensity,
        minPlaybackDurationSec: minPlayDur,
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
      mesh.name = meshPrefix + lod;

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

      if (useDynamicPose && this.poseBlender.rowCount < capacity) {
        console.warn(
          `[SkinnedBatchedMeshLod] dynamicPoseRows (${this.poseBlender.rowCount}) is smaller ` +
            `than LOD${lod} crossfade budget (${capacity}); excess transitions will hard-cut.`,
        );
      }

      this.compactCapacity.push(capacity);
      this.compactInstanceDataArray.push(dataArray);
      this.compactInstanceDataTexture.push(instTex);
      this.compactRowMinCol.push(
        new Int16Array(texHeight).fill(INSTANCE_DATA_TEX_WIDTH),
      );
      this.compactRowMaxCol.push(new Int16Array(texHeight).fill(-1));
      this.slotGeometryId.push(new Int32Array(capacity).fill(defaultGeomId));
      this.freeSlots.push(new Int32Array(capacity));
      const freeStack = this.freeSlots[this.freeSlots.length - 1];
      for (let s = 0; s < capacity; s++) freeStack[s] = capacity - 1 - s;
      this.freeTop.push(capacity);

      for (let s = 0; s < capacity; s++) {
        mesh.addInstance(defaultGeomId);
        mesh.setVisibleAt(s, false);
      }

      this.candIdx.push(new Int32Array(maxInstances));
      this.candDistSq.push(new Float32Array(maxInstances));
      this.candOrder.push(new Int32Array(maxInstances));
    }

    if (this.impostorAtlas) {
      const plane = new THREE.PlaneGeometry(1, 1);
      const impostorGeo = new THREE.InstancedBufferGeometry();
      impostorGeo.index = plane.index!.clone();
      impostorGeo.setAttribute(
        DEFAULT_SKINNING_ATTRS.position,
        plane.getAttribute(DEFAULT_SKINNING_ATTRS.position).clone(),
      );
      impostorGeo.setAttribute(
        DEFAULT_SKINNING_ATTRS.uv,
        plane.getAttribute(DEFAULT_SKINNING_ATTRS.uv).clone(),
      );
      plane.dispose();

      const impostorCapacity = Math.max(1, maxInstances);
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
        atlas: this.impostorAtlas,
        typeCount,
        timeUniform: this.timeUniform,
        minPlaybackDurationSec: minPlayDur,
        ...options.impostorMaterialOptions,
      });
      this.impostorMesh = new THREE.Mesh(impostorGeo, this.impostorMaterial);
      this.impostorMesh.frustumCulled = false;
      this.impostorMesh.name = options.names?.impostorMesh ?? "crowdImpostors";
      this.add(this.impostorMesh);
    }

    const bufs = options.buffers;
    assertBufferLength(bufs?.posX, maxInstances, "posX");
    assertBufferLength(bufs?.posY, maxInstances, "posY");
    assertBufferLength(bufs?.posZ, maxInstances, "posZ");
    assertBufferLength(bufs?.rotY, maxInstances, "rotY");
    assertBufferLength(bufs?.scaleVal, maxInstances, "scaleVal");
    assertBufferLength(bufs?.footOffset, maxInstances, "footOffset");
    assertBufferLength(bufs?.typeIndex, maxInstances, "typeIndex");
    assertBufferLength(bufs?.texLayer, maxInstances, "texLayer");
    assertBufferLength(bufs?.animData, maxInstances * 4, "animData");

    this.posX = bufs?.posX ?? new Float32Array(maxInstances);
    this.posY = bufs?.posY ?? new Float32Array(maxInstances);
    this.posZ = bufs?.posZ ?? new Float32Array(maxInstances);
    this.rotY = bufs?.rotY ?? new Float32Array(maxInstances);
    this.scaleVal = bufs?.scaleVal ?? new Float32Array(maxInstances);
    this.footOffset = bufs?.footOffset ?? new Float32Array(maxInstances);
    this.typeIndex = bufs?.typeIndex ?? new Uint8Array(maxInstances);
    this.texLayer = bufs?.texLayer ?? new Uint8Array(maxInstances);
    this.masterAnimData = bufs?.animData ?? new Float32Array(maxInstances * 4);

    this.currentLod = new Uint8Array(maxInstances).fill(this.bgLod);
    this.active = new Uint8Array(maxInstances);
    this.matrixDirty = new Uint8Array(maxInstances);
    this.bgVisible = new Uint8Array(maxInstances);
    this.assignedSlot = new Int32Array(maxInstances).fill(-1);
    this.lodCounts = new Uint32Array(totalLods);
    this.dirtyMatrixList = new Int32Array(maxInstances);
  }

  public getClipDescriptorIndex(typeIndex: number, clipIndex: number): number {
    return this.rigClipOffsets[typeIndex] + clipIndex;
  }

  public spawnInstance(
    id: number,
    typeIndex: number,
    x: number,
    y: number,
    z: number,
    rotY = 0,
    scale?: number,
    footOffset?: number,
    texLayer?: number,
  ): void {
    if (id < 0 || id >= this.maxInstances) {
      throw new RangeError(
        `[SkinnedBatchedMeshLod] Instance id ${id} out of range [0, ${this.maxInstances}).`,
      );
    }
    if (this.active[id] === 1) {
      this.despawnInstance(id);
    }

    this.posX[id] = x;
    this.posY[id] = y;
    this.posZ[id] = z;
    this.rotY[id] = rotY;
    this.scaleVal[id] = scale ?? this.rigDefaultScale[typeIndex];
    this.footOffset[id] = footOffset ?? this.rigDefaultFootOffset[typeIndex];
    this.typeIndex[id] = typeIndex;
    this.texLayer[id] = texLayer ?? this.rigDefaultTexLayer[typeIndex];
    this.currentLod[id] = this.bgLod;
    this.assignedSlot[id] = -1;
    this.matrixDirty[id] = 0;
    this.active[id] = 1;
    this.activeCount++;
    this.lodCounts[this.bgLod]++;

    const base = id * 4;
    this.masterAnimData[base + 0] = -1;
    this.masterAnimData[base + 1] = 0;
    this.masterAnimData[base + 2] = this.rigClipOffsets[typeIndex];
    this.masterAnimData[base + 3] = this.texLayer[id];

    const chunkId = this.chunks.insert(id, x, z);
    this.syncBgChunkVisibility(id, chunkId);
  }

  public despawnInstance(id: number, isAiActive = false): void {
    if (id < 0 || id >= this.maxInstances || this.active[id] === 0) return;

    const prevLod = this.currentLod[id];
    const isCompact = prevLod < this.bgLod;
    if (isCompact) {
      const slot = this.assignedSlot[id];
      if (slot >= 0) {
        this.lodMeshes[prevLod].setVisibleAt(slot, false);
        this.freeSlots[prevLod][this.freeTop[prevLod]++] = slot;
        this.assignedSlot[id] = -1;
      }
    }

    this.chunks.remove(id, isAiActive, isCompact);
    this.setBgVisible(id, false);
    this.matrixDirty[id] = 0;
    this.currentLod[id] = this.bgLod;
    this.active[id] = 0;
    this.activeCount--;
    if (this.lodCounts[prevLod] > 0) this.lodCounts[prevLod]--;
  }

  public setTransform(
    id: number,
    x: number,
    y: number,
    z: number,
    rotY?: number,
    isAiActive = false,
  ): void {
    this.posX[id] = x;
    this.posY[id] = y;
    this.posZ[id] = z;
    if (rotY !== undefined) this.rotY[id] = rotY;
    this.notifyMoved(id, isAiActive);
  }

  public notifyMoved(id: number, isAiActive = false): void {
    this.markTransformDirty(id);
    const prevChunk = this.chunks.enemyChunk[id];
    const newChunk = this.chunks.move(
      id,
      this.posX[id],
      this.posZ[id],
      isAiActive,
      this.currentLod[id] < this.bgLod,
    );
    if (newChunk !== prevChunk && this.currentLod[id] === this.bgLod) {
      this.syncBgChunkVisibility(id, newChunk);
    }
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

  public syncBgChunkVisibility(instanceId: number, chunkId: number): void {
    if (chunkId < 0 || this.currentLod[instanceId] !== this.bgLod) return;
    this.setBgVisible(instanceId, this.chunks.chunkVisible[chunkId] === 1);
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

  private setBgVisible(instanceId: number, visible: boolean): void {
    const v = visible ? 1 : 0;
    if (this.bgVisible[instanceId] === v) return;
    this.bgVisible[instanceId] = v;
    if (this.impostorMesh) this.impostorDirty = true;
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
    } else if (this.bgVisible[instanceId] === 1 && this.impostorMesh) {
      this.impostorDirty = true;
    }
  }

  public advanceTime(dt: number): void {
    const d = Math.min(dt, this.maxFrameDt);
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
    if (this.impostorAtlas) {
      renderer.initTexture(this.impostorAtlas.texture);
    }
    for (let lod = 0; lod < this.compactInstanceDataTexture.length; lod++) {
      renderer.initTexture(this.compactInstanceDataTexture[lod]);
      this.compactRowMinCol[lod].fill(INSTANCE_DATA_TEX_WIDTH);
      this.compactRowMaxCol[lod].fill(-1);
      this.compactHasDirtyRows[lod] = 0;
    }
    this.instanceTexturePrimed = true;
    if (this.impostorMesh && this.impostorGeometry) {
      this.impostorMesh.visible = this.impostorGeometry.instanceCount > 0;
    }
  }

  public writeInstanceAnim(
    instanceId: number,
    dynamicRow: number,
    startTime: number,
    descriptorIndex: number,
    texLayer: number,
  ): void {
    const base = instanceId * 4;
    const arr = this.masterAnimData;
    arr[base + 0] = dynamicRow;
    arr[base + 1] = startTime;
    arr[base + 2] = descriptorIndex;
    arr[base + 3] = texLayer;

    const lod = this.currentLod[instanceId];
    if (lod < this.bgLod) {
      const slot = this.assignedSlot[instanceId];
      if (slot >= 0) {
        const cbase = slot * 4;
        const carr = this.compactInstanceDataArray[lod];
        carr[cbase + 0] = dynamicRow;
        carr[cbase + 1] = startTime;
        carr[cbase + 2] = descriptorIndex;
        carr[cbase + 3] = texLayer;
        this.markCompactAnimTexelDirty(lod, slot);
      }
    } else if (this.bgVisible[instanceId] === 1 && this.impostorMesh) {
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
    if (
      !this.impostorMesh ||
      !this.impostorGeometry ||
      !this.impostorPosData ||
      !this.impostorAnimData ||
      !this.impostorPosAttr ||
      !this.impostorAnimAttr
    ) {
      return;
    }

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
          const t = this.typeIndex[i];
          const defaultS = this.rigDefaultScale[t];
          posData[out + 0] = this.posX[i];
          posData[out + 1] = this.posY[i];
          posData[out + 2] = this.posZ[i];
          posData[out + 3] = this.rotY[i];
          animData[out + 0] = master[mbase + 1];
          animData[out + 1] = master[mbase + 2];
          animData[out + 2] = t;
          animData[out + 3] = defaultS > 0 ? this.scaleVal[i] / defaultS : 1;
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
    if (this.impostorMesh) {
      this.remove(this.impostorMesh);
      this.impostorGeometry?.dispose();
      this.impostorMaterial?.dispose();
    }
  }

  public updateLods(
    camera: THREE.Camera,
    dt = 0,
    crowdOccupancy = 0,
  ): void {
    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;

    const occSpan = Math.max(
      1e-4,
      this.adaptFullOccupancy - this.adaptStartOccupancy,
    );
    const targetCompression = Math.max(
      0,
      Math.min(1, (crowdOccupancy - this.adaptStartOccupancy) / occSpan),
    );
    if (dt > 0) {
      const blend = 1 - Math.exp(-this.adaptSmoothSpeed * dt);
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
    const nearKeepRadiusSq = this.adaptNearKeepRadiusSq;
    const nearConeCosSq = this.adaptNearConeCosSq;

    this._projScreenMatrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    this._frustum.setFromProjectionMatrix(
      this._projScreenMatrix,
      camera.coordinateSystem,
      (camera as THREE.PerspectiveCamera).reversedDepth ?? false,
    );

    const budgets = this.compactCapacity;
    const bgLod = this.bgLod;
    const effectiveMaxCompactDistSq = this.maxCompactDistSq * furthestScaleSq;
    const hysteresisFactor = this.hysteresisFactor;

    this.candCount.fill(0);
    this.candUseOrder.fill(0);

    for (let c = 0; c < this.chunks.chunkCount; c++) {
      const head = this.chunks.chunkHead[c];
      if (head === -1) {
        this.chunks.chunkVisible[c] = 0;
        continue;
      }

      this._chunkBox.min.set(
        this.chunks.chunkMinX[c],
        this.chunks.chunkMinY[c],
        this.chunks.chunkMinZ[c],
      );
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
          const thresholds = this.lodDistSqByType[this.typeIndex[i]];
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

    for (let lod = 0; lod < bgLod; lod++) {
      const count = this.candCount[lod];
      const budget = budgets[lod] ?? this.maxInstances;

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

    for (let lod = 0; lod < bgLod; lod++) {
      const useOrder = this.candUseOrder[lod] === 1;
      const order = this.candOrder[lod];
      const indices = this.candIdx[lod];
      for (let k = 0; k < this.acceptedCount[lod]; k++) {
        const idx = indices[useOrder ? order[k] : k];
        if (this.currentLod[idx] === lod) continue;

        this.setBgVisible(idx, false);

        const newSlot = this.freeSlots[lod][--this.freeTop[lod]];

        const gid = this.geomIdByTypeLod[this.typeIndex[idx]][lod];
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
    this.lodCounts[bgLod] = Math.max(0, this.activeCount - sumCompact);
  }
}