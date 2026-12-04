import "./src/styles/demo.css";
import { DemoApp } from "./src/DemoApp";
import { DEMO_CONFIG } from "./src/config/demoConfig";

const rootId = DEMO_CONFIG.scene.names.rootElementId;
const root = document.getElementById(rootId);
if (!root) {
  throw new Error(`Root element #${rootId} not found`);
}

const app = new DemoApp(root);

window.addEventListener("beforeunload", () => {
  app.dispose();
});
