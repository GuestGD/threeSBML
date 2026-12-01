import "./src/styles/demo.css";
import { DEMO_CONFIG, ENEMY_DEFS } from "./src/config/demoConfig";

const appEl = document.getElementById("app");
if (appEl) {
  appEl.dataset.ready = "true";
  appEl.dataset.enemyTypes = String(ENEMY_DEFS.length);
  appEl.dataset.defaultCount = String(DEMO_CONFIG.enemiesPerType.default);
}
