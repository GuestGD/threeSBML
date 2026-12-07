import * as THREE from "three";
import { RENDERER_CONFIG } from "../config/rendererConfig";
import { GRID_CONFIG, SCENE_CONFIG } from "../config/worldConfig";
import type { LoadedAssets } from "../loaders/AssetLoader";
import {
  createHillsGeometry,
  type HillField,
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
  groundSize: number,
  hillField: HillField,
): DemoSceneHandle {
  const scene = new THREE.Scene();
  scene.background = assets.skyboxHdr;
  scene.environment = assets.skyboxHdr;
  scene.environmentIntensity = SCENE_CONFIG.environmentIntensity;

  const width = window.innerWidth;
  const height = window.innerHeight;
  const farPlane = Math.max(
    RENDERER_CONFIG.far,
    Math.ceil(
      groundSize * Math.SQRT2 +
        hillField.maxHeight +
        RENDERER_CONFIG.farMargin,
    ),
  );
  const camera = new THREE.PerspectiveCamera(
    RENDERER_CONFIG.fov,
    width / Math.max(1, height),
    RENDERER_CONFIG.near,
    farPlane,
  );
  camera.rotation.order = RENDERER_CONFIG.cameraRotationOrder;

  // Lighting: sky/ground ambient + directional sun light
  const hemiCfg = SCENE_CONFIG.hemiLight;
  const hemiLight = new THREE.HemisphereLight(
    hemiCfg.skyColor,
    hemiCfg.groundColor,
    hemiCfg.intensity,
  );
  scene.add(hemiLight);

  const dirCfg = SCENE_CONFIG.dirLight;
  const dirLight = new THREE.DirectionalLight(dirCfg.color, dirCfg.intensity);
  dirLight.position.set(
    dirCfg.position[0],
    dirCfg.position[1],
    dirCfg.position[2],
  );
  scene.add(dirLight);

  const repeatCount = Math.max(
    GRID_CONFIG.minGroundTextureRepeat,
    groundSize * GRID_CONFIG.groundTextureRepeatPerMeter,
  );

  assets.groundDiff.repeat.set(repeatCount, repeatCount);
  assets.groundNorm.repeat.set(repeatCount, repeatCount);

  const groundSegments = SCENE_CONFIG.groundSegments;
  const groundGeo = new THREE.PlaneGeometry(
    groundSize,
    groundSize,
    groundSegments,
    groundSegments,
  );
  groundGeo.rotateX(-Math.PI * 0.5);

  const groundMatCfg = SCENE_CONFIG.groundMaterial;
  const groundMat = new THREE.MeshStandardMaterial({
    map: assets.groundDiff,
    normalMap: assets.groundNorm,
    normalScale: new THREE.Vector2(
      GRID_CONFIG.groundNormalScale,
      GRID_CONFIG.groundNormalScale,
    ),
    roughness: groundMatCfg.roughness,
    metalness: groundMatCfg.metalness,
  });

  const groundMesh = new THREE.Mesh(groundGeo, groundMat);
  groundMesh.name = SCENE_CONFIG.names.groundMesh;
  groundMesh.position.set(
    SCENE_CONFIG.groundPosition[0],
    SCENE_CONFIG.groundPosition[1],
    SCENE_CONFIG.groundPosition[2],
  );
  scene.add(groundMesh);

  // Central vantage hill + distant hills merged into one draw call.
  const terrainHeight = hillField.sampleHeight;
  let hillGeo: THREE.BufferGeometry | null = null;
  let hillMat: THREE.MeshStandardMaterial | null = null;
  if (hillField.hills.length > 0) {
    hillGeo = createHillsGeometry(hillField, groundSize);
    hillMat = groundMat.clone();
    hillMat.polygonOffset = true;
    hillMat.polygonOffsetFactor = groundMatCfg.hillPolygonOffsetFactor;
    hillMat.polygonOffsetUnits = groundMatCfg.hillPolygonOffsetUnits;
    const hillMesh = new THREE.Mesh(hillGeo, hillMat);
    hillMesh.name = SCENE_CONFIG.names.hillMesh;
    scene.add(hillMesh);
  }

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
    hillGeo?.dispose();
    hillMat?.dispose();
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