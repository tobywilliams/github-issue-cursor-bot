import "./load-env.js";
import { startWebServer } from "./web-server.js";

void startWebServer().catch((error) => {
  console.error("Failed to start web server:", error);
  process.exit(1);
});
