import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TixlBridgeClient } from "../bridge/client.js";
import type { BridgeContextResult, BridgeGraphStateResult } from "../bridge/types.js";
import type { OperatorCatalogStore } from "../catalog/store.js";
import { guidEquals, normalizeGuid } from "../guid.js";
import { TIXL_GUIDE_MARKDOWN } from "../resources/guide.js";
import { collectPostMutationFeedback } from "../bridge/diagnostics.js";

const ZERO_GUID = "00000000-0000-0000-0000-000000000000";

export function formatReadableGraph(
  graph: BridgeGraphStateResult,
  catalog: OperatorCatalogStore,
  options: {
    isFocused: boolean;
    filterChildIds?: Set<string>;
    structureVersion?: number;
  }
): Record<string, unknown> {
  const childById = new Map(graph.children.map((c) => [normalizeGuid(c.childId), c]));

  // Count multi-input positions strictly by list order per (targetParentOrChildId, targetSlotId)
  const targetSlotWireLists = new Map<string, number>();
  const annotatedConnections = graph.connections.map((conn) => {
    const srcId = normalizeGuid(conn.sourceParentOrChildId);
    const srcSlotId = normalizeGuid(conn.sourceSlotId);
    const tgtId = normalizeGuid(conn.targetParentOrChildId);
    const tgtSlotId = normalizeGuid(conn.targetSlotId);

    const key = `${tgtId}::${tgtSlotId}`;
    const listIndex = targetSlotWireLists.get(key) ?? 0;
    targetSlotWireLists.set(key, listIndex + 1);

    const srcChild = childById.get(srcId);
    const tgtChild = childById.get(tgtId);
    const srcOp = srcChild ? catalog.getBySymbolId(srcChild.symbolId) : undefined;
    const tgtOp = tgtChild ? catalog.getBySymbolId(tgtChild.symbolId) : undefined;

    const srcOutput = srcOp?.outputs.find((o) => o.id === srcSlotId);
    const tgtInput = tgtOp?.inputs.find((i) => i.id === tgtSlotId);
    const tgtGraphInput = tgtChild?.inputs.find((i) => normalizeGuid(i.id) === tgtSlotId);

    const entry: Record<string, unknown> = {
      sourceChildId: srcId,
      sourceNode: srcId === ZERO_GUID ? "(composition input)" : (srcChild?.name ?? srcChild?.symbolName ?? srcId),
      sourceOutputId: srcSlotId,
      sourceOutput: srcOutput?.name ?? srcSlotId,
      targetChildId: tgtId,
      targetNode: tgtId === ZERO_GUID ? "(composition output)" : (tgtChild?.name ?? tgtChild?.symbolName ?? tgtId),
      targetInputId: tgtSlotId,
      targetInput: tgtInput?.name ?? tgtGraphInput?.name ?? tgtSlotId,
    };

    if (tgtInput?.isMultiInput) {
      entry.multiInputIndex = listIndex;
    }

    return { entry, srcId, tgtId };
  });

  // Also mark multiInputIndex if any target slot ended up with > 1 wire (even for unknown ops)
  for (const item of annotatedConnections) {
    const key = `${item.tgtId}::${String(item.entry.targetInputId)}`;
    if ((targetSlotWireLists.get(key) ?? 0) > 1 && item.entry.multiInputIndex === undefined) {
      // Recount position for this key
      const idx = annotatedConnections
        .filter((x) => x.tgtId === item.tgtId && x.entry.targetInputId === item.entry.targetInputId)
        .indexOf(item);
      item.entry.multiInputIndex = idx;
    }
  }

  const filterIds = options.filterChildIds;
  const visibleChildren = filterIds
    ? graph.children.filter((c) => filterIds.has(normalizeGuid(c.childId)))
    : graph.children;

  const visibleConnections = filterIds
    ? annotatedConnections
        .filter((c) => filterIds.has(c.srcId) || filterIds.has(c.tgtId))
        .map((c) => c.entry)
    : annotatedConnections.map((c) => c.entry);

  const formattedChildren = visibleChildren.map((c) => {
    const op = catalog.getBySymbolId(c.symbolId);
    const node: Record<string, unknown> = {
      childId: normalizeGuid(c.childId),
      symbolId: normalizeGuid(c.symbolId),
      symbolName: c.symbolName,
      fullName: op?.fullName,
    };
    if (c.name) node.name = c.name;
    if (c.smartTitle) node.smartTitle = c.smartTitle;
    if (c.isBypassed) node.isBypassed = true;
    if (c.isDisabled) node.isDisabled = true;
    if (c.posX !== undefined && c.posY !== undefined) {
      node.pos = { x: Math.round(c.posX * 10) / 10, y: Math.round(c.posY * 10) / 10 };
    }
    if (c.status) node.status = c.status;
    if (c.statusMessage) node.statusMessage = c.statusMessage;
    if (c.statusInside) node.statusInside = c.statusInside;
    if (c.codeInputStatus?.length) node.codeInputStatus = c.codeInputStatus;
    if (c.inputs.length > 0) {
      node.inputs = c.inputs.map((inp) => ({
        id: normalizeGuid(inp.id),
        name: inp.name,
        value: inp.value,
        ...(inp.isDefault ? { isDefault: true } : {}),
      }));
    }
    return node;
  });

  return {
    compositionId: normalizeGuid(graph.symbolId),
    compositionName: graph.symbolName,
    structureVersion: options.structureVersion,
    diagnostics: options.isFocused
      ? "available"
      : "unavailable (composition not focused)",
    totalChildren: graph.children.length,
    returnedChildren: formattedChildren.length,
    children: formattedChildren,
    connections: visibleConnections,
    ...(graph.missingChildren?.length ? { missingChildren: graph.missingChildren } : {}),
    ...(graph.missingConnections?.length ? { missingConnections: graph.missingConnections } : {}),
  };
}

export function registerReadOnlyAndCatalogTools(
  server: McpServer,
  bridge: TixlBridgeClient,
  catalog: OperatorCatalogStore
): string[] {
  const registered: string[] = [];

  // 1. tixl_status
  if (
    bridge.hasMethod("getVersion") &&
    bridge.hasMethod("getPaths") &&
    bridge.hasMethod("getContext")
  ) {
    server.tool(
      "tixl_status",
      "Get TiXL version, runtime paths, currently focused composition, selected nodes, output window pin state, and catalog stats.",
      {},
      async () => {
        const data = await bridge.withAgentBusy("Checking TiXL status", "Status ready", async () => {
          const { result: version, envelope } = await bridge.call("getVersion");
          const { result: paths } = await bridge.call("getPaths");
          const { result: context } = await bridge.call<BridgeContextResult>("getContext");
          return {
            version,
            paths,
            context,
            frame: envelope.frame,
            structureVersion: envelope.structureVersion,
            catalog: {
              baseVersion: catalog.baseVersion,
              ...catalog.getSummaryCounts(),
            },
          };
        });
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      }
    );
    registered.push("tixl_status");
  }

  // 2. tixl_get_graph
  if (bridge.hasMethod("getGraphState")) {
    server.tool(
      "tixl_get_graph",
      "Inspect nodes and connections in the focused composition (or an optional nested compositionId without changing the user's view). Resolves slot GUIDs to readable names via the catalog, marks multi-input wires with list-order index, and reports whether node diagnostics are available. Filter with childIds or onlySelected on large scenes.",
      {
        compositionId: z
          .string()
          .optional()
          .describe("Optional composition symbol GUID to inspect without changing focus."),
        includeDefaults: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include unmodified default input values (default false to keep output compact)."),
        onlySelected: z
          .boolean()
          .optional()
          .default(false)
          .describe("Return only currently selected nodes (and wires touching them) in the focused composition."),
        childIds: z
          .array(z.string())
          .optional()
          .describe("Optional list of child node GUIDs to filter the response to."),
      },
      async ({ compositionId, includeDefaults, onlySelected, childIds }) => {
        const data = await bridge.withAgentBusy("Reading graph state", "Graph read", async () => {
          const { result: ctx } = await bridge.call<BridgeContextResult>("getContext");
          const params: Record<string, unknown> = { includeDefaults: includeDefaults ?? false };
          if (compositionId) params.compositionId = normalizeGuid(compositionId);

          const { result: graph, envelope } = await bridge.call<BridgeGraphStateResult>(
            "getGraphState",
            params
          );

          const isFocused =
            !compositionId || guidEquals(compositionId, ctx.compositionSymbolId);

          let filterSet: Set<string> | undefined;
          if (childIds && childIds.length > 0) {
            filterSet = new Set(childIds.map(normalizeGuid));
          } else if (onlySelected) {
            if (!isFocused) {
              throw new Error("onlySelected can only be used on the focused composition.");
            }
            filterSet = new Set((ctx.selectedChildren ?? []).map((s) => normalizeGuid(s.childId)));
          }

          return formatReadableGraph(graph, catalog, {
            isFocused,
            filterChildIds: filterSet,
            structureVersion: envelope.structureVersion,
          });
        });

        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      }
    );
    registered.push("tixl_get_graph");
  }

  // 3. tixl_screenshot
  if (bridge.hasMethod("screenshot") && bridge.hasMethod("pumpFrames")) {
    server.tool(
      "tixl_screenshot",
      "Capture a PNG screenshot from TiXL (pumps 2 frames first). Target 'output' captures the rendered output window texture (default); 'ui' captures the full editor UI cross-platform.",
      {
        target: z
          .enum(["output", "ui"])
          .optional()
          .default("output")
          .describe("'output' for rendered texture (default) or 'ui' for full editor window."),
      },
      async ({ target }) => {
        const captured = await bridge.withAgentBusy(
          `Capturing ${target} screenshot`,
          "Screenshot captured",
          async () => {
            const paths = bridge.pathsInfo ?? (await bridge.initialize()).paths;
            const outDir = paths.temp;
            fs.mkdirSync(outDir, { recursive: true });
            const filename = `tixl-mcp-${target}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`;
            const outPath = path.join(outDir, filename);

            await bridge.call("pumpFrames", { count: 2 });
            const { result } = await bridge.call<{ path: string }>(
              "screenshot",
              { target, path: outPath },
              20_000
            );

            const savedPath = result?.path || outPath;
            const bytes = fs.readFileSync(savedPath);
            return { savedPath, base64: bytes.toString("base64"), sizeBytes: bytes.length };
          }
        );

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                target,
                path: captured.savedPath,
                sizeBytes: captured.sizeBytes,
              }),
            },
            {
              type: "image",
              data: captured.base64,
              mimeType: "image/png",
            },
          ],
        };
      }
    );
    registered.push("tixl_screenshot");
  }

  // 4. tixl_search_operators (catalog)
  server.tool(
    "tixl_search_operators",
    "Search the TiXL operator catalog by name, namespace, AKA alias, or description. Always search before guessing operator names.",
    {
      query: z.string().min(1).describe("Search keywords, operator name, or alias."),
      limit: z.number().int().min(1).max(50).optional().default(15),
      includeExamples: z.boolean().optional().default(false),
    },
    async ({ query, limit, includeExamples }) => {
      const hits = catalog.search(query, limit, includeExamples);
      const result = hits.map((op) => ({
        fullName: op.fullName,
        shortName: op.shortName,
        symbolId: op.symbolId,
        namespace: op.namespace,
        summary: op.summary,
        ...(op.aliases.length > 0 ? { aliases: op.aliases } : {}),
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ query, count: result.length, results: result }, null, 2),
          },
        ],
      };
    }
  );
  registered.push("tixl_search_operators");

  // 5. tixl_describe_operator (catalog)
  server.tool(
    "tixl_describe_operator",
    "Describe a TiXL operator's exact inputs, outputs, slot GUIDs, types, isMultiInput flags, value vs connection-only flags, enum options (mapped-int vs native-name), defaults, relevancy, anomalies, and help text.",
    {
      nameOrId: z
        .string()
        .min(1)
        .describe("Operator symbolId (GUID), full namespaced name (e.g. Lib.field.adjust.NoiseDisplaceSDF), or unambiguous short name."),
    },
    async ({ nameOrId }) => {
      const res = catalog.resolveOperator(nameOrId);
      if (!res.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error: res.message,
                  reason: res.reason,
                  candidates: res.candidates.map((c) => ({
                    fullName: c.fullName,
                    symbolId: c.symbolId,
                  })),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const op = res.operator;
      const details = {
        fullName: op.fullName,
        shortName: op.shortName,
        symbolId: op.symbolId,
        namespace: op.namespace,
        packageName: op.packageName,
        summary: op.summary,
        helpText: op.helpText,
        aliases: op.aliases,
        inputs: op.inputs.map((inp) => ({
          name: inp.name,
          id: inp.id,
          type: inp.type,
          isMultiInput: inp.isMultiInput,
          editableMode: inp.isConnectionOnly
            ? "connection-only (use tixl_connect, NOT tixl_set_input)"
            : inp.hasJsonConverter === null
              ? "unknown-type (refresh catalog)"
              : "value (settable via tixl_set_input)",
          defaultValue: inp.defaultValue,
          ...(inp.relevancy ? { relevancy: inp.relevancy } : {}),
          ...(inp.description ? { description: inp.description } : {}),
          ...(inp.enumKind
            ? {
                enumKind: inp.enumKind,
                enumType: inp.enumType,
                enumIsFlags: inp.enumIsFlags ?? false,
                ...(inp.enumUnresolved
                  ? { enumUnresolved: true, note: "External enum; pass integer only." }
                  : { enumOptions: inp.enumValues }),
              }
            : {}),
          ...(inp.anomaly ? { anomaly: inp.anomaly } : {}),
        })),
        outputs: op.outputs.map((out) => ({
          name: out.name,
          id: out.id,
          type: out.type,
        })),
      };

      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }] };
    }
  );
  registered.push("tixl_describe_operator");

  // 6. tixl_refresh_catalog (catalog)
  server.tool(
    "tixl_refresh_catalog",
    "Rescan user projects and extensions (.t3, .t3ui, .cs, RegisterType) and optionally call exportOperatorDocs, updating the version-keyed catalog cache and reporting any count swings.",
    {
      projectName: z
        .string()
        .optional()
        .describe("Optional single project folder name to rescan; omit to rescan all user projects and extensions."),
      exportDocs: z
        .boolean()
        .optional()
        .default(false)
        .describe("Also invoke TiXL's exportOperatorDocs command (may fail on macOS read-only app cwd)."),
    },
    async ({ projectName, exportDocs }) => {
      const report = await bridge.withAgentBusy(
        "Refreshing operator catalog",
        "Catalog refreshed",
        async () =>
          catalog.refreshUserCatalog(bridge, {
            projectName,
            callExportDocs: exportDocs,
          })
      );
      return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
    }
  );
  registered.push("tixl_refresh_catalog");

  // 7. tixl_guide (direct tool for Claude Code in addition to MCP resource)
  server.tool(
    "tixl_guide",
    "Read the 'How TiXL works' guide: pull-based evaluation, core data types, 5 verified starter chains (2D FX, 3D scene + lighting, audio-reactive, particles, SDF raymarch), CustomPixelShader built-in variables, and rewiring/multi-input/enum rules. Call this once at the start of a TiXL session.",
    {},
    async () => ({
      content: [{ type: "text", text: TIXL_GUIDE_MARKDOWN }],
    })
  );
  registered.push("tixl_guide");

  // 8. tixl_get_diagnostics (pure read-only shader errors, log warnings/errors, and focused node diagnostics)
  if (bridge.hasMethod("getShaderErrors") || bridge.hasMethod("getLogTail")) {
    server.tool(
      "tixl_get_diagnostics",
      "Read-only diagnostics check: returns current Slang shader compile errors, recent log warnings/errors since the last check (without modifying the graph), and focused-composition node diagnostics (status, statusMessage, statusInside, codeInputStatus).",
      {
        pumpFrame: z
          .boolean()
          .optional()
          .default(false)
          .describe("Optionally pump 1 frame before checking so pending shader compilations settle."),
        clearShaderErrors: z
          .boolean()
          .optional()
          .default(false)
          .describe("If true, clear TiXL's recent shader error buffer after reading."),
      },
      async ({ pumpFrame, clearShaderErrors }) => {
        const data = await bridge.withAgentBusy("Checking diagnostics", "Diagnostics checked", async () => {
          const feedback = await collectPostMutationFeedback(bridge, { skipPump: !pumpFrame });
          if (clearShaderErrors && bridge.hasMethod("getShaderErrors")) {
            await bridge.call("getShaderErrors", { clear: true });
          }
          return { ...feedback, clearedShaderErrors: clearShaderErrors };
        });
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      }
    );
    registered.push("tixl_get_diagnostics");
  }

  return registered;
}
