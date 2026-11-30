import * as THREE from "three";
import { RGBELoader } from "three/examples/jsm/loaders/RGBELoader";

export async function loadSkybox(scene: THREE.Scene, skyboxURL: string): Promise<THREE.Texture> {
  return new Promise<THREE.Texture>((resolve, reject) => {
    new RGBELoader()
      .setDataType(THREE.HalfFloatType)
      .load(skyboxURL, (texture: THREE.Texture) => {
        texture.mapping = THREE.EquirectangularReflectionMapping;
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;

        scene.background = texture;
        scene.environment = texture;

        resolve(texture);
      });
  });
}
