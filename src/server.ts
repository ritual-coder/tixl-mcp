import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TixlBridgeClient } from "./bridge/client.js";
import { OperatorCatalogStore } from "./catalog/store.js";
import { TIXL_GUIDE_MARKDOWN, TIXL_GUIDE_URI } from "./resources/guide.js";
import { registerReadOnlyAndCatalogTools } from "./tools/readonly.js";
import { EditingSessionState, registerEditingTools } from "./tools/editing.js";
import { registerPhase2Tools } from "./tools/phase2.js";

/**
 * Dangerous or test-only bridge methods that must NEVER be exposed as MCP tools.
 */
export const FORBIDDEN_BRIDGE_METHODS = new Set([
  "shutdown",
  "stallMainThread",
  "runBenchmark",
  "syncSkillQuest",
  "releaseGpuResources",
  "setFrameLatency",
  "setVSync",
]);

export interface CreateServerResult {
  server: McpServer;
  bridge: TixlBridgeClient;
  catalog: OperatorCatalogStore;
  session: EditingSessionState;
  registeredTools: string[];
}

export async function createTixlMcpServer(options?: {
  port?: number;
  prebuiltCatalogPath?: string;
}): Promise<CreateServerResult> {
  const bridge = new TixlBridgeClient({ port: options?.port });
  const catalog = new OperatorCatalogStore(options?.prebuiltCatalogPath);
  const session = new EditingSessionState();

  // Fast startup probe so Claude Code never hangs 25s if TiXL isn't open yet.
  // If TiXL is open: strictly gate registered tools on getVersion().methods immediately.
  // If TiXL is closed: start in lazy mode and verify getVersion().methods on first live call.
  let connectedAtStartup = false;
  try {
    const { version } = await bridge.initialize(1_500);
    catalog.loadCachedOverlay(version.editorVersion);
    connectedAtStartup = true;
  } catch {
    bridge.enableLazyMode();
    catalog.loadCachedOverlay(catalog.baseVersion);
  }

  const server = new McpServer({
    name: "tixl-mcp",
    version: "0.1.0",
  });

  // Register MCP guide resource
  server.resource(
    "how-tixl-works",
    TIXL_GUIDE_URI,
    {
      description:
        "Guide to how TiXL works (pull-based evaluation, core data types, 5 verified starter chains, rewiring/multi-input/enum rules).",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: TIXL_GUIDE_URI,
          mimeType: "text/markdown",
          text: TIXL_GUIDE_MARKDOWN,
        },
      ],
    })
  );

  const readOnlyTools = registerReadOnlyAndCatalogTools(server, bridge, catalog);
  const editingTools = registerEditingTools(server, bridge, catalog, session);
  const phase2Tools = registerPhase2Tools(server, bridge, catalog);
  const registeredTools = [...readOnlyTools, ...editingTools, ...phase2Tools];

  if (connectedAtStartup) {
    await bridge.setAgentState("ready", `MCP ready (${registeredTools.length} tools)`);
  }

  return { server, bridge, catalog, session, registeredTools };
}

export async function startStdioServer(): Promise<void> {
  const { server, bridge, registeredTools } = await createTixlMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (bridge.isInitialized) {
    console.error(
      `[tixl-mcp] Connected to TiXL ${bridge.versionInfo?.editorVersion ?? "unknown"} on 127.0.0.1:${bridge.port}; registered ${registeredTools.length} tools.`
    );
  } else {
    console.error(
      `[tixl-mcp] TiXL not detected on 127.0.0.1:${bridge.port} yet; started in lazy-connect mode with ${registeredTools.length} tools (catalog tools available immediately; live tools will connect once TiXL is running).`
    );
  }

  const shutdown = () => {
    bridge.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
