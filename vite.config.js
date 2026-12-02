import { defineConfig } from "vite";

export default defineConfig({
  optimizeDeps: {
    exclude: [
      "three/examples/jsm/loaders/KTX2Loader.js",
      "three/examples/jsm/loaders/DRACOLoader.js",
    ],
  },
});
