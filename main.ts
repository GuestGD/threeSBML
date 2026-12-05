import "./src/styles/demo.css";
import { DemoApp } from "./src/DemoApp";
import { RENDERER_CONFIG } from "./src/config/rendererConfig";

const rootId = RENDERER_CONFIG.rootElementId;
const root = document.getElementById(rootId);
if (!root) {
  throw new Error(`Root element #${rootId} not found`);
}

const app = new DemoApp(root);

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) {
    app.dispose();
  }
});
