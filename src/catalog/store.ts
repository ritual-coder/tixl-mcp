import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isGuid, normalizeGuid } from "../guid.js";
import type { BridgePathsInfo, TixlBridgeClient } from "../bridge/client.js";
import { loadDocsOverlay, scanOperatorPackage } from "./builder.js";
import type {
  CatalogInputSlot,
  CatalogOperator,
  CatalogOutputSlot,
  EnumDefinition,
  OperatorCatalogData,
  TypeRegistrationEntry,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "../..");

export interface OperatorResolutionOk {
  ok: true;
  operator: CatalogOperator;
}

export interface OperatorResolutionErr {
  ok: false;
  reason: "not_found" | "ambiguous";
  message: string;
  candidates: CatalogOperator[];
}

export type OperatorResolution = OperatorResolutionOk | OperatorResolutionErr;

export interface SlotValidationOk {
  ok: true;
  wireValue: unknown;
  note?: string;
}

export interface SlotValidationErr {
  ok: false;
  error: string;
  code:
    | "CONNECTION_ONLY"
    | "UNKNOWN_TYPE"
    | "INVALID_ENUM"
    | "INVALID_SHAPE"
    | "UNRESOLVED_ENUM";
}

export type SlotValidationResult = SlotValidationOk | SlotValidationErr;

export interface CatalogRegressionReport {
  previousCounts: CatalogSummaryCounts;
  currentCounts: CatalogSummaryCounts;
  warnings: string[];
}

export interface CatalogSummaryCounts {
  operators: number;
  inputs: number;
  outputs: number;
  multiInputs: number;
  mappedEnums: number;
  nativeEnums: number;
  connectionOnlyTypes: number;
}

interface OverlayCacheFile {
  tixlVersion: string;
  builtAt: string;
  projectsRoot: string;
  operators: CatalogOperator[];
  extraTypes: Record<string, TypeRegistrationEntry>;
}

export class OperatorCatalogStore {
  private baseCatalog: OperatorCatalogData;
  private overlayOperators: CatalogOperator[] = [];
  private typeRegistry: Record<string, TypeRegistrationEntry> = {};
  private nativeEnums: Record<string, EnumDefinition> = {};

  private byId = new Map<string, CatalogOperator>();
  private byFullNameLower = new Map<string, CatalogOperator>();
  private byShortNameLower = new Map<string, CatalogOperator[]>();
  private loadedOverlayVersion: string | null = null;
  private cacheDir: string;

  constructor(prebuiltPath?: string, cacheDir?: string) {
    const resolvedPath = prebuiltPath ?? findDefaultCatalogPath();
    this.baseCatalog = JSON.parse(fs.readFileSync(resolvedPath, "utf8")) as OperatorCatalogData;
    this.cacheDir = cacheDir ?? path.join(PROJECT_ROOT, ".tixl-cache");
    this.rebuildIndexes();
  }

  get baseVersion(): string {
    return this.baseCatalog.tixlVersion;
  }

  get operatorCount(): number {
    return this.byId.size;
  }

  get allOperators(): CatalogOperator[] {
    return [...this.byId.values()];
  }

  getTypeRegistry(): Readonly<Record<string, TypeRegistrationEntry>> {
    return this.typeRegistry;
  }

  getNativeEnums(): Readonly<Record<string, EnumDefinition>> {
    return this.nativeEnums;
  }

  getSummaryCounts(): CatalogSummaryCounts {
    let inputs = 0;
    let outputs = 0;
    let multiInputs = 0;
    let mappedEnums = 0;
    let nativeEnums = 0;
    for (const op of this.byId.values()) {
      inputs += op.inputs.length;
      outputs += op.outputs.length;
      for (const inp of op.inputs) {
        if (inp.isMultiInput) multiInputs++;
        if (inp.enumKind === "mapped-int") mappedEnums++;
        if (inp.enumKind === "native-name") nativeEnums++;
      }
    }
    const connectionOnlyTypes = Object.values(this.typeRegistry).filter(
      (t) => !t.hasJsonConverter
    ).length;
    return {
      operators: this.byId.size,
      inputs,
      outputs,
      multiInputs,
      mappedEnums,
      nativeEnums,
      connectionOnlyTypes,
    };
  }

  private rebuildIndexes(extraTypes?: Record<string, TypeRegistrationEntry>): void {
    this.typeRegistry = { ...this.baseCatalog.typeRegistry, ...(extraTypes ?? {}) };
    this.nativeEnums = { ...this.baseCatalog.nativeEnums };
    this.byId.clear();
    this.byFullNameLower.clear();
    this.byShortNameLower.clear();

    const addOp = (op: CatalogOperator) => {
      const id = normalizeGuid(op.symbolId);
      this.byId.set(id, op);
      this.byFullNameLower.set(op.fullName.toLowerCase(), op);
    };

    for (const op of this.baseCatalog.operators) addOp(op);
    for (const op of this.overlayOperators) addOp(op);

    for (const op of this.byId.values()) {
      const key = op.shortName.toLowerCase();
      const list = this.byShortNameLower.get(key) ?? [];
      list.push(op);
      this.byShortNameLower.set(key, list);
    }
  }

  /**
   * Load cached user-project / extension overlay for this TiXL version without rebuilding on every startup.
   */
  loadCachedOverlay(tixlVersion: string): boolean {
    if (this.loadedOverlayVersion === tixlVersion) return true;
    const cacheFile = this.getOverlayCachePath(tixlVersion);
    if (!fs.existsSync(cacheFile)) return false;
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as OverlayCacheFile;
      if (cached.tixlVersion !== tixlVersion) return false;
      this.overlayOperators = cached.operators ?? [];
      this.loadedOverlayVersion = tixlVersion;
      this.rebuildIndexes(cached.extraTypes);
      return true;
    } catch {
      return false;
    }
  }

  private getOverlayCachePath(tixlVersion: string): string {
    const safeVer = tixlVersion.replace(/[^0-9A-Za-z._-]/g, "_");
    return path.join(this.cacheDir, `user-overlay-${safeVer}.json`);
  }

  /**
   * Refresh user projects and extensions on demand (or automatically for one project when an op is missing).
   */
  async refreshUserCatalog(
    bridge: TixlBridgeClient,
    options: { projectName?: string; callExportDocs?: boolean } = {}
  ): Promise<{
    scannedProjects: string[];
    overlayOperatorCount: number;
    docsFolder?: string;
    docsNote?: string;
    regression: CatalogRegressionReport;
  }> {
    const previousCounts = this.getSummaryCounts();
    const version = bridge.versionInfo?.editorVersion ?? this.baseCatalog.tixlVersion;
    const paths = bridge.pathsInfo ?? (await bridge.initialize()).paths;

    // Optionally invoke exportOperatorDocs and use the folder it returns (never hard-coded)
    let docsFolder: string | undefined;
    let docsNote: string | undefined;
    if (options.callExportDocs && bridge.hasMethod("exportOperatorDocs")) {
      try {
        const { result } = await bridge.call<{
          exported?: number;
          failed?: number;
          folder?: string;
        }>("exportOperatorDocs", undefined, 30_000);
        if (result?.folder && fs.existsSync(result.folder) && (result.failed ?? 0) < (result.exported ?? 0)) {
          docsFolder = result.folder;
        } else if (result?.failed) {
          docsNote = `exportOperatorDocs returned folder "${result.folder}" with ${result.failed} write failures (common on macOS app bundles where cwd is /); using .t3/.t3ui/.cs directly.`;
        }
      } catch (err) {
        docsNote = `exportOperatorDocs skipped: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const docsOverlay = loadDocsOverlay(docsFolder);
    const scannedProjects: string[] = [];
    const newOverlayOps: CatalogOperator[] = [];
    const extraTypes: Record<string, TypeRegistrationEntry> = {};

    const rootsToScan = collectProjectAndExtensionDirs(paths, options.projectName);
    const coreEnumsEmpty = new Map<string, EnumDefinition[]>();

    for (const target of rootsToScan) {
      const hasSymbols = fs.existsSync(path.join(target.dir, "Symbols"));
      const res = scanOperatorPackage({
        packageName: target.name,
        packageDir: target.dir,
        symbolsSubdir: hasSymbols ? "Symbols" : "",
        skipInternal: false,
        typeRegistry: this.typeRegistry,
        nativeEnums: this.nativeEnums,
        coreEnums: coreEnumsEmpty,
        docsOverlay,
        rootForRelativePaths: target.dir,
      });
      scannedProjects.push(target.name);
      newOverlayOps.push(...res.operators);
      Object.assign(extraTypes, res.localTypes);
    }

    // If scanning only one project, merge with existing overlays from other projects
    if (options.projectName) {
      const lowerTarget = options.projectName.toLowerCase();
      const kept = this.overlayOperators.filter(
        (op) => op.packageName.toLowerCase() !== lowerTarget
      );
      this.overlayOperators = [...kept, ...newOverlayOps];
    } else {
      this.overlayOperators = newOverlayOps;
    }

    this.loadedOverlayVersion = version;
    this.rebuildIndexes(extraTypes);

    // Save cache
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const cachePayload: OverlayCacheFile = {
        tixlVersion: version,
        builtAt: new Date().toISOString(),
        projectsRoot: paths.projects,
        operators: this.overlayOperators,
        extraTypes,
      };
      fs.writeFileSync(this.getOverlayCachePath(version), JSON.stringify(cachePayload, null, 2));
    } catch {
      // Non-fatal cache write failure
    }

    const currentCounts = this.getSummaryCounts();
    const regression = compareCatalogCounts(previousCounts, currentCounts);

    return {
      scannedProjects,
      overlayOperatorCount: this.overlayOperators.length,
      docsFolder,
      docsNote,
      regression,
    };
  }

  getBySymbolId(symbolId: string): CatalogOperator | undefined {
    return this.byId.get(normalizeGuid(symbolId));
  }

  /**
   * Resolve a symbolId (GUID), full namespaced name, or short name.
   * Ambiguous short names are refused with the full candidate list.
   */
  resolveOperator(nameOrId: string): OperatorResolution {
    const trimmed = nameOrId.trim();
    if (!trimmed) {
      return { ok: false, reason: "not_found", message: "Empty operator name or ID.", candidates: [] };
    }

    // 1. Direct GUID lookup
    if (isGuid(trimmed)) {
      const op = this.byId.get(normalizeGuid(trimmed));
      if (op) return { ok: true, operator: op };
      return {
        ok: false,
        reason: "not_found",
        message: `No operator with symbolId "${normalizeGuid(trimmed)}" in catalog.`,
        candidates: [],
      };
    }

    const lower = trimmed.toLowerCase();

    // 2. Exact full namespaced name
    const exactFull = this.byFullNameLower.get(lower);
    if (exactFull) return { ok: true, operator: exactFull };

    // 3. Exact short name
    const shortMatches = this.byShortNameLower.get(lower);
    if (shortMatches && shortMatches.length === 1) {
      return { ok: true, operator: shortMatches[0] };
    }
    if (shortMatches && shortMatches.length > 1) {
      // If only one is in Lib (and others are Examples or internal _), still list all candidates and refuse ambiguity
      // per spec: "Refuse ambiguous short names with the candidate list."
      const listStr = shortMatches.map((c) => `${c.fullName} (${c.symbolId})`).join(", ");
      return {
        ok: false,
        reason: "ambiguous",
        message: `Ambiguous short operator name "${trimmed}". Specify fullName or symbolId. Candidates: ${listStr}`,
        candidates: shortMatches,
      };
    }

    // 4. Suffix match on namespace (e.g. "field.adjust.NoiseDisplaceSDF")
    const suffixMatches = [...this.byId.values()].filter((op) =>
      op.fullName.toLowerCase().endsWith("." + lower)
    );
    if (suffixMatches.length === 1) {
      return { ok: true, operator: suffixMatches[0] };
    }
    if (suffixMatches.length > 1) {
      const listStr = suffixMatches.map((c) => `${c.fullName} (${c.symbolId})`).join(", ");
      return {
        ok: false,
        reason: "ambiguous",
        message: `Ambiguous operator suffix "${trimmed}". Candidates: ${listStr}`,
        candidates: suffixMatches,
      };
    }

    // 5. Closest suggestions
    const suggestions = this.search(trimmed, 5);
    const sugStr =
      suggestions.length > 0
        ? ` Closest matches: ${suggestions.map((s) => `${s.fullName} (${s.symbolId})`).join(", ")}`
        : "";
    return {
      ok: false,
      reason: "not_found",
      message: `Operator "${trimmed}" not found in catalog.${sugStr}`,
      candidates: suggestions,
    };
  }

  resolveInputSlot(
    operator: CatalogOperator,
    inputNameOrId: string
  ): { ok: true; slot: CatalogInputSlot } | { ok: false; message: string; suggestions: string[] } {
    const trimmed = inputNameOrId.trim();
    if (isGuid(trimmed)) {
      const norm = normalizeGuid(trimmed);
      const found = operator.inputs.find((i) => i.id === norm);
      if (found) return { ok: true, slot: found };
    }

    const lower = trimmed.toLowerCase();
    const exact = operator.inputs.find((i) => i.name.toLowerCase() === lower);
    if (exact) return { ok: true, slot: exact };

    const suggestions = rankClosestNames(
      trimmed,
      operator.inputs.map((i) => i.name),
      5
    );
    return {
      ok: false,
      message: `Input "${trimmed}" not found on ${operator.fullName}. Available inputs: ${operator.inputs.map((i) => i.name).join(", ") || "(none)"}`,
      suggestions,
    };
  }

  resolveOutputSlot(
    operator: CatalogOperator,
    outputNameOrId?: string
  ): { ok: true; slot: CatalogOutputSlot } | { ok: false; message: string; suggestions: string[] } {
    if (!outputNameOrId || !outputNameOrId.trim()) {
      if (operator.outputs.length > 0) {
        return { ok: true, slot: operator.outputs[0] };
      }
      return {
        ok: false,
        message: `Operator ${operator.fullName} has no outputs.`,
        suggestions: [],
      };
    }

    const trimmed = outputNameOrId.trim();
    if (isGuid(trimmed)) {
      const norm = normalizeGuid(trimmed);
      const found = operator.outputs.find((o) => o.id === norm);
      if (found) return { ok: true, slot: found };
    }

    const lower = trimmed.toLowerCase();
    const exact = operator.outputs.find((o) => o.name.toLowerCase() === lower);
    if (exact) return { ok: true, slot: exact };

    const suggestions = rankClosestNames(
      trimmed,
      operator.outputs.map((o) => o.name),
      5
    );
    return {
      ok: false,
      message: `Output "${trimmed}" not found on ${operator.fullName}. Available outputs: ${operator.outputs.map((o) => o.name).join(", ") || "(none)"}`,
      suggestions,
    };
  }

  /**
   * Search operators across shortName, fullName, AKA aliases, and summaries.
   */
  search(query: string, limit = 15, includeExamples = false): CatalogOperator[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const terms = q.split(/\s+/).filter(Boolean);

    const scored: Array<{ op: CatalogOperator; score: number }> = [];
    for (const op of this.byId.values()) {
      if (!includeExamples && op.packageName === "Examples") continue;
      // Demote internal _ operators unless explicitly searched with _
      const isInternal = op.shortName.startsWith("_") || op.namespace.includes("._");
      if (isInternal && !q.includes("_")) continue;

      const shortL = op.shortName.toLowerCase();
      const fullL = op.fullName.toLowerCase();
      const summaryL = (op.summary ?? "").toLowerCase();
      const aliasesL = op.aliases.map((a) => a.toLowerCase());

      let score = 0;
      if (shortL === q) score += 100;
      else if (shortL.startsWith(q)) score += 70;
      else if (shortL.includes(q)) score += 45;

      if (fullL === q) score += 110;
      else if (fullL.includes(q)) score += 30;

      if (aliasesL.some((a) => a === q)) score += 85;
      else if (aliasesL.some((a) => a.includes(q))) score += 50;

      if (summaryL.includes(q)) score += 20;

      if (terms.length > 1) {
        const haystack = `${fullL} ${aliasesL.join(" ")} ${summaryL}`;
        const matchedTerms = terms.filter((t) => haystack.includes(t)).length;
        if (matchedTerms === terms.length) {
          score += 40 + matchedTerms * 5;
        } else if (matchedTerms > 0) {
          score += matchedTerms * 8;
        }
      }

      if (score > 0) {
        // Slight preference for Lib over other packages
        if (op.packageName === "Lib") score += 5;
        scored.push({ op, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.op.fullName.localeCompare(b.op.fullName));
    return scored.slice(0, limit).map((s) => s.op);
  }

  /**
   * Validate and normalize an input value before sending it to TiXL's setInput.
   * - Refuses connection-only inputs (no JSON converter -> silent no-op bug).
   * - Refuses unknown types (asks to refresh catalog).
   * - Translates mapped-int enums to integer, native-name enums to canonical string name.
   * - Normalizes ergonomic vector/list shapes ([x,y,z], {x,y,z}, bare arrays) into TiXL's exact JSON.
   */
  validateAndNormalizeInputValue(slot: CatalogInputSlot, rawValue: unknown): SlotValidationResult {
    // 1. Refuse connection-only inputs up front
    if (slot.isConnectionOnly || slot.hasJsonConverter === false) {
      return {
        ok: false,
        code: "CONNECTION_ONLY",
        error: `Input "${slot.name}" has type "${slot.type}", which has no JSON converter in TiXL (connection-only). Calling setInput would silently no-op. Use tixl_connect instead.`,
      };
    }

    // 2. Refuse unknown types
    if (slot.hasJsonConverter === null) {
      return {
        ok: false,
        code: "UNKNOWN_TYPE",
        error: `Input "${slot.name}" has unrecognized type "${slot.type}". Refresh the catalog (tixl_refresh_catalog) before calling set_input so its JSON converter can be verified.`,
      };
    }

    // 3. Mapped integer enum (InputSlot<int> + MappedType) -> MUST send integer
    if (slot.enumKind === "mapped-int") {
      if (slot.enumUnresolved || !slot.enumValues) {
        if (typeof rawValue === "number" && Number.isInteger(rawValue)) {
          return {
            ok: true,
            wireValue: rawValue,
            note: `Mapped enum "${slot.enumType}" is external (option names unknown); sent integer ${rawValue}.`,
          };
        }
        return {
          ok: false,
          code: "UNRESOLVED_ENUM",
          error: `Mapped enum "${slot.enumType}" on "${slot.name}" is defined in an external library (option names unknown). Pass an integer value.`,
        };
      }

      const resolved = resolveMappedIntEnumValue(rawValue, slot.enumValues, slot.enumIsFlags);
      if (!resolved.ok) {
        return {
          ok: false,
          code: "INVALID_ENUM",
          error: `Invalid value ${JSON.stringify(rawValue)} for mapped-int enum "${slot.name}" (${slot.enumType}). Valid options: ${formatEnumOptions(slot.enumValues)}`,
        };
      }
      return {
        ok: true,
        wireValue: resolved.intValue,
        note: resolved.note,
      };
    }

    // 4. Native enum (InputSlot<SomeEnum> with JsonToEnumValue<T>) -> MUST send canonical string name
    if (slot.enumKind === "native-name") {
      if (!slot.enumValues) {
        if (typeof rawValue === "string" && rawValue.trim()) {
          return { ok: true, wireValue: rawValue.trim() };
        }
        return {
          ok: false,
          code: "UNRESOLVED_ENUM",
          error: `Native enum "${slot.enumType}" options are unavailable; pass a string enum name.`,
        };
      }

      const resolved = resolveNativeNameEnumValue(rawValue, slot.enumValues, slot.enumIsFlags);
      if (!resolved.ok) {
        return {
          ok: false,
          code: "INVALID_ENUM",
          error: `Invalid value ${JSON.stringify(rawValue)} for native enum "${slot.name}" (${slot.enumType}). Valid options: ${formatEnumOptions(slot.enumValues)}`,
        };
      }
      return {
        ok: true,
        wireValue: resolved.nameString,
        note: resolved.note,
      };
    }

    // 5. Value types with shape validation + ergonomic normalization
    return normalizeTypedValue(slot.type, slot.name, rawValue);
  }
}

// ---------------------------------------------------------------------------
// Enum Resolution Helpers
// ---------------------------------------------------------------------------

function resolveMappedIntEnumValue(
  raw: unknown,
  enumValues: Record<string, number>,
  isFlags?: boolean
): { ok: true; intValue: number; note?: string } | { ok: false } {
  const byLower = new Map<string, { name: string; value: number }>();
  const byVal = new Map<number, string>();
  for (const [k, v] of Object.entries(enumValues)) {
    byLower.set(k.toLowerCase(), { name: k, value: v });
    if (!byVal.has(v)) byVal.set(v, k);
  }

  if (typeof raw === "number" && Number.isInteger(raw)) {
    if (byVal.has(raw) || isFlags) {
      return {
        ok: true,
        intValue: raw,
        note: byVal.has(raw) ? `mapped-int: ${byVal.get(raw)} (${raw})` : `mapped-int flags (${raw})`,
      };
    }
    return { ok: false };
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false };
    const direct = byLower.get(trimmed.toLowerCase());
    if (direct) {
      return { ok: true, intValue: direct.value, note: `mapped-int: "${direct.name}" -> ${direct.value}` };
    }
    if (isFlags || trimmed.includes(",") || trimmed.includes("|")) {
      const parts = trimmed.split(/[,|]/).map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) {
        let mask = 0;
        const names: string[] = [];
        for (const p of parts) {
          const hit = byLower.get(p.toLowerCase());
          if (!hit) return { ok: false };
          mask |= hit.value;
          names.push(hit.name);
        }
        return { ok: true, intValue: mask, note: `mapped-int flags: "${names.join(", ")}" -> ${mask}` };
      }
    }
    return { ok: false };
  }

  return { ok: false };
}

function resolveNativeNameEnumValue(
  raw: unknown,
  enumValues: Record<string, number>,
  isFlags?: boolean
): { ok: true; nameString: string; note?: string } | { ok: false } {
  const byLower = new Map<string, { name: string; value: number }>();
  const byVal = new Map<number, string>();
  for (const [k, v] of Object.entries(enumValues)) {
    byLower.set(k.toLowerCase(), { name: k, value: v });
    if (!byVal.has(v)) byVal.set(v, k);
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false };
    const direct = byLower.get(trimmed.toLowerCase());
    if (direct) {
      return { ok: true, nameString: direct.name, note: `native-name: "${direct.name}" (${direct.value})` };
    }
    if (isFlags || trimmed.includes(",") || trimmed.includes("|")) {
      const parts = trimmed.split(/[,|]/).map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) {
        const canonicalNames: string[] = [];
        for (const p of parts) {
          const hit = byLower.get(p.toLowerCase());
          if (!hit) return { ok: false };
          canonicalNames.push(hit.name);
        }
        const joined = canonicalNames.join(", ");
        return { ok: true, nameString: joined, note: `native-name flags: "${joined}"` };
      }
    }
    return { ok: false };
  }

  if (typeof raw === "number" && Number.isInteger(raw)) {
    const exactName = byVal.get(raw);
    if (exactName) {
      return { ok: true, nameString: exactName, note: `native-name: ${raw} -> "${exactName}"` };
    }
    if (isFlags && raw > 0) {
      // Decompose bitmask into named flags (prefer single-bit flags)
      const matched: string[] = [];
      let remaining = raw;
      const entries = Object.entries(enumValues).filter(([, v]) => v > 0);
      // Sort descending by bit count / value
      entries.sort((a, b) => b[1] - a[1]);
      for (const [name, bit] of entries) {
        if ((remaining & bit) === bit) {
          matched.push(name);
          remaining &= ~bit;
        }
      }
      if (remaining === 0 && matched.length > 0) {
        const joined = matched.join(", ");
        return { ok: true, nameString: joined, note: `native-name flags: ${raw} -> "${joined}"` };
      }
    }
    return { ok: false };
  }

  return { ok: false };
}

function formatEnumOptions(enumValues: Record<string, number>): string {
  const entries = Object.entries(enumValues);
  const shown = entries.slice(0, 25).map(([k, v]) => `${k}=${v}`).join(", ");
  return entries.length > 25 ? `${shown}, ... (${entries.length} total)` : shown;
}

// ---------------------------------------------------------------------------
// Value Type Shape Validation + Auto-Normalization
// ---------------------------------------------------------------------------

function normalizeTypedValue(
  typeName: string,
  inputName: string,
  raw: unknown
): SlotValidationResult {
  switch (typeName) {
    case "float":
    case "double": {
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" expects a finite number (${typeName}), got ${typeof raw}. (TiXL's float/double converter silently writes 0 on wrong JSON shapes.)`,
        };
      }
      return { ok: true, wireValue: raw };
    }

    case "int": {
      if (typeof raw !== "number" || !Number.isInteger(raw)) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" expects an integer (int), got ${JSON.stringify(raw)}.`,
        };
      }
      return { ok: true, wireValue: raw };
    }

    case "bool": {
      if (typeof raw !== "boolean") {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" expects a boolean (true/false), got ${JSON.stringify(raw)}.`,
        };
      }
      return { ok: true, wireValue: raw };
    }

    case "string": {
      if (typeof raw !== "string") {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" expects a string, got ${typeof raw}.`,
        };
      }
      return { ok: true, wireValue: raw };
    }

    case "Guid": {
      if (typeof raw !== "string" || !isGuid(raw)) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" expects a GUID string, got ${JSON.stringify(raw)}.`,
        };
      }
      return { ok: true, wireValue: normalizeGuid(raw) };
    }

    case "Vector2":
      return normalizeVector(raw, ["X", "Y"], false, inputName, "Vector2");
    case "Vector3":
      return normalizeVector(raw, ["X", "Y", "Z"], false, inputName, "Vector3");
    case "Vector4":
      return normalizeVector(raw, ["X", "Y", "Z", "W"], false, inputName, "Vector4", true);
    case "Quaternion":
      return normalizeVector(raw, ["X", "Y", "Z", "W"], false, inputName, "Quaternion");
    case "Int2":
      return normalizeVector(raw, ["X", "Y"], true, inputName, "Int2", false, true);
    case "Int3":
      return normalizeVector(raw, ["X", "Y", "Z"], true, inputName, "Int3");

    case "Matrix4x4": {
      if (!Array.isArray(raw) || raw.length !== 16 || !raw.every((n) => typeof n === "number" && Number.isFinite(n))) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" (Matrix4x4) expects an array of 16 finite numbers.`,
        };
      }
      return { ok: true, wireValue: raw };
    }

    case "List<float>":
    case "List<int>":
    case "List<string>":
    case "List<Guid>":
    case "List<Vector4>":
      return normalizeList(typeName, inputName, raw);

    case "Gradient":
    case "Curve":
    case "SceneSetup":
    case "StructuredList": {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" (${typeName}) expects a JSON object matching its .t3 DefaultValue shape.`,
        };
      }
      return { ok: true, wireValue: raw };
    }

    default:
      return { ok: true, wireValue: raw };
  }
}

function normalizeVector(
  raw: unknown,
  axes: string[],
  requireInt: boolean,
  inputName: string,
  typeName: string,
  allowRgba = false,
  allowWidthHeight = false
): SlotValidationResult {
  const isValidNum = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && (!requireInt || Number.isInteger(v));

  if (Array.isArray(raw)) {
    if (raw.length !== axes.length || !raw.every(isValidNum)) {
      return {
        ok: false,
        code: "INVALID_SHAPE",
        error: `Input "${inputName}" (${typeName}) expects ${axes.length} ${requireInt ? "integers" : "numbers"} (e.g. {${axes.map((a) => `"${a}":0`).join(",")}} or [${axes.map(() => "0").join(",")}]).`,
      };
    }
    const out: Record<string, number> = {};
    axes.forEach((a, i) => {
      out[a] = raw[i];
    });
    return { ok: true, wireValue: out, note: `normalized array -> ${typeName} object` };
  }

  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const out: Record<string, number> = {};
    const rgbaMap: Record<string, string[]> = {
      X: ["X", "x", "R", "r"],
      Y: ["Y", "y", "G", "g"],
      Z: ["Z", "z", "B", "b"],
      W: ["W", "w", "A", "a"],
    };
    const whMap: Record<string, string[]> = {
      X: ["X", "x", "Width", "width"],
      Y: ["Y", "y", "Height", "height"],
    };

    for (const axis of axes) {
      const keys = allowRgba
        ? rgbaMap[axis]
        : allowWidthHeight
          ? whMap[axis]
          : [axis, axis.toLowerCase()];
      let found: unknown = undefined;
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) {
          found = obj[k];
          break;
        }
      }
      if (!isValidNum(found)) {
        return {
          ok: false,
          code: "INVALID_SHAPE",
          error: `Input "${inputName}" (${typeName}) is missing valid ${requireInt ? "integer" : "numeric"} field "${axis}". Expected {${axes.map((a) => `"${a}":0`).join(",")}} or [${axes.map(() => "0").join(",")}].`,
        };
      }
      out[axis] = found;
    }
    return { ok: true, wireValue: out };
  }

  return {
    ok: false,
    code: "INVALID_SHAPE",
    error: `Input "${inputName}" (${typeName}) expects an object {${axes.map((a) => `"${a}":0`).join(",")}} or array [${axes.map(() => "0").join(",")}].`,
  };
}

function normalizeList(typeName: string, inputName: string, raw: unknown): SlotValidationResult {
  let items: unknown;
  let normalizedFromBare = false;

  if (Array.isArray(raw)) {
    items = raw;
    normalizedFromBare = true;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    items = obj.Values ?? obj.values;
  }

  if (!Array.isArray(items)) {
    return {
      ok: false,
      code: "INVALID_SHAPE",
      error: `Input "${inputName}" (${typeName}) expects {"Values": [...]} or a bare JSON array [...].`,
    };
  }

  const out: unknown[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeName === "List<float>") {
      if (typeof item !== "number" || !Number.isFinite(item)) {
        return { ok: false, code: "INVALID_SHAPE", error: `${inputName}[${i}] must be a finite number.` };
      }
      out.push(item);
    } else if (typeName === "List<int>") {
      if (typeof item !== "number" || !Number.isInteger(item)) {
        return { ok: false, code: "INVALID_SHAPE", error: `${inputName}[${i}] must be an integer.` };
      }
      out.push(item);
    } else if (typeName === "List<string>") {
      if (typeof item !== "string") {
        return { ok: false, code: "INVALID_SHAPE", error: `${inputName}[${i}] must be a string.` };
      }
      out.push(item);
    } else if (typeName === "List<Guid>") {
      if (typeof item !== "string" || !isGuid(item)) {
        return { ok: false, code: "INVALID_SHAPE", error: `${inputName}[${i}] must be a GUID string.` };
      }
      out.push(normalizeGuid(item));
    } else if (typeName === "List<Vector4>") {
      const vec = normalizeVector(item, ["X", "Y", "Z", "W"], false, `${inputName}[${i}]`, "Vector4", true);
      if (!vec.ok) return vec;
      out.push(vec.wireValue);
    }
  }

  return {
    ok: true,
    wireValue: { Values: out },
    note: normalizedFromBare ? `wrapped bare array into {"Values": [...]}` : undefined,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findDefaultCatalogPath(): string {
  const dataDir = path.join(PROJECT_ROOT, "data");
  const preferred = path.join(dataDir, "catalog-v4.4.0.19.json");
  if (fs.existsSync(preferred)) return preferred;
  if (fs.existsSync(dataDir)) {
    const files = fs.readdirSync(dataDir).filter((f) => f.startsWith("catalog-") && f.endsWith(".json"));
    if (files.length > 0) {
      files.sort().reverse();
      return path.join(dataDir, files[0]);
    }
  }
  throw new Error(`Prebuilt operator catalog not found in ${dataDir}. Run "npm run build:catalog" first.`);
}

function collectProjectAndExtensionDirs(
  paths: BridgePathsInfo,
  onlyProjectName?: string
): Array<{ name: string; dir: string }> {
  const results: Array<{ name: string; dir: string }> = [];
  const filterLower = onlyProjectName?.toLowerCase();

  const scanRoot = (rootDir: string | undefined) => {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      if (filterLower && e.name.toLowerCase() !== filterLower) continue;
      results.push({ name: e.name, dir: path.join(rootDir, e.name) });
    }
  };

  scanRoot(paths.projects);
  if (paths.settings) {
    scanRoot(path.join(paths.settings, "Extensions"));
  }
  return results;
}

export function compareCatalogCounts(
  prev: CatalogSummaryCounts,
  curr: CatalogSummaryCounts
): CatalogRegressionReport {
  const warnings: string[] = [];
  const checkSwing = (label: string, a: number, b: number) => {
    if (a === 0) return;
    const diff = b - a;
    const pct = Math.abs(diff) / a;
    if (pct > 0.15 && Math.abs(diff) >= 10) {
      warnings.push(`${label} swung by ${diff > 0 ? "+" : ""}${diff} (${a} -> ${b}, ${(pct * 100).toFixed(1)}%)`);
    }
  };

  checkSwing("operators", prev.operators, curr.operators);
  checkSwing("inputs", prev.inputs, curr.inputs);
  checkSwing("outputs", prev.outputs, curr.outputs);
  checkSwing("multiInputs", prev.multiInputs, curr.multiInputs);
  checkSwing("mappedEnums", prev.mappedEnums, curr.mappedEnums);
  checkSwing("nativeEnums", prev.nativeEnums, curr.nativeEnums);
  checkSwing("connectionOnlyTypes", prev.connectionOnlyTypes, curr.connectionOnlyTypes);

  return { previousCounts: prev, currentCounts: curr, warnings };
}

function rankClosestNames(target: string, candidates: string[], limit: number): string[] {
  const t = target.toLowerCase();
  return [...candidates]
    .map((c) => {
      const cl = c.toLowerCase();
      let score = levenshtein(t, cl);
      if (cl.includes(t) || t.includes(cl)) score -= 3;
      return { c, score };
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((x) => x.c);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}
