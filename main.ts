import * as THREE from "three";

import { setupScene } from "./src/setupScene";
import { updateControls } from "./src/setupControls";
import { DebugInspector } from "./src/debug/DebugInspector";
import "./src/styles/main.css";
import type { SkinnedBatchMaterial } from "./src/batchedMesh/threeSBML/SkinnedBatchMaterial";

const clock = new THREE.Clock();

const { scene, camera, renderer, batchedEnemies } = await setupScene();

const inspector = new DebugInspector(renderer, 12);

function animate() {
  requestAnimationFrame(animate);

  const delta = clock.getDelta();

  // Debug updates
  inspector.update();

  // Game logic updates
  updateControls(scene);

  if (batchedEnemies) {
    batchedEnemies.update(camera);
    (batchedEnemies.material as SkinnedBatchMaterial).updateAnimations(delta);
  }

  renderer.render(scene, camera);
}

animate();
