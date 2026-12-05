import * as THREE from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import {
  ASSET_LOADER_CONFIG,
  DECODER_PATHS,
  SHARED_ASSETS,
} from "../config/assetsConfig";
import { ENEMY_DEFS, type EnemyId } from "../config/enemiesConfig";
import { RENDERER_CONFIG } from "../config/rendererConfig";

export interface LoadedAssets {
  enemiesDiffuseArray: THREE.CompressedTexture;
  groundDiff: THREE.CompressedTexture;
  groundNorm: THREE.CompressedTexture;
  skyboxHdr: THREE.DataTexture;
  enemyGlbs: Map<EnemyId, GLTF>;
  attackSounds: Map<EnemyId, AudioBuffer>;
  releaseEnemyGlbs: () => void;
  dispose: () => void;
}

export type AssetProgressCallback = (
  completed: number,
  total: number,
  label: string,
) => void;

function configureKtx2Texture(
  texture: THREE.CompressedTexture,
  options: {
    colorSpace: THREE.ColorSpace;
    repeat: boolean;
    anisotropy: number;
  },
): THREE.CompressedTexture {
  texture.colorSpace = options.colorSpace;
  texture.minFilter = ASSET_LOADER_CONFIG.ktx2MinFilter;
  texture.magFilter = ASSET_LOADER_CONFIG.ktx2MagFilter;
  texture.generateMipmaps = ASSET_LOADER_CONFIG.ktx2GenerateMipmaps;
  texture.anisotropy = options.anisotropy;
  if (options.repeat) {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
  } else {
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
  }
  texture.needsUpdate = true;
  return texture;
}

function assetLabelFromPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      const mats = Array.isArray(mesh.material)
        ? mesh.material
        : [mesh.material];
      for (let i = 0; i < mats.length; i++) {
        const mat = mats[i];
        if (!mat) continue;
        const values = Object.values(mat);
        for (let j = 0; j < values.length; j++) {
          const val = values[j] as {
            isTexture?: boolean;
            dispose?: () => void;
          } | null;
          if (val && val.isTexture && typeof val.dispose === "function") {
            val.dispose();
          }
        }
        mat.dispose();
      }
    }
  });
}

export async function loadAllDemoAssets(
  renderer: THREE.WebGLRenderer,
  onProgress?: AssetProgressCallback,
): Promise<LoadedAssets> {
  const ktx2Loader = new KTX2Loader();
  ktx2Loader.setTranscoderPath(DECODER_PATHS.basis);
  ktx2Loader.detectSupport(renderer);

  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath(DECODER_PATHS.draco);

  const gltfLoader = new GLTFLoader();
  gltfLoader.setDRACOLoader(dracoLoader);

  const hdrLoader = new HDRLoader();
  hdrLoader.setDataType(ASSET_LOADER_CONFIG.hdrDataType);

  const audioLoader = new THREE.AudioLoader();

  const maxAnisotropy = Math.min(
    RENDERER_CONFIG.maxAnisotropy,
    renderer.capabilities.getMaxAnisotropy(),
  );
  const total = Object.keys(SHARED_ASSETS).length + ENEMY_DEFS.length * 2;
  let completed = 0;

  let aborted = false;

  const assetPromises: Promise<unknown>[] = [];
  const track = <T>(label: string, promise: Promise<T>): Promise<T> => {
    const tracked = (async (): Promise<T> => {
      const result = await promise;
      if (!aborted) {
        completed++;
        onProgress?.(completed, total, label);
      }
      return result;
    })();
    assetPromises.push(tracked);
    return tracked;
  };

  let loadedEnemiesDiffuseArray: THREE.CompressedTexture | null = null;
  let loadedGroundDiff: THREE.CompressedTexture | null = null;
  let loadedGroundNorm: THREE.CompressedTexture | null = null;
  let loadedSkyboxHdr: THREE.DataTexture | null = null;
  const enemyGlbs = new Map<EnemyId, GLTF>();
  const attackSounds = new Map<EnemyId, AudioBuffer>();

  const releaseEnemyGlbs = (): void => {
    enemyGlbs.forEach((gltf) => {
      if (gltf.scene) {
        disposeObjectTree(gltf.scene);
      }
      gltf.animations = [];
    });
    enemyGlbs.clear();
  };

  const releaseAll = (): void => {
    loadedEnemiesDiffuseArray?.dispose();
    loadedGroundDiff?.dispose();
    loadedGroundNorm?.dispose();
    loadedSkyboxHdr?.dispose();
    loadedEnemiesDiffuseArray = null;
    loadedGroundDiff = null;
    loadedGroundNorm = null;
    loadedSkyboxHdr = null;

    releaseEnemyGlbs();
    attackSounds.clear();
  };

  try {
    const [enemiesDiffuseArray, groundDiff, groundNorm, skyboxHdr] =
      await Promise.all([
        track(
          assetLabelFromPath(SHARED_ASSETS.enemiesDiffuseArray),
          ktx2Loader
            .loadAsync(SHARED_ASSETS.enemiesDiffuseArray)
            .then((tex) => {
              if (aborted) {
                tex.dispose();
                return tex;
              }
              const configured = configureKtx2Texture(tex, {
                colorSpace: THREE.SRGBColorSpace,
                repeat: false,
                anisotropy: maxAnisotropy,
              });
              loadedEnemiesDiffuseArray = configured;
              return configured;
            }),
        ),
        track(
          assetLabelFromPath(SHARED_ASSETS.groundDiff),
          ktx2Loader.loadAsync(SHARED_ASSETS.groundDiff).then((tex) => {
            if (aborted) {
              tex.dispose();
              return tex;
            }
            const configured = configureKtx2Texture(tex, {
              colorSpace: THREE.SRGBColorSpace,
              repeat: true,
              anisotropy: maxAnisotropy,
            });
            loadedGroundDiff = configured;
            return configured;
          }),
        ),
        track(
          assetLabelFromPath(SHARED_ASSETS.groundNorm),
          ktx2Loader.loadAsync(SHARED_ASSETS.groundNorm).then((tex) => {
            if (aborted) {
              tex.dispose();
              return tex;
            }
            const configured = configureKtx2Texture(tex, {
              colorSpace: THREE.NoColorSpace,
              repeat: true,
              anisotropy: maxAnisotropy,
            });
            loadedGroundNorm = configured;
            return configured;
          }),
        ),
        track(
          assetLabelFromPath(SHARED_ASSETS.skyboxHdr),
          (
            hdrLoader.loadAsync(
              SHARED_ASSETS.skyboxHdr,
            ) as Promise<THREE.DataTexture>
          ).then((tex) => {
            if (aborted) {
              tex.dispose();
              return tex;
            }
            tex.mapping = THREE.EquirectangularReflectionMapping;
            loadedSkyboxHdr = tex;
            return tex;
          }),
        ),
        ...ENEMY_DEFS.map((def) =>
          track(
            assetLabelFromPath(def.glbPath),
            gltfLoader.loadAsync(def.glbPath).then((gltf) => {
              if (aborted) {
                if (gltf.scene) disposeObjectTree(gltf.scene);
                gltf.animations = [];
                return gltf;
              }
              enemyGlbs.set(def.id, gltf);
              return gltf;
            }),
          ),
        ),
        ...ENEMY_DEFS.map((def) =>
          track(
            assetLabelFromPath(def.attackSoundPath),
            audioLoader.loadAsync(def.attackSoundPath).then((buf) => {
              if (aborted) return buf;
              attackSounds.set(def.id, buf);
              return buf;
            }),
          ),
        ),
      ]);

    let disposed = false;

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      releaseAll();
    };

    return {
      enemiesDiffuseArray,
      groundDiff,
      groundNorm,
      skyboxHdr,
      enemyGlbs,
      attackSounds,
      releaseEnemyGlbs,
      dispose,
    };
  } catch (err) {
    aborted = true;
    await Promise.allSettled(assetPromises);
    releaseAll();
    throw err;
  } finally {
    ktx2Loader.dispose();
    dracoLoader.dispose();
  }
}
