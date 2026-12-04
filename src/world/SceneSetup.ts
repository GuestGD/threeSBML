import * as THREE from "three";
import { DEMO_CONFIG } from "../config/demoConfig";
import type { LoadedAssets } from "../loaders/AssetLoader";
import type { GridLayoutInfo } from "../meshes/SkinnedBatchedMeshLod";
import {
  createHillGeometry,
  createTerrainHeightSampler,
  type HillShape,
} from "./Terrain";

export interface DemoSceneHandle {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  groundSize: number;
  /** Cheap height lookup for the ground, including the hill */
  terrainHeight: (x: number, z: number) => number;
  resize: (width: number, height: number) => void;
  dispose: () => void;
}

export function createDemoScene(
  renderer: THREE.WebGLRenderer,
  assets: LoadedAssets,
  gridInfo: GridLayoutInfo,
  hill: HillShape,
): DemoSceneHandle {
  const scene = new THREE.Scene();
  scene.background = assets.skyboxHdr;
  scene.environment = assets.skyboxHdr;

  const width = window.innerWidth;
  const height = window.innerHeight;
  const camera = new THREE.PerspectiveCamera(
    DEMO_CONFIG.renderer.fov,
    width / Math.max(1, height),
    DEMO_CONFIG.renderer.near,
    DEMO_CONFIG.renderer.far,
  );
  camera.rotation.order = "YXZ";

  // Lighting: sky/ground ambient + directional sun light
  const hemiCfg = DEMO_CONFIG.scene.hemiLight;
  const hemiLight = new THREE.HemisphereLight(
    hemiCfg.skyColor,
    hemiCfg.groundColor,
    hemiCfg.intensity,
  );
  scene.add(hemiLight);

  const dirCfg = DEMO_CONFIG.scene.dirLight;
  const dirLight = new THREE.DirectionalLight(dirCfg.color, dirCfg.intensity);
  dirLight.position.set(
    dirCfg.position[0],
    dirCfg.position[1],
    dirCfg.position[2],
  );
  scene.add(dirLight);

  // Adaptive ground plane sized to fit both the enemy grid and the hill
  const maxGridSpan = Math.max(gridInfo.gridWidth, gridInfo.gridDepth);
  const minHalfFromGrid = maxGridSpan * 0.5 + DEMO_CONFIG.grid.groundMargin;
  const minHalfFromHill =
    Math.max(Math.abs(hill.centerX), Math.abs(hill.centerZ)) +
    hill.radius +
    DEMO_CONFIG.grid.hillEdgeMargin;
  const groundSize = Math.max(minHalfFromGrid, minHalfFromHill) * 2;
  const repeatCount = Math.max(
    1,
    groundSize * DEMO_CONFIG.grid.groundTextureRepeatPerMeter,
  );

  assets.groundDiff.repeat.set(repeatCount, repeatCount);
  assets.groundNorm.repeat.set(repeatCount, repeatCount);

  const groundGeo = new THREE.PlaneGeometry(groundSize, groundSize, 1, 1);
  groundGeo.rotateX(-Math.PI * 0.5);

  const groundMatCfg = DEMO_CONFIG.scene.groundMaterial;
  const groundMat = new THREE.MeshStandardMaterial({
    map: assets.groundDiff,
    normalMap: assets.groundNorm,
    normalScale: new THREE.Vector2(
      DEMO_CONFIG.grid.groundNormalScale,
      DEMO_CONFIG.grid.groundNormalScale,
    ),
    roughness: groundMatCfg.roughness,
    metalness: groundMatCfg.metalness,
  });

  const groundMesh = new THREE.Mesh(groundGeo, groundMat);
  groundMesh.name = "demoGround";
  groundMesh.position.set(0, 0, 0);
  scene.add(groundMesh);

  // Climbable vantage hill behind the player spawn. It shares the ground
  // textures; polygon offset avoids z-fighting where both surfaces meet.
  const terrainHeight = createTerrainHeightSampler(hill);
  const hillGeo = createHillGeometry(hill, groundSize, terrainHeight);
  const hillMat = groundMat.clone();
  hillMat.polygonOffset = true;
  hillMat.polygonOffsetFactor = groundMatCfg.hillPolygonOffsetFactor;
  hillMat.polygonOffsetUnits = groundMatCfg.hillPolygonOffsetUnits;
  const hillMesh = new THREE.Mesh(hillGeo, hillMat);
  hillMesh.name = "demoHill";
  scene.add(hillMesh);

  const resize = (w: number, h: number): void => {
    const safeH = Math.max(1, h);
    camera.aspect = w / safeH;
    camera.updateProjectionMatrix();
    renderer.setSize(w, safeH, false);
  };

  resize(width, height);

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    groundGeo.dispose();
    groundMat.dispose();
    hillGeo.dispose();
    hillMat.dispose();
    hemiLight.dispose();
    dirLight.dispose();
    scene.environment = null;
    scene.background = null;
    scene.clear();
  };

  return {
    scene,
    camera,
    groundSize,
    terrainHeight,
    resize,
    dispose,
  };
}