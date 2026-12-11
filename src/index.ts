#!/usr/bin/env node
import { startStdioServer } from "./server.js";

startStdioServer().catch((err) => {
  console.error("[tixl-mcp] Fatal startup error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
