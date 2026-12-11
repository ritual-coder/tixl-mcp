import type { TixlBridgeClient } from "./client.js";
import type {
  BridgeContextResult,
  BridgeGraphChild,
  BridgeGraphStateResult,
  BridgeLogEntry,
  BridgeLogTailResult,
  BridgeShaderErrorsResult,
  BridgeShaderFailure,
} from "./types.js";
import { guidEquals, normalizeGuid } from "../guid.js";

export interface NodeDiagnosticSummary {
  childId: string;
  symbolName: string;
  name?: string;
  status?: string;
  statusMessage?: string;
  statusInside?: string;
  codeInputStatus?: Array<{ input: string; line: number; message: string }>;
}

export interface PostMutationFeedback {
  structureVersion?: number;
  diagnosticsAvailability: "available" | "unavailable";
  diagnosticsNote?: string;
  shaderErrors: BridgeShaderFailure[];
  logWarningsAndErrors: BridgeLogEntry[];
  missedLogLinesWarning?: string;
  nodeDiagnostics?: NodeDiagnosticSummary[];
}

/**
 * Step 4 automatic post-mutation feedback:
 * 1. pumpFrames(1)
 * 2. getShaderErrors
 * 3. getLogTail(sinceSeq: lastSeenSeq, minLevel: "warning"), updating lastSeenSeq
 * 4. If target composition is focused: check node status / statusMessage / statusInside / codeInputStatus
 *    on affected (or any broken) nodes via getGraphState.
 *    If not focused: skip node-level check and explicitly report that node diagnostics were unavailable.
 */
export async function collectPostMutationFeedback(
  bridge: TixlBridgeClient,
  options: {
    compositionId?: string;
    affectedChildIds?: string[];
    skipPump?: boolean;
  } = {}
): Promise<PostMutationFeedback> {
  if (!options.skipPump && bridge.hasMethod("pumpFrames")) {
    await bridge.call("pumpFrames", { count: 1 });
  }

  // 1. Determine focus status
  let isFocused = true;
  if (options.compositionId && bridge.hasMethod("getContext")) {
    const { result: ctx } = await bridge.call<BridgeContextResult>("getContext");
    isFocused = guidEquals(options.compositionId, ctx.compositionSymbolId);
  }

  // 2. Shader errors
  let shaderErrors: BridgeShaderFailure[] = [];
  let latestStructureVersion: number | undefined;
  if (bridge.hasMethod("getShaderErrors")) {
    const { result, envelope } = await bridge.call<BridgeShaderErrorsResult>("getShaderErrors");
    shaderErrors = result?.failures ?? [];
    latestStructureVersion = envelope.structureVersion;
  }

  // 3. Log tail since lastSeenSeq (minLevel: "warning")
  let logEntries: BridgeLogEntry[] = [];
  let missedLogLinesWarning: string | undefined;
  if (bridge.hasMethod("getLogTail")) {
    const prevSeq = bridge.getLastSeenLogSeq();
    const params: Record<string, unknown> = { minLevel: "warning" };
    if (prevSeq !== null) params.sinceSeq = prevSeq;

    const { result: logRes, envelope } = await bridge.call<BridgeLogTailResult>(
      "getLogTail",
      params
    );
    if (envelope.structureVersion !== undefined) {
      latestStructureVersion = envelope.structureVersion;
    }

    if (prevSeq !== null && typeof logRes.oldestAvailableSeq === "number" && logRes.oldestAvailableSeq > prevSeq + 1) {
      missedLogLinesWarning = `Some TiXL log lines were missed (oldestAvailableSeq=${logRes.oldestAvailableSeq} > lastSeenSeq=${prevSeq}).`;
    }

    logEntries = (logRes.entries ?? []).filter((e) => prevSeq === null || e.seq > prevSeq);
    if (typeof logRes.latestSeq === "number") {
      bridge.setLastSeenLogSeq(logRes.latestSeq);
    }
  }

  // 4. Node diagnostics (ONLY available for focused composition!)
  if (!isFocused) {
    return {
      structureVersion: latestStructureVersion,
      diagnosticsAvailability: "unavailable",
      diagnosticsNote:
        "node diagnostics unavailable here; only log and shader errors were checked. Focus this composition in TiXL if problems are suspected.",
      shaderErrors,
      logWarningsAndErrors: logEntries,
      ...(missedLogLinesWarning ? { missedLogLinesWarning } : {}),
    };
  }

  let nodeDiagnostics: NodeDiagnosticSummary[] = [];
  if (bridge.hasMethod("getGraphState")) {
    const { result: graph, envelope } = await bridge.call<BridgeGraphStateResult>("getGraphState", {
      includeDefaults: false,
    });
    if (envelope.structureVersion !== undefined) {
      latestStructureVersion = envelope.structureVersion;
    }

    const affectedSet =
      options.affectedChildIds && options.affectedChildIds.length > 0
        ? new Set(options.affectedChildIds.map(normalizeGuid))
        : null;

    nodeDiagnostics = extractNodeDiagnostics(graph.children, affectedSet);
  }

  return {
    structureVersion: latestStructureVersion,
    diagnosticsAvailability: "available",
    shaderErrors,
    logWarningsAndErrors: logEntries,
    ...(missedLogLinesWarning ? { missedLogLinesWarning } : {}),
    ...(nodeDiagnostics.length > 0 ? { nodeDiagnostics } : {}),
  };
}

function extractNodeDiagnostics(
  children: BridgeGraphChild[],
  affectedSet: Set<string> | null
): NodeDiagnosticSummary[] {
  const out: NodeDiagnosticSummary[] = [];
  for (const child of children) {
    const hasDiag =
      Boolean(child.statusMessage) ||
      Boolean(child.statusInside) ||
      Boolean(child.codeInputStatus && child.codeInputStatus.length > 0);
    if (!hasDiag) continue;

    // Report all affected nodes with diagnostics, AND any node with Error/Warning status
    // so newly broken downstream/upstream nodes are never missed.
    const id = normalizeGuid(child.childId);
    if (affectedSet && !affectedSet.has(id)) {
      // Still include newly broken nodes if they have error/warning/code errors
      const isSerious =
        child.status === "Error" ||
        child.status === "Warning" ||
        Boolean(child.codeInputStatus?.length);
      if (!isSerious) continue;
    }

    out.push({
      childId: id,
      symbolName: child.symbolName,
      ...(child.name ? { name: child.name } : {}),
      ...(child.status ? { status: child.status } : {}),
      ...(child.statusMessage ? { statusMessage: child.statusMessage } : {}),
      ...(child.statusInside ? { statusInside: child.statusInside } : {}),
      ...(child.codeInputStatus?.length ? { codeInputStatus: child.codeInputStatus } : {}),
    });
  }
  return out;
}

/**
 * Check if any log line since `sinceSeq` contains "Out of bound".
 */
export async function checkOutOfBoundLog(
  bridge: TixlBridgeClient,
  sinceSeq: number | null
): Promise<{ found: boolean; matches: BridgeLogEntry[]; latestSeq: number | null }> {
  if (!bridge.hasMethod("getLogTail")) {
    return { found: false, matches: [], latestSeq: sinceSeq };
  }
  const params: Record<string, unknown> = { minLevel: "debug" };
  if (sinceSeq !== null) params.sinceSeq = sinceSeq;
  const { result } = await bridge.call<BridgeLogTailResult>("getLogTail", params);
  const matches = (result.entries ?? []).filter(
    (e) => (sinceSeq === null || e.seq > sinceSeq) && /out of bound/i.test(e.message)
  );
  return {
    found: matches.length > 0,
    matches,
    latestSeq: typeof result.latestSeq === "number" ? result.latestSeq : sinceSeq,
  };
}
