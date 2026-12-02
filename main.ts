import "./src/styles/demo.css";
import { DemoApp } from "./src/DemoApp";

const root = document.getElementById("app");
if (!root) {
  throw new Error("Root element #app not found");
}

const app = new DemoApp(root);

window.addEventListener("beforeunload", () => {
  app.dispose();
});
