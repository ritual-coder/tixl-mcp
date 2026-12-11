import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TixlBridgeClient } from "../bridge/client.js";
import { checkOutOfBoundLog, collectPostMutationFeedback } from "../bridge/diagnostics.js";
import type {
  BridgeContextResult,
  BridgeGraphConnection,
  BridgeGraphStateResult,
  BridgeLogTailResult,
  ReplacedWireRecord,
} from "../bridge/types.js";
import type { OperatorCatalogStore } from "../catalog/store.js";
import type { CatalogInputSlot, CatalogOperator, CatalogOutputSlot } from "../catalog/types.js";
import { guidEquals, isGuid, normalizeGuid } from "../guid.js";

const SET_INPUT_WORKED_EXAMPLES = `Set an operator input value in TiXL.
Refuses connection-only inputs (Command, Texture2D, MeshBuffers, BufferWithViews, ShaderGraphNode, etc.) up front so you never hit TiXL's silent no-op bug — use tixl_connect for those.
Enum inputs accept either option names or integers; the MCP translates automatically (mapped-int enums send integers; native-name enums send canonical string names, or "A, B" for [Flags]).

Worked JSON value examples:
- float / double: 0.5
- int: 4
- bool: true
- string: "hello"
- Vector2: {"X": 1.0, "Y": 2.0} (or [1.0, 2.0] / {"x": 1, "y": 2})
- Vector3: {"X": 0.0, "Y": 1.0, "Z": -2.0} (or [0, 1, -2])
- Vector4 / color: {"X": 1.0, "Y": 0.5, "Z": 0.2, "W": 1.0} (or [1, 0.5, 0.2, 1] / {"r": 1, "g": 0.5, "b": 0.2, "a": 1})
- Int2: {"X": 1920, "Y": 1080} (or [1920, 1080])
- List<float> / List<int> / List<string>: {"Values": [1, 2, 3]} (or bare [1, 2, 3])
- Mapped-int enum (e.g. RaymarchField.UVMapping): "Local_Triplanar" or 1
- Native-name enum (e.g. DrawMesh.Culling): "None" or 1`;

export class EditingSessionState {
  readonly replacedWires: ReplacedWireRecord[] = [];

  recordReplacedWire(rec: ReplacedWireRecord): void {
    this.replacedWires.push(rec);
  }
}

async function getLatestLogSeq(bridge: TixlBridgeClient): Promise<number | null> {
  if (!bridge.hasMethod("getLogTail")) return null;
  const { result } = await bridge.call<BridgeLogTailResult>("getLogTail", { minLevel: "debug" });
  return typeof result.latestSeq === "number" ? result.latestSeq : null;
}

async function strictSelect(
  bridge: TixlBridgeClient,
  childIds: string[],
  add = false
): Promise<{ selectedCount: number }> {
  const normalized = childIds.map(normalizeGuid);
  const { result } = await bridge.call<{ selectedCount: number; notFound?: string[] }>("select", {
    childIds: normalized,
    add,
  });
  if (result.notFound && result.notFound.length > 0) {
    throw new Error(
      `select failed: node(s) not found in the focused composition: ${result.notFound.join(", ")}. (select only works in the focused composition.)`
    );
  }
  return { selectedCount: result.selectedCount };
}

async function lookupOperatorWithAutoRefresh(
  symbolId: string,
  bridge: TixlBridgeClient,
  catalog: OperatorCatalogStore
): Promise<{ operator?: CatalogOperator; autoRefreshed: boolean }> {
  const existing = catalog.getBySymbolId(symbolId);
  if (existing) return { operator: existing, autoRefreshed: false };

  // Operator missing from catalog (e.g. created recently in a user project): refresh automatically once
  try {
    await catalog.refreshUserCatalog(bridge, { callExportDocs: false });
  } catch {
    // Best-effort auto-refresh
  }
  return { operator: catalog.getBySymbolId(symbolId), autoRefreshed: true };
}

async function resolveOperatorNameOrIdWithAutoRefresh(
  nameOrId: string,
  bridge: TixlBridgeClient,
  catalog: OperatorCatalogStore
) {
  let res = catalog.resolveOperator(nameOrId);
  if (res.ok || res.reason === "ambiguous") return { res, autoRefreshed: false };

  try {
    await catalog.refreshUserCatalog(bridge, { callExportDocs: false });
  } catch {
    // Best-effort auto-refresh
  }
  res = catalog.resolveOperator(nameOrId);
  return { res, autoRefreshed: true };
}

function describeExistingWire(
  conn: BridgeGraphConnection,
  graph: BridgeGraphStateResult,
  catalog: OperatorCatalogStore
): {
  sourceChildId: string;
  sourceNodeName: string;
  sourceOutputId: string;
  sourceOutputName: string;
} {
  const srcChildId = normalizeGuid(conn.sourceParentOrChildId);
  const srcSlotId = normalizeGuid(conn.sourceSlotId);
  const srcChild = graph.children.find((c) => guidEquals(c.childId, srcChildId));
  const srcOp = srcChild ? catalog.getBySymbolId(srcChild.symbolId) : undefined;
  const srcOut = srcOp?.outputs.find((o) => guidEquals(o.id, srcSlotId));

  return {
    sourceChildId: srcChildId,
    sourceNodeName: srcChild?.name ?? srcChild?.symbolName ?? srcChildId,
    sourceOutputId: srcSlotId,
    sourceOutputName: srcOut?.name ?? srcSlotId,
  };
}

function filterWiresToTargetInput(
  connections: BridgeGraphConnection[],
  targetChildId: string,
  targetSlotId: string
): BridgeGraphConnection[] {
  return connections.filter(
    (c) =>
      guidEquals(c.targetParentOrChildId, targetChildId) &&
      guidEquals(c.targetSlotId, targetSlotId)
  );
}

function isErrorResult(payload: Record<string, unknown>) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function okResult(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

// ---------------------------------------------------------------------------
// Core Connect Implementation (used by both tixl_connect and tixl_build_chain)
// ---------------------------------------------------------------------------

interface ConnectCoreArgs {
  compositionId?: string;
  sourceChildId: string;
  sourceOutput?: string;
  targetChildId: string;
  targetInput: string;
  multiInputIndex?: number;
  position?: "append" | "first";
  replace?: boolean;
}

interface ConnectCoreResult {
  ok: boolean;
  error?: string;
  details?: Record<string, unknown>;
  sourceChildId?: string;
  sourceOutputId?: string;
  sourceOutputName?: string;
  targetChildId?: string;
  targetInputId?: string;
  targetInputName?: string;
  isMultiInput?: boolean;
  multiInputIndex?: number;
  totalWiresOnInput?: number;
  replacedWire?: ReplacedWireRecord;
  postCheckNote?: string;
  undoStepCreated?: boolean;
}

async function performSafeConnect(
  args: ConnectCoreArgs,
  bridge: TixlBridgeClient,
  catalog: OperatorCatalogStore,
  session: EditingSessionState
): Promise<ConnectCoreResult> {
  const compParam = args.compositionId ? normalizeGuid(args.compositionId) : undefined;
  const srcChildId = normalizeGuid(args.sourceChildId);
  const tgtChildId = normalizeGuid(args.targetChildId);

  const gsParams: Record<string, unknown> = { includeDefaults: false };
  if (compParam) gsParams.compositionId = compParam;
  const { result: graphBefore } = await bridge.call<BridgeGraphStateResult>(
    "getGraphState",
    gsParams
  );
  const effectiveCompId = normalizeGuid(graphBefore.symbolId);

  const srcNode = graphBefore.children.find((c) => guidEquals(c.childId, srcChildId));
  if (!srcNode) {
    return {
      ok: false,
      error: `Source node "${srcChildId}" not found in composition "${graphBefore.symbolName}".`,
    };
  }
  const tgtNode = graphBefore.children.find((c) => guidEquals(c.childId, tgtChildId));
  if (!tgtNode) {
    return {
      ok: false,
      error: `Target node "${tgtChildId}" not found in composition "${graphBefore.symbolName}".`,
    };
  }

  // Resolve operators in catalog (with automatic refresh if missing)
  const { operator: srcOp } = await lookupOperatorWithAutoRefresh(srcNode.symbolId, bridge, catalog);
  const { operator: tgtOp } = await lookupOperatorWithAutoRefresh(tgtNode.symbolId, bridge, catalog);

  // Resolve source output slot if operator is known
  let resolvedSourceOutput: CatalogOutputSlot | undefined;
  if (srcOp) {
    const outRes = catalog.resolveOutputSlot(srcOp, args.sourceOutput);
    if (!outRes.ok) {
      return { ok: false, error: outRes.message, details: { suggestions: outRes.suggestions } };
    }
    resolvedSourceOutput = outRes.slot;
  }

  // Resolve target input slot if operator is known
  let resolvedTargetInput: CatalogInputSlot | undefined;
  if (tgtOp) {
    const inRes = catalog.resolveInputSlot(tgtOp, args.targetInput);
    if (!inRes.ok) {
      return { ok: false, error: inRes.message, details: { suggestions: inRes.suggestions } };
    }
    resolvedTargetInput = inRes.slot;
  }

  // Pre-check type compatibility when both slots are known
  if (
    resolvedSourceOutput &&
    resolvedTargetInput &&
    resolvedSourceOutput.type !== "unknown" &&
    resolvedTargetInput.type !== "unknown" &&
    resolvedSourceOutput.type !== resolvedTargetInput.type &&
    resolvedTargetInput.type !== "object"
  ) {
    return {
      ok: false,
      error: `Type mismatch: ${srcOp!.shortName}.${resolvedSourceOutput.name} (${resolvedSourceOutput.type}) cannot connect to ${tgtOp!.shortName}.${resolvedTargetInput.name} (${resolvedTargetInput.type}).`,
    };
  }

  // =========================================================================
  // CASE C: Target operator or input STILL missing from catalog after refresh
  // =========================================================================
  if (!resolvedTargetInput) {
    const wiresToNodeBefore = graphBefore.connections.filter((c) =>
      guidEquals(c.targetParentOrChildId, tgtChildId)
    );
    const connectParams: Record<string, unknown> = {
      sourceChildId: srcChildId,
      targetChildId: tgtChildId,
      targetInput: args.targetInput,
      multiInputIndex: 0,
    };
    if (resolvedSourceOutput) connectParams.sourceOutput = resolvedSourceOutput.id;
    else if (args.sourceOutput) connectParams.sourceOutput = args.sourceOutput;
    if (compParam) connectParams.compositionId = compParam;

    await bridge.call("connect", connectParams);

    const { result: graphAfter } = await bridge.call<BridgeGraphStateResult>(
      "getGraphState",
      gsParams
    );
    const wiresToNodeAfter = graphAfter.connections.filter((c) =>
      guidEquals(c.targetParentOrChildId, tgtChildId)
    );

    // Find which targetSlotId received the new wire
    const addedWire = wiresToNodeAfter.find(
      (after) =>
        guidEquals(after.sourceParentOrChildId, srcChildId) &&
        (!resolvedSourceOutput || guidEquals(after.sourceSlotId, resolvedSourceOutput.id))
    );

    if (!addedWire) {
      return {
        ok: false,
        error: `Connected to unknown operator "${tgtNode.symbolName}" input "${args.targetInput}", but post-check did not find the wire in getGraphState.`,
      };
    }

    const slotId = normalizeGuid(addedWire.targetSlotId);
    const slotWiresBefore = filterWiresToTargetInput(wiresToNodeBefore, tgtChildId, slotId);
    const slotWiresAfter = filterWiresToTargetInput(wiresToNodeAfter, tgtChildId, slotId);

    // Check if a previous wire vanished (single input overwrite!)
    let replacedWire: ReplacedWireRecord | undefined;
    if (slotWiresBefore.length === 1 && slotWiresAfter.length === 1) {
      const oldWire = slotWiresBefore[0];
      const stillPresent = slotWiresAfter.some(
        (w) =>
          guidEquals(w.sourceParentOrChildId, oldWire.sourceParentOrChildId) &&
          guidEquals(w.sourceSlotId, oldWire.sourceSlotId)
      );
      if (!stillPresent) {
        const prevDesc = describeExistingWire(oldWire, graphBefore, catalog);
        replacedWire = {
          timestamp: new Date().toISOString(),
          compositionId: effectiveCompId,
          targetChildId: tgtChildId,
          targetNodeName: tgtNode.name ?? tgtNode.symbolName,
          targetInputId: slotId,
          targetInputName: args.targetInput,
          replacedSourceChildId: prevDesc.sourceChildId,
          replacedSourceNodeName: prevDesc.sourceNodeName,
          replacedSourceOutputId: prevDesc.sourceOutputId,
          replacedSourceOutputName: prevDesc.sourceOutputName,
          reason: "unknown_input_post_check",
        };
        session.recordReplacedWire(replacedWire);
      }
    }

    const postNote =
      slotWiresAfter.length > 1
        ? `Operator "${tgtNode.symbolName}" was not in the catalog; connected at index 0 and verified AFTER connecting: target input is a multi-input with ${slotWiresAfter.length} wires. Consider running tixl_refresh_catalog.`
        : replacedWire
          ? `Operator "${tgtNode.symbolName}" was not in the catalog; connected and checked AFTER connecting: a previous wire (${replacedWire.replacedSourceNodeName}.${replacedWire.replacedSourceOutputName}) was replaced and cannot be undone. Run tixl_refresh_catalog.`
          : `Operator "${tgtNode.symbolName}" was not in the catalog; connected and verified AFTER connecting. Run tixl_refresh_catalog.`;

    return {
      ok: true,
      sourceChildId: srcChildId,
      sourceOutputId: normalizeGuid(addedWire.sourceSlotId),
      sourceOutputName: resolvedSourceOutput?.name ?? normalizeGuid(addedWire.sourceSlotId),
      targetChildId: tgtChildId,
      targetInputId: slotId,
      targetInputName: args.targetInput,
      isMultiInput: slotWiresAfter.length > 1,
      multiInputIndex: slotWiresAfter.length > 1 ? 0 : undefined,
      totalWiresOnInput: slotWiresAfter.length,
      replacedWire,
      postCheckNote: postNote,
      undoStepCreated: true,
    };
  }

  // =========================================================================
  // CASE A: Known SINGLE input (works around single-input replace/undo bug)
  // =========================================================================
  if (!resolvedTargetInput.isMultiInput) {
    const existingWires = filterWiresToTargetInput(
      graphBefore.connections,
      tgtChildId,
      resolvedTargetInput.id
    );

    if (existingWires.length > 0 && !args.replace) {
      const existing = describeExistingWire(existingWires[0], graphBefore, catalog);
      return {
        ok: false,
        error: `Input "${tgtNode.symbolName}.${resolvedTargetInput.name}" is already connected from ${existing.sourceNodeName}.${existing.sourceOutputName} (${existing.sourceChildId}). Replacing a single-input wire in TiXL cannot be undone! Pass replace: true to overwrite it.`,
        details: { existingWire: existing },
      };
    }

    const connectParams: Record<string, unknown> = {
      sourceChildId: srcChildId,
      targetChildId: tgtChildId,
      targetInput: resolvedTargetInput.id,
      multiInputIndex: 0,
    };
    if (resolvedSourceOutput) connectParams.sourceOutput = resolvedSourceOutput.id;
    else if (args.sourceOutput) connectParams.sourceOutput = args.sourceOutput;
    if (compParam) connectParams.compositionId = compParam;

    await bridge.call("connect", connectParams);

    const { result: graphAfter } = await bridge.call<BridgeGraphStateResult>(
      "getGraphState",
      gsParams
    );
    const wiresAfter = filterWiresToTargetInput(
      graphAfter.connections,
      tgtChildId,
      resolvedTargetInput.id
    );
    const confirmed = wiresAfter.find(
      (w) =>
        guidEquals(w.sourceParentOrChildId, srcChildId) &&
        (!resolvedSourceOutput || guidEquals(w.sourceSlotId, resolvedSourceOutput.id))
    );
    if (!confirmed) {
      return {
        ok: false,
        error: `TiXL returned ok for connect, but the expected wire to ${tgtNode.symbolName}.${resolvedTargetInput.name} was not found in getGraphState.`,
      };
    }

    let replacedWire: ReplacedWireRecord | undefined;
    if (existingWires.length > 0) {
      const prevDesc = describeExistingWire(existingWires[0], graphBefore, catalog);
      replacedWire = {
        timestamp: new Date().toISOString(),
        compositionId: effectiveCompId,
        targetChildId: tgtChildId,
        targetNodeName: tgtNode.name ?? tgtNode.symbolName,
        targetInputId: resolvedTargetInput.id,
        targetInputName: resolvedTargetInput.name,
        replacedSourceChildId: prevDesc.sourceChildId,
        replacedSourceNodeName: prevDesc.sourceNodeName,
        replacedSourceOutputId: prevDesc.sourceOutputId,
        replacedSourceOutputName: prevDesc.sourceOutputName,
        reason: "replace_flag",
      };
      session.recordReplacedWire(replacedWire);
    }

    return {
      ok: true,
      sourceChildId: srcChildId,
      sourceOutputId: normalizeGuid(confirmed.sourceSlotId),
      sourceOutputName: resolvedSourceOutput?.name ?? normalizeGuid(confirmed.sourceSlotId),
      targetChildId: tgtChildId,
      targetInputId: resolvedTargetInput.id,
      targetInputName: resolvedTargetInput.name,
      isMultiInput: false,
      totalWiresOnInput: wiresAfter.length,
      replacedWire,
      undoStepCreated: true,
    };
  }

  // =========================================================================
  // CASE B: Known MULTI-INPUT (works around out-of-bounds silent ok + empty undo)
  // =========================================================================
  const existingWires = filterWiresToTargetInput(
    graphBefore.connections,
    tgtChildId,
    resolvedTargetInput.id
  );
  const currentCount = existingWires.length;

  let desiredIndex: number;
  if (args.multiInputIndex !== undefined) {
    if (!Number.isInteger(args.multiInputIndex) || args.multiInputIndex < 0 || args.multiInputIndex > currentCount) {
      return {
        ok: false,
        error: `Invalid multiInputIndex ${args.multiInputIndex} for ${tgtNode.symbolName}.${resolvedTargetInput.name}: input currently has ${currentCount} wire(s), so valid indices are 0..${currentCount}. (Refused before calling TiXL to avoid silent Out-of-bound no-op.)`,
      };
    }
    desiredIndex = args.multiInputIndex;
  } else if (args.position === "first") {
    desiredIndex = 0;
  } else {
    // Default: append at current wire count
    desiredIndex = currentCount;
  }

  const seqBefore = await getLatestLogSeq(bridge);
  const connectParams: Record<string, unknown> = {
    sourceChildId: srcChildId,
    targetChildId: tgtChildId,
    targetInput: resolvedTargetInput.id,
    multiInputIndex: desiredIndex,
  };
  if (resolvedSourceOutput) connectParams.sourceOutput = resolvedSourceOutput.id;
  else if (args.sourceOutput) connectParams.sourceOutput = args.sourceOutput;
  if (compParam) connectParams.compositionId = compParam;

  await bridge.call("connect", connectParams);

  // Always verify by list position in getGraphState AND check getLogTail for "Out of bound"
  const { result: graphAfter } = await bridge.call<BridgeGraphStateResult>(
    "getGraphState",
    gsParams
  );
  const wiresAfter = filterWiresToTargetInput(
    graphAfter.connections,
    tgtChildId,
    resolvedTargetInput.id
  );
  const oobCheck = await checkOutOfBoundLog(bridge, seqBefore);

  const wireAtExpectedPos = wiresAfter[desiredIndex];
  const positionMatches =
    wiresAfter.length === currentCount + 1 &&
    wireAtExpectedPos !== undefined &&
    guidEquals(wireAtExpectedPos.sourceParentOrChildId, srcChildId) &&
    (!resolvedSourceOutput || guidEquals(wireAtExpectedPos.sourceSlotId, resolvedSourceOutput.id));

  if (!positionMatches || oobCheck.found) {
    // Undo once to drop TiXL's empty undo step!
    if (bridge.hasMethod("undo")) {
      await bridge.callRaw("undo");
    }
    return {
      ok: false,
      error: `Multi-input connect verification failed on ${tgtNode.symbolName}.${resolvedTargetInput.name} at index ${desiredIndex} (expected ${currentCount + 1} wires, got ${wiresAfter.length}${oobCheck.found ? "; TiXL logged Out of bound" : ""}). Rolled back empty undo step.`,
      details: oobCheck.found ? { outOfBoundLog: oobCheck.matches } : undefined,
    };
  }

  return {
    ok: true,
    sourceChildId: srcChildId,
    sourceOutputId: normalizeGuid(wireAtExpectedPos.sourceSlotId),
    sourceOutputName: resolvedSourceOutput?.name ?? normalizeGuid(wireAtExpectedPos.sourceSlotId),
    targetChildId: tgtChildId,
    targetInputId: resolvedTargetInput.id,
    targetInputName: resolvedTargetInput.name,
    isMultiInput: true,
    multiInputIndex: desiredIndex,
    totalWiresOnInput: wiresAfter.length,
    undoStepCreated: true,
  };
}

// ---------------------------------------------------------------------------
// Register All Step 2 Tools (Capability-Gated by bridge.hasMethod)
// ---------------------------------------------------------------------------

export function registerEditingTools(
  server: McpServer,
  bridge: TixlBridgeClient,
  catalog: OperatorCatalogStore,
  session: EditingSessionState
): string[] {
  const registered: string[] = [];

  // 1. tixl_open_project
  if (bridge.hasMethod("openProject")) {
    server.tool(
      "tixl_open_project",
      "Open an existing TiXL project by display name or root symbolId.",
      {
        name: z.string().optional().describe("Project display name (short or full form)."),
        symbolId: z.string().optional().describe("Explicit home symbol GUID to open."),
        pinOutput: z.boolean().optional().default(true),
      },
      async ({ name, symbolId, pinOutput }) => {
        if (!name && !symbolId) {
          return isErrorResult({ error: "Provide either 'name' or 'symbolId'." });
        }
        const data = await bridge.withAgentBusy("Opening project", "Project opened", async () => {
          const params: Record<string, unknown> = { pinOutput };
          if (name) params.name = name;
          if (symbolId) params.symbolId = normalizeGuid(symbolId);
          const { result } = await bridge.call<Record<string, unknown>>("openProject", params, 30_000);
          const feedback = await collectPostMutationFeedback(bridge);
          return { ...result, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_open_project");
  }

  // 2. tixl_new_project
  if (bridge.hasMethod("newProject")) {
    server.tool(
      "tixl_new_project",
      "Create and compile a new TiXL project (blocks TiXL's frame loop while compiling; generous timeout).",
      {
        name: z.string().min(1).describe("Project namespace/name (e.g. 'user.MySketch')."),
      },
      async ({ name }) => {
        const data = await bridge.withAgentBusy(`Creating project ${name}`, "Project created", async () => {
          const { result } = await bridge.call<Record<string, unknown>>(
            "newProject",
            { name },
            90_000
          );
          const feedback = await collectPostMutationFeedback(bridge);
          return { ...result, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_new_project");
  }

  // 3. tixl_add_op
  if (bridge.hasMethod("addOp")) {
    server.tool(
      "tixl_add_op",
      "Add an operator node to the focused composition (or a nested compositionId without changing view). Accepts symbolId, full namespaced name (e.g. Lib.field.adjust.NoiseDisplaceSDF), or unambiguous short name. Ambiguous short names are refused with the candidate list. Node diagnostics are only available for the focused composition.",
      {
        operator: z
          .string()
          .min(1)
          .describe("Operator symbolId (GUID), full namespaced name, or unambiguous short name."),
        compositionId: z.string().optional().describe("Optional nested composition GUID."),
        posX: z.number().optional().describe("Optional canvas X position."),
        posY: z.number().optional().describe("Optional canvas Y position."),
      },
      async ({ operator, compositionId, posX, posY }) => {
        const { res } = await resolveOperatorNameOrIdWithAutoRefresh(operator, bridge, catalog);
        if (!res.ok) {
          return isErrorResult({
            error: res.message,
            reason: res.reason,
            candidates: res.candidates.map((c) => ({ fullName: c.fullName, symbolId: c.symbolId })),
          });
        }

        const data = await bridge.withAgentBusy(
          `Adding ${res.operator.shortName}`,
          `Added ${res.operator.shortName}`,
          async () => {
            const params: Record<string, unknown> = { symbolId: res.operator.symbolId };
            if (compositionId) params.compositionId = normalizeGuid(compositionId);
            if (posX !== undefined) params.posX = posX;
            if (posY !== undefined) params.posY = posY;

            const { result } = await bridge.call<{ childId: string; symbolId: string }>(
              "addOp",
              params
            );
            const childId = normalizeGuid(result.childId);
            const feedback = await collectPostMutationFeedback(bridge, {
              compositionId,
              affectedChildIds: [childId],
            });
            return {
              childId,
              symbolId: res.operator.symbolId,
              fullName: res.operator.fullName,
              feedback,
            };
          }
        );
        return okResult(data);
      }
    );
    registered.push("tixl_add_op");
  }

  // 4. tixl_connect
  if (bridge.hasMethod("connect") && bridge.hasMethod("getGraphState")) {
    server.tool(
      "tixl_connect",
      "Connect an output of one node to an input of another (works in focused or nested compositionId). Important TiXL rules: (1) There is no single-wire disconnect command. (2) Replacing an existing wire on a single input CANNOT be undone — refused by default unless replace: true is passed (replaced source is returned & logged). (3) Multi-inputs append by default (use position: 'first' or multiInputIndex: 0 to insert at front); out-of-bounds indices are refused before calling TiXL and every connection is verified against getGraphState. (4) Connection-only inputs (Command, Texture2D, etc.) must be wired here, never via tixl_set_input.",
      {
        sourceChildId: z.string().min(1).describe("Source child node GUID."),
        sourceOutput: z
          .string()
          .optional()
          .describe("Source output name or GUID (omit for the operator's first output)."),
        targetChildId: z.string().min(1).describe("Target child node GUID."),
        targetInput: z.string().min(1).describe("Target input name or GUID."),
        compositionId: z.string().optional().describe("Optional nested composition GUID."),
        multiInputIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Explicit insert index for multi-inputs (0..currentCount). Omit to append."),
        position: z
          .enum(["append", "first"])
          .optional()
          .default("append")
          .describe("For multi-inputs when multiInputIndex is omitted: 'append' (default) or 'first' (index 0)."),
        replace: z
          .boolean()
          .optional()
          .default(false)
          .describe("Required to overwrite an existing wire on a single input (cannot be undone)."),
      },
      async (args) => {
        const res = await bridge.withAgentBusy("Connecting nodes", "Connected", async () => {
          const outcome = await performSafeConnect(args, bridge, catalog, session);
          if (!outcome.ok) return outcome;
          const feedback = await collectPostMutationFeedback(bridge, {
            compositionId: args.compositionId,
            affectedChildIds: [args.sourceChildId, args.targetChildId],
          });
          return { ...outcome, feedback };
        });

        if (!res.ok) {
          return isErrorResult({ error: res.error, ...(res.details ?? {}) });
        }
        return okResult(res as unknown as Record<string, unknown>);
      }
    );
    registered.push("tixl_connect");
  }

  // 5. tixl_set_input
  if (bridge.hasMethod("setInput") && bridge.hasMethod("getGraphState")) {
    server.tool(
      "tixl_set_input",
      SET_INPUT_WORKED_EXAMPLES,
      {
        childId: z.string().min(1).describe("Child node GUID."),
        input: z.string().min(1).describe("Input name or slot GUID."),
        value: z.unknown().describe("JSON value (validated & normalized for TiXL)."),
        compositionId: z.string().optional().describe("Optional nested composition GUID."),
      },
      async ({ childId, input, value, compositionId }) => {
        const normChildId = normalizeGuid(childId);
        const compParam = compositionId ? normalizeGuid(compositionId) : undefined;
        const gsParams: Record<string, unknown> = { includeDefaults: false };
        if (compParam) gsParams.compositionId = compParam;

        const { result: graph } = await bridge.call<BridgeGraphStateResult>("getGraphState", gsParams);
        const node = graph.children.find((c) => guidEquals(c.childId, normChildId));
        if (!node) {
          return isErrorResult({
            error: `Node "${normChildId}" not found in composition "${graph.symbolName}".`,
          });
        }

        const { operator } = await lookupOperatorWithAutoRefresh(node.symbolId, bridge, catalog);
        if (!operator) {
          return isErrorResult({
            error: `Operator "${node.symbolName}" (${node.symbolId}) is not in the catalog even after automatic refresh. Run tixl_refresh_catalog before calling tixl_set_input so value type, enum kind, and connection-only status can be verified.`,
          });
        }

        const slotRes = catalog.resolveInputSlot(operator, input);
        if (!slotRes.ok) {
          return isErrorResult({
            error: slotRes.message,
            suggestions: slotRes.suggestions,
          });
        }

        const validation = catalog.validateAndNormalizeInputValue(slotRes.slot, value);
        if (!validation.ok) {
          return isErrorResult({
            code: validation.code,
            error: validation.error,
          });
        }

        const data = await bridge.withAgentBusy(
          `Setting ${operator.shortName}.${slotRes.slot.name}`,
          `Set ${operator.shortName}.${slotRes.slot.name}`,
          async () => {
            const params: Record<string, unknown> = {
              childId: normChildId,
              inputId: slotRes.slot.id,
              value: validation.wireValue,
            };
            if (compParam) params.compositionId = compParam;
            await bridge.call("setInput", params);

            const feedback = await collectPostMutationFeedback(bridge, {
              compositionId,
              affectedChildIds: [normChildId],
            });
            return {
              childId: normChildId,
              operator: operator.fullName,
              input: slotRes.slot.name,
              inputId: slotRes.slot.id,
              sentValue: validation.wireValue,
              ...(validation.note ? { normalizationNote: validation.note } : {}),
              ...(slotRes.slot.anomaly ? { anomalyNote: slotRes.slot.anomaly } : {}),
              feedback,
            };
          }
        );

        return okResult(data);
      }
    );
    registered.push("tixl_set_input");
  }

  // 6. tixl_delete_op
  if (bridge.hasMethod("deleteOp")) {
    server.tool(
      "tixl_delete_op",
      "Delete a single operator node by childId (works in focused or nested compositionId without changing the user's view).",
      {
        childId: z.string().min(1).describe("Child node GUID to delete."),
        compositionId: z.string().optional().describe("Optional nested composition GUID."),
      },
      async ({ childId, compositionId }) => {
        const normId = normalizeGuid(childId);
        const data = await bridge.withAgentBusy("Deleting operator", "Operator deleted", async () => {
          const params: Record<string, unknown> = { childId: normId };
          if (compositionId) params.compositionId = normalizeGuid(compositionId);
          await bridge.call("deleteOp", params);
          const feedback = await collectPostMutationFeedback(bridge, { compositionId });
          return { deletedChildId: normId, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_delete_op");
  }

  // 7. tixl_delete_selection
  if (bridge.hasMethod("deleteSelection") && bridge.hasMethod("select")) {
    server.tool(
      "tixl_delete_selection",
      "Delete the currently selected nodes (or the specified childIds) in the FOCUSED composition only. Set disconnect: true to remove wires instead of re-bridging pass-through connections. For unfocused nested compositions, use tixl_delete_op instead.",
      {
        childIds: z
          .array(z.string())
          .optional()
          .describe("Optional node GUIDs to select and delete in the focused composition."),
        disconnect: z
          .boolean()
          .optional()
          .default(false)
          .describe("If true, disconnect wires cleanly instead of preserving pass-through connections."),
      },
      async ({ childIds, disconnect }) => {
        const data = await bridge.withAgentBusy("Deleting selection", "Selection deleted", async () => {
          if (childIds && childIds.length > 0) {
            await strictSelect(bridge, childIds, false);
          }
          const { result } = await bridge.call<{ deleted: number; selectedIds: string[] }>(
            "deleteSelection",
            { disconnect }
          );
          const feedback = await collectPostMutationFeedback(bridge);
          return { ...result, disconnect, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_delete_selection");
  }

  // 8. tixl_undo
  if (bridge.hasMethod("undo")) {
    server.tool(
      "tixl_undo",
      "Undo the last operation on TiXL's undo stack. Note: replacing an existing single-input wire cannot be restored via undo.",
      {
        steps: z.number().int().min(1).max(20).optional().default(1),
      },
      async ({ steps }) => {
        const data = await bridge.withAgentBusy("Undoing", "Undo complete", async () => {
          let last: Record<string, unknown> = {};
          for (let i = 0; i < steps; i++) {
            const { result } = await bridge.call<Record<string, unknown>>("undo");
            last = result;
          }
          const feedback = await collectPostMutationFeedback(bridge);
          return { undoneSteps: steps, ...last, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_undo");
  }

  // 9. tixl_redo
  if (bridge.hasMethod("redo")) {
    server.tool(
      "tixl_redo",
      "Redo the last undone operation on TiXL's redo stack.",
      {
        steps: z.number().int().min(1).max(20).optional().default(1),
      },
      async ({ steps }) => {
        const data = await bridge.withAgentBusy("Redoing", "Redo complete", async () => {
          let last: Record<string, unknown> = {};
          for (let i = 0; i < steps; i++) {
            const { result } = await bridge.call<Record<string, unknown>>("redo");
            last = result;
          }
          const feedback = await collectPostMutationFeedback(bridge);
          return { redoneSteps: steps, ...last, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_redo");
  }

  // 10. tixl_pin_output
  if (bridge.hasMethod("pin")) {
    server.tool(
      "tixl_pin_output",
      "Pin an operator in the focused composition to TiXL's primary Output Window so TiXL pulls and renders it.",
      {
        childId: z.string().min(1).describe("Child node GUID in the focused composition to pin."),
      },
      async ({ childId }) => {
        const normId = normalizeGuid(childId);
        const data = await bridge.withAgentBusy("Pinning output", "Output pinned", async () => {
          await bridge.call("pin", { childId: normId });
          const feedback = await collectPostMutationFeedback(bridge, {
            affectedChildIds: [normId],
          });
          return { pinnedChildId: normId, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_pin_output");
  }

  // 11. tixl_set_bypass
  if (bridge.hasMethod("setBypass")) {
    server.tool(
      "tixl_set_bypass",
      "Enable or disable bypass on a bypassable operator node (works in focused or nested compositionId).",
      {
        childId: z.string().min(1),
        bypassed: z.boolean().default(true),
        compositionId: z.string().optional(),
      },
      async ({ childId, bypassed, compositionId }) => {
        const normId = normalizeGuid(childId);
        const data = await bridge.withAgentBusy("Setting bypass", "Bypass updated", async () => {
          const params: Record<string, unknown> = { childId: normId, bypassed };
          if (compositionId) params.compositionId = normalizeGuid(compositionId);
          const { result } = await bridge.call<{ bypassed: boolean }>("setBypass", params);
          const feedback = await collectPostMutationFeedback(bridge, {
            compositionId,
            affectedChildIds: [normId],
          });
          return { childId: normId, bypassed: result.bypassed, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_set_bypass");
  }

  // 12. tixl_set_time
  if (bridge.hasMethod("setTime")) {
    server.tool(
      "tixl_set_time",
      "Set TiXL's playback timeline position in bars or seconds, and pump a frame.",
      {
        timeInBars: z.number().optional(),
        timeInSecs: z.number().optional(),
      },
      async ({ timeInBars, timeInSecs }) => {
        if (timeInBars === undefined && timeInSecs === undefined) {
          return isErrorResult({ error: "Provide timeInBars or timeInSecs." });
        }
        const data = await bridge.withAgentBusy("Setting time", "Time updated", async () => {
          const params: Record<string, unknown> = {};
          if (timeInBars !== undefined) params.timeInBars = timeInBars;
          else if (timeInSecs !== undefined) params.timeInSecs = timeInSecs;
          const { result } = await bridge.call<Record<string, unknown>>("setTime", params);
          if (bridge.hasMethod("pumpFrames")) await bridge.call("pumpFrames", { count: 1 });
          return result;
        });
        return okResult(data);
      }
    );
    registered.push("tixl_set_time");
  }

  // 13. tixl_set_playback
  if (bridge.hasMethod("setPlayback")) {
    server.tool(
      "tixl_set_playback",
      "Start/stop TiXL playback or set a custom playback speed.",
      {
        playing: z.boolean().optional(),
        speed: z.number().optional(),
      },
      async ({ playing, speed }) => {
        if (playing === undefined && speed === undefined) {
          return isErrorResult({ error: "Provide playing (boolean) or speed (number)." });
        }
        const data = await bridge.withAgentBusy("Updating playback", "Playback updated", async () => {
          const params: Record<string, unknown> = {};
          if (speed !== undefined) params.speed = speed;
          else if (playing !== undefined) params.playing = playing;
          const { result } = await bridge.call<Record<string, unknown>>("setPlayback", params);
          return result;
        });
        return okResult(data);
      }
    );
    registered.push("tixl_set_playback");
  }

  // 14. tixl_layout
  if (bridge.hasMethod("layoutSelection") && bridge.hasMethod("select")) {
    server.tool(
      "tixl_layout",
      "Auto-layout the specified nodes (or current selection) in the FOCUSED composition using select -> pumpFrames(1) -> layoutSelection -> pumpFrames(1). For unfocused nested compositions, place nodes via posX/posY or tixl_build_chain.",
      {
        childIds: z.array(z.string()).optional().describe("Node GUIDs in the focused composition to select and layout."),
      },
      async ({ childIds }) => {
        const data = await bridge.withAgentBusy("Laying out nodes", "Layout complete", async () => {
          if (childIds && childIds.length > 0) {
            await strictSelect(bridge, childIds, false);
          }
          if (bridge.hasMethod("pumpFrames")) await bridge.call("pumpFrames", { count: 1 });
          const { result } = await bridge.call<Record<string, unknown>>("layoutSelection");
          if (bridge.hasMethod("pumpFrames")) await bridge.call("pumpFrames", { count: 1 });
          const feedback = await collectPostMutationFeedback(bridge, { skipPump: true });
          return { ...result, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_layout");
  }

  // 15. tixl_focus_view
  if (bridge.hasMethod("focusGraphView")) {
    server.tool(
      "tixl_focus_view",
      "Frame specific childIds, the current selection, or all nodes in the focused graph canvas and pump a frame so the camera settles before screenshots.",
      {
        childIds: z.array(z.string()).optional(),
        all: z.boolean().optional().default(false),
        padding: z.number().optional().default(100),
        smooth: z.boolean().optional().default(false),
      },
      async ({ childIds, all, padding, smooth }) => {
        const data = await bridge.withAgentBusy("Focusing graph view", "View focused", async () => {
          const params: Record<string, unknown> = { all, padding, smooth };
          if (childIds && childIds.length > 0) {
            params.childIds = childIds.map(normalizeGuid);
          }
          const { result } = await bridge.call<Record<string, unknown>>("focusGraphView", params);
          if (bridge.hasMethod("pumpFrames")) await bridge.call("pumpFrames", { count: 1 });
          return result;
        });
        return okResult(data);
      }
    );
    registered.push("tixl_focus_view");
  }

  // 16. tixl_build_chain
  if (
    bridge.hasMethod("addOp") &&
    bridge.hasMethod("connect") &&
    bridge.hasMethod("setInput") &&
    bridge.hasMethod("getGraphState")
  ) {
    server.tool(
      "tixl_build_chain",
      "Add, configure, and connect a batch of operators in one call. Validates operators/inputs/enums up front, tracks multi-input wire counts automatically (n, n+1, n+2...), rolls back via undo if a step fails (unless an irreversible wire replacement already ran, in which case it returns the partial result), places nodes in left-to-right columns when targeting an unfocused compositionId (or runs layoutSelection in the focused composition), and verifies every wire and multi-input order in one getGraphState at the end.",
      {
        compositionId: z
          .string()
          .optional()
          .describe("Optional nested composition GUID (never changes user's focused view)."),
        nodes: z
          .array(
            z.object({
              ref: z.string().min(1).describe("Local reference name used inside connections (e.g. 'sphere', 'disp')."),
              operator: z
                .string()
                .min(1)
                .describe("symbolId, full namespaced name, or unambiguous short name."),
              posX: z.number().optional(),
              posY: z.number().optional(),
              inputs: z
                .record(z.unknown())
                .optional()
                .describe("Map of inputName -> value (validated & normalized just like tixl_set_input)."),
            })
          )
          .default([]),
        connections: z
          .array(
            z.object({
              from: z.string().min(1).describe("Node ref from `nodes` OR an existing childId GUID."),
              sourceOutput: z.string().optional().describe("Output name/GUID (omit for first output)."),
              to: z.string().min(1).describe("Node ref from `nodes` OR an existing childId GUID."),
              targetInput: z.string().min(1).describe("Target input name or GUID."),
              multiInputIndex: z.number().int().min(0).optional(),
              position: z.enum(["append", "first"]).optional().default("append"),
              replace: z.boolean().optional().default(false),
            })
          )
          .default([]),
        autoLayout: z
          .boolean()
          .optional()
          .default(true)
          .describe("Auto-layout created nodes at end when in the focused composition."),
        pinRef: z
          .string()
          .optional()
          .describe("Optional node ref (or childId) to pin to the output window (focused composition only)."),
      },
      async ({ compositionId, nodes, connections, autoLayout, pinRef }) => {
        const compParam = compositionId ? normalizeGuid(compositionId) : undefined;
        const gsParams: Record<string, unknown> = { includeDefaults: false };
        if (compParam) gsParams.compositionId = compParam;

        // 1. Pre-flight check: resolve every node's operator & validate every node's inputs BEFORE mutating
        const seenRefs = new Set<string>();
        const resolvedNodes: Array<{
          ref: string;
          operator: CatalogOperator;
          posX?: number;
          posY?: number;
          validatedInputs: Array<{ slot: CatalogInputSlot; wireValue: unknown; note?: string }>;
        }> = [];

        for (const n of nodes) {
          if (seenRefs.has(n.ref)) {
            return isErrorResult({ error: `Duplicate node ref "${n.ref}" in build_chain.` });
          }
          seenRefs.add(n.ref);

          const { res } = await resolveOperatorNameOrIdWithAutoRefresh(n.operator, bridge, catalog);
          if (!res.ok) {
            return isErrorResult({
              error: `Node "${n.ref}": ${res.message}`,
              candidates: res.candidates.map((c) => ({ fullName: c.fullName, symbolId: c.symbolId })),
            });
          }

          const validatedInputs: Array<{ slot: CatalogInputSlot; wireValue: unknown; note?: string }> = [];
          for (const [inpName, rawVal] of Object.entries(n.inputs ?? {})) {
            const slotRes = catalog.resolveInputSlot(res.operator, inpName);
            if (!slotRes.ok) {
              return isErrorResult({
                error: `Node "${n.ref}" (${res.operator.fullName}): ${slotRes.message}`,
                suggestions: slotRes.suggestions,
              });
            }
            const valRes = catalog.validateAndNormalizeInputValue(slotRes.slot, rawVal);
            if (!valRes.ok) {
              return isErrorResult({
                code: valRes.code,
                error: `Node "${n.ref}" (${res.operator.fullName}): ${valRes.error}`,
              });
            }
            validatedInputs.push({
              slot: slotRes.slot,
              wireValue: valRes.wireValue,
              note: valRes.note,
            });
          }

          resolvedNodes.push({
            ref: n.ref,
            operator: res.operator,
            posX: n.posX,
            posY: n.posY,
            validatedInputs,
          });
        }

        const data = await bridge.withAgentBusy(
          `Building chain (${nodes.length} ops, ${connections.length} wires)`,
          `Built chain (${nodes.length} ops, ${connections.length} wires)`,
          async () => {
            const { result: ctx } = await bridge.call<BridgeContextResult>("getContext");
            const isFocused = !compParam || guidEquals(compParam, ctx.compositionSymbolId);

            const { result: initialGraph } = await bridge.call<BridgeGraphStateResult>(
              "getGraphState",
              gsParams
            );
            const effectiveCompId = normalizeGuid(initialGraph.symbolId);

            // Compute left-to-right column positions for unfocused compositions (or when nodes lack positions)
            const computedPos = computeColumnLayout(resolvedNodes, connections, initialGraph);

            // Track multi-input wire sequences per (targetChildId, targetSlotId)
            const expectedMultiLists = new Map<
              string,
              Array<{ sourceChildId: string; sourceSlotId: string }>
            >();
            const expectedSingleWires: Array<{
              sourceChildId: string;
              sourceSlotId: string;
              targetChildId: string;
              targetSlotId: string;
            }> = [];

            const refToChildId = new Map<string, string>();
            const createdNodes: Array<{ ref: string; childId: string; fullName: string; symbolId: string }> = [];
            const replacedWires: ReplacedWireRecord[] = [];
            let undoSteps = 0;
            let hasIrreversibleReplace = false;
            const seqStart = await getLatestLogSeq(bridge);

            const rollbackOrPartial = async (errMsg: string) => {
              if (!hasIrreversibleReplace && undoSteps > 0 && bridge.hasMethod("undo")) {
                for (let i = 0; i < undoSteps; i++) {
                  await bridge.callRaw("undo");
                }
                return {
                  ok: false,
                  rolledBack: true,
                  undoneSteps: undoSteps,
                  error: errMsg,
                };
              }
              return {
                ok: false,
                rolledBack: false,
                error: `${errMsg} (Did NOT undo because an irreversible wire replacement already ran.)`,
                partialResult: {
                  createdNodes,
                  replacedWires,
                },
              };
            };

            // Step A: Add nodes and set their inputs
            for (const rn of resolvedNodes) {
              try {
                const pos = computedPos.get(rn.ref);
                const addParams: Record<string, unknown> = { symbolId: rn.operator.symbolId };
                if (compParam) addParams.compositionId = compParam;
                if (rn.posX !== undefined || rn.posY !== undefined) {
                  addParams.posX = rn.posX ?? pos?.x ?? 0;
                  addParams.posY = rn.posY ?? pos?.y ?? 0;
                } else if (!isFocused && pos) {
                  addParams.posX = pos.x;
                  addParams.posY = pos.y;
                }

                const { result: added } = await bridge.call<{ childId: string; symbolId: string }>(
                  "addOp",
                  addParams
                );
                undoSteps++;
                const cid = normalizeGuid(added.childId);
                refToChildId.set(rn.ref, cid);
                createdNodes.push({
                  ref: rn.ref,
                  childId: cid,
                  fullName: rn.operator.fullName,
                  symbolId: rn.operator.symbolId,
                });

                for (const inp of rn.validatedInputs) {
                  const setParams: Record<string, unknown> = {
                    childId: cid,
                    inputId: inp.slot.id,
                    value: inp.wireValue,
                  };
                  if (compParam) setParams.compositionId = compParam;
                  await bridge.call("setInput", setParams);
                  undoSteps++;
                }
              } catch (err) {
                return rollbackOrPartial(
                  `Failed while adding/configuring node "${rn.ref}" (${rn.operator.fullName}): ${err instanceof Error ? err.message : String(err)}`
                );
              }
            }

            // Build lookup for node symbolIds (existing + newly created)
            const childSymbolMap = new Map<string, string>();
            for (const c of initialGraph.children) {
              childSymbolMap.set(normalizeGuid(c.childId), normalizeGuid(c.symbolId));
            }
            for (const cn of createdNodes) {
              childSymbolMap.set(cn.childId, cn.symbolId);
            }

            // Step B: Wire connections while tracking exact multi-input counts & order
            const createdConnections: Array<Record<string, unknown>> = [];

            for (let idx = 0; idx < connections.length; idx++) {
              const conn = connections[idx];
              const srcChildId = refToChildId.get(conn.from) ?? (isGuid(conn.from) ? normalizeGuid(conn.from) : undefined);
              const tgtChildId = refToChildId.get(conn.to) ?? (isGuid(conn.to) ? normalizeGuid(conn.to) : undefined);

              if (!srcChildId || !childSymbolMap.has(srcChildId)) {
                return rollbackOrPartial(
                  `Connection #${idx}: unknown source "${conn.from}" (not a node ref or existing childId).`
                );
              }
              if (!tgtChildId || !childSymbolMap.has(tgtChildId)) {
                return rollbackOrPartial(
                  `Connection #${idx}: unknown target "${conn.to}" (not a node ref or existing childId).`
                );
              }

              const srcSymId = childSymbolMap.get(srcChildId)!;
              const tgtSymId = childSymbolMap.get(tgtChildId)!;
              const { operator: srcOp } = await lookupOperatorWithAutoRefresh(srcSymId, bridge, catalog);
              const { operator: tgtOp } = await lookupOperatorWithAutoRefresh(tgtSymId, bridge, catalog);

              let srcSlot: CatalogOutputSlot | undefined;
              if (srcOp) {
                const outRes = catalog.resolveOutputSlot(srcOp, conn.sourceOutput);
                if (!outRes.ok) {
                  return rollbackOrPartial(`Connection #${idx}: ${outRes.message}`);
                }
                srcSlot = outRes.slot;
              }

              let tgtSlot: CatalogInputSlot | undefined;
              if (tgtOp) {
                const inRes = catalog.resolveInputSlot(tgtOp, conn.targetInput);
                if (!inRes.ok) {
                  return rollbackOrPartial(`Connection #${idx}: ${inRes.message}`);
                }
                tgtSlot = inRes.slot;
              }

              if (tgtSlot?.isMultiInput) {
                const key = `${tgtChildId}::${tgtSlot.id}`;
                if (!expectedMultiLists.has(key)) {
                  // Seed with wires already present on this multi-input BEFORE the chain started
                  const seed = filterWiresToTargetInput(
                    initialGraph.connections,
                    tgtChildId,
                    tgtSlot.id
                  ).map((w) => ({
                    sourceChildId: normalizeGuid(w.sourceParentOrChildId),
                    sourceSlotId: normalizeGuid(w.sourceSlotId),
                  }));
                  expectedMultiLists.set(key, seed);
                }

                const list = expectedMultiLists.get(key)!;
                const currentCount = list.length;
                let desiredIndex: number;
                if (conn.multiInputIndex !== undefined) {
                  if (conn.multiInputIndex < 0 || conn.multiInputIndex > currentCount) {
                    return rollbackOrPartial(
                      `Connection #${idx}: multiInputIndex ${conn.multiInputIndex} out of range 0..${currentCount} on ${tgtOp!.shortName}.${tgtSlot.name}.`
                    );
                  }
                  desiredIndex = conn.multiInputIndex;
                } else if (conn.position === "first") {
                  desiredIndex = 0;
                } else {
                  desiredIndex = currentCount;
                }

                try {
                  const params: Record<string, unknown> = {
                    sourceChildId: srcChildId,
                    targetChildId: tgtChildId,
                    targetInput: tgtSlot.id,
                    multiInputIndex: desiredIndex,
                  };
                  if (srcSlot) params.sourceOutput = srcSlot.id;
                  else if (conn.sourceOutput) params.sourceOutput = conn.sourceOutput;
                  if (compParam) params.compositionId = compParam;

                  await bridge.call("connect", params);
                  undoSteps++;

                  list.splice(desiredIndex, 0, {
                    sourceChildId: srcChildId,
                    sourceSlotId: srcSlot?.id ?? "",
                  });

                  createdConnections.push({
                    from: conn.from,
                    sourceChildId: srcChildId,
                    sourceOutput: srcSlot?.name ?? conn.sourceOutput ?? "(first)",
                    to: conn.to,
                    targetChildId: tgtChildId,
                    targetInput: tgtSlot.name,
                    multiInputIndex: desiredIndex,
                  });
                } catch (err) {
                  return rollbackOrPartial(
                    `Connection #${idx} failed: ${err instanceof Error ? err.message : String(err)}`
                  );
                }
              } else {
                // Single input or unknown input: delegate to performSafeConnect so replace rules & post-checks apply
                try {
                  const singleRes = await performSafeConnect(
                    {
                      compositionId: compParam,
                      sourceChildId: srcChildId,
                      sourceOutput: srcSlot?.id ?? conn.sourceOutput,
                      targetChildId: tgtChildId,
                      targetInput: tgtSlot?.id ?? conn.targetInput,
                      replace: conn.replace,
                    },
                    bridge,
                    catalog,
                    session
                  );
                  if (!singleRes.ok) {
                    return rollbackOrPartial(`Connection #${idx}: ${singleRes.error}`);
                  }
                  if (singleRes.undoStepCreated) undoSteps++;
                  if (singleRes.replacedWire) {
                    hasIrreversibleReplace = true;
                    replacedWires.push(singleRes.replacedWire);
                  }
                  if (singleRes.sourceOutputId && singleRes.targetInputId && !singleRes.isMultiInput) {
                    expectedSingleWires.push({
                      sourceChildId: srcChildId,
                      sourceSlotId: singleRes.sourceOutputId,
                      targetChildId: tgtChildId,
                      targetSlotId: singleRes.targetInputId,
                    });
                  }
                  createdConnections.push({
                    from: conn.from,
                    sourceChildId: srcChildId,
                    sourceOutput: singleRes.sourceOutputName,
                    to: conn.to,
                    targetChildId: tgtChildId,
                    targetInput: singleRes.targetInputName,
                    ...(singleRes.replacedWire ? { replacedWire: singleRes.replacedWire } : {}),
                  });
                } catch (err) {
                  return rollbackOrPartial(
                    `Connection #${idx} failed: ${err instanceof Error ? err.message : String(err)}`
                  );
                }
              }
            }

            // Step C: Verify EVERY wire and EVERY multi-input's exact list-position order in ONE getGraphState
            const { result: finalGraph } = await bridge.call<BridgeGraphStateResult>(
              "getGraphState",
              gsParams
            );
            const oobCheck = await checkOutOfBoundLog(bridge, seqStart);
            if (oobCheck.found) {
              return rollbackOrPartial(
                `TiXL logged "Out of bound" during build_chain: ${oobCheck.matches.map((m) => m.message).join("; ")}`
              );
            }

            for (const [key, expectedList] of expectedMultiLists.entries()) {
              const [tChild, tSlot] = key.split("::");
              const actualWires = filterWiresToTargetInput(finalGraph.connections, tChild, tSlot);
              if (actualWires.length !== expectedList.length) {
                return rollbackOrPartial(
                  `Multi-input verification failed on ${tChild}.${tSlot}: expected ${expectedList.length} wires, found ${actualWires.length}.`
                );
              }
              for (let i = 0; i < expectedList.length; i++) {
                const exp = expectedList[i];
                const act = actualWires[i];
                const srcMatches = guidEquals(act.sourceParentOrChildId, exp.sourceChildId);
                const slotMatches = !exp.sourceSlotId || guidEquals(act.sourceSlotId, exp.sourceSlotId);
                if (!srcMatches || !slotMatches) {
                  return rollbackOrPartial(
                    `Multi-input order mismatch at position ${i} on ${tChild}.${tSlot}: expected source ${exp.sourceChildId}, found ${act.sourceParentOrChildId}.`
                  );
                }
              }
            }

            for (const exp of expectedSingleWires) {
              const found = finalGraph.connections.some(
                (c) =>
                  guidEquals(c.sourceParentOrChildId, exp.sourceChildId) &&
                  guidEquals(c.sourceSlotId, exp.sourceSlotId) &&
                  guidEquals(c.targetParentOrChildId, exp.targetChildId) &&
                  guidEquals(c.targetSlotId, exp.targetSlotId)
              );
              if (!found) {
                return rollbackOrPartial(
                  `Wire verification failed: ${exp.sourceChildId} -> ${exp.targetChildId}.${exp.targetSlotId} missing in final graph.`
                );
              }
            }

            // Step D: Optional auto-layout in focused composition
            if (
              isFocused &&
              autoLayout &&
              createdNodes.length > 0 &&
              bridge.hasMethod("select") &&
              bridge.hasMethod("layoutSelection")
            ) {
              await strictSelect(
                bridge,
                createdNodes.map((n) => n.childId),
                false
              );
              if (bridge.hasMethod("pumpFrames")) await bridge.call("pumpFrames", { count: 1 });
              await bridge.call("layoutSelection");
              if (bridge.hasMethod("pumpFrames")) await bridge.call("pumpFrames", { count: 1 });
            }

            // Step E: Optional pin in focused composition
            let pinnedChildId: string | undefined;
            if (pinRef && isFocused && bridge.hasMethod("pin")) {
              const targetPinId = refToChildId.get(pinRef) ?? (isGuid(pinRef) ? normalizeGuid(pinRef) : undefined);
              if (targetPinId) {
                await bridge.call("pin", { childId: targetPinId });
                pinnedChildId = targetPinId;
              }
            }

            const feedback = await collectPostMutationFeedback(bridge, {
              compositionId: compParam,
              affectedChildIds: createdNodes.map((n) => n.childId),
            });

            return {
              ok: true,
              compositionId: effectiveCompId,
              createdNodes,
              connections: createdConnections,
              ...(replacedWires.length > 0 ? { replacedWires } : {}),
              ...(pinnedChildId ? { pinnedChildId } : {}),
              feedback,
            };
          }
        );

        if (!data.ok) {
          return isErrorResult(data as Record<string, unknown>);
        }
        return okResult(data as Record<string, unknown>);
      }
    );
    registered.push("tixl_build_chain");
  }

  // 17. Snapshot tools (save_snapshot, apply_snapshot, list_snapshots)
  if (bridge.hasMethod("saveSnapshot")) {
    server.tool(
      "tixl_save_snapshot",
      "Save a parameter snapshot in the focused composition. Optionally pass enableChildIds to enable those operators for snapshots first (via setSnapshotEnabled).",
      {
        title: z.string().optional().describe("Optional snapshot title."),
        replaceExisting: z.boolean().optional().default(false),
        enableChildIds: z
          .array(z.string())
          .optional()
          .describe("Optional childIds to enable for snapshots before saving."),
      },
      async ({ title, replaceExisting, enableChildIds }) => {
        const data = await bridge.withAgentBusy("Saving snapshot", "Snapshot saved", async () => {
          if (enableChildIds && enableChildIds.length > 0 && bridge.hasMethod("setSnapshotEnabled")) {
            await bridge.call("setSnapshotEnabled", {
              childIds: enableChildIds.map(normalizeGuid),
              enabled: true,
            });
            if (bridge.hasMethod("pumpFrames")) await bridge.call("pumpFrames", { count: 1 });
          }
          const params: Record<string, unknown> = { replaceExisting };
          if (title) params.title = title;
          const { result } = await bridge.call<Record<string, unknown>>("saveSnapshot", params);
          const feedback = await collectPostMutationFeedback(bridge);
          return { snapshot: result, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_save_snapshot");
  }

  if (bridge.hasMethod("applySnapshot")) {
    server.tool(
      "tixl_apply_snapshot",
      "Apply a saved snapshot by ID or title in the focused composition.",
      {
        snapshot: z.string().min(1).describe("Snapshot GUID or title."),
      },
      async ({ snapshot }) => {
        const data = await bridge.withAgentBusy("Applying snapshot", "Snapshot applied", async () => {
          const { result } = await bridge.call<Record<string, unknown>>("applySnapshot", {
            snapshot,
          });
          const feedback = await collectPostMutationFeedback(bridge);
          return { applied: result, feedback };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_apply_snapshot");
  }

  if (bridge.hasMethod("getSnapshots")) {
    server.tool(
      "tixl_list_snapshots",
      "List all saved snapshots and snapshot-enabled childIds in the focused composition.",
      {},
      async () => {
        const data = await bridge.withAgentBusy("Listing snapshots", "Snapshots listed", async () => {
          const { result } = await bridge.call<Record<string, unknown>>("getSnapshots");
          return result;
        });
        return okResult(data);
      }
    );
    registered.push("tixl_list_snapshots");
  }

  // 18. Session replaced-wires log (for restoring replaced single-input wires)
  server.tool(
    "tixl_replaced_wires",
    "List all single-input wires replaced during this MCP session (since replacing a single-input wire cannot be undone in TiXL, use this log to restore a previous wire with tixl_connect).",
    {},
    async () => okResult({ count: session.replacedWires.length, replacedWires: session.replacedWires })
  );
  registered.push("tixl_replaced_wires");

  return registered;
}

// ---------------------------------------------------------------------------
// Left-to-Right Column Layout for Unfocused Nested Compositions
// ---------------------------------------------------------------------------

function computeColumnLayout(
  nodes: Array<{ ref: string }>,
  connections: Array<{ from: string; to: string }>,
  existingGraph: BridgeGraphStateResult
): Map<string, { x: number; y: number }> {
  const refSet = new Set(nodes.map((n) => n.ref));
  const depth = new Map<string, number>();
  for (const n of nodes) depth.set(n.ref, 0);

  // Relax topological column depths left-to-right (up to N passes to avoid cycle hangs)
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false;
    for (const c of connections) {
      if (refSet.has(c.from) && refSet.has(c.to) && c.from !== c.to) {
        const nextDepth = (depth.get(c.from) ?? 0) + 1;
        if (nextDepth > (depth.get(c.to) ?? 0)) {
          depth.set(c.to, nextDepth);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Find free starting Y below existing nodes
  let startX = 0;
  let startY = 0;
  if (existingGraph.children.length > 0) {
    let minX = Infinity;
    let maxY = -Infinity;
    for (const c of existingGraph.children) {
      if (typeof c.posX === "number") minX = Math.min(minX, c.posX);
      if (typeof c.posY === "number") maxY = Math.max(maxY, c.posY);
    }
    if (Number.isFinite(minX)) startX = minX;
    if (Number.isFinite(maxY)) startY = maxY + 240;
  }

  const colSpacing = 220;
  const rowSpacing = 90;
  const colRows = new Map<number, number>();
  const positions = new Map<string, { x: number; y: number }>();

  for (const n of nodes) {
    const col = depth.get(n.ref) ?? 0;
    const row = colRows.get(col) ?? 0;
    colRows.set(col, row + 1);
    positions.set(n.ref, {
      x: startX + col * colSpacing,
      y: startY + row * rowSpacing,
    });
  }

  return positions;
}
