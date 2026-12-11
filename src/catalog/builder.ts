import fs from "node:fs";
import path from "node:path";
import { normalizeGuid } from "../guid.js";
import {
  normalizeTypeName,
  parseCSharpEnums,
  parseOperatorCsFile,
  parseOperatorMd,
  parseT3File,
  parseT3UiFile,
  parseTypeRegistrations,
  type ParsedMdDoc,
} from "./parser.js";
import type {
  CatalogInputSlot,
  CatalogOperator,
  CatalogOutputSlot,
  CatalogSelfCheck,
  EnumDefinition,
  OperatorCatalogData,
  TypeRegistrationEntry,
} from "./types.js";

// ---------------------------------------------------------------------------
// C# Type Name Canonicalization Helpers
// ---------------------------------------------------------------------------

const TYPE_ALIAS_MAP: Record<string, string> = {
  Single: "float",
  "System.Single": "float",
  Int32: "int",
  "System.Int32": "int",
  Boolean: "bool",
  "System.Boolean": "bool",
  Double: "double",
  "System.Double": "double",
  String: "string",
  "System.String": "string",
  Object: "object",
  "System.Object": "object",
  "System.Guid": "Guid",
  "System.Numerics.Vector2": "Vector2",
  "System.Numerics.Vector3": "Vector3",
  "System.Numerics.Vector4": "Vector4",
  "System.Numerics.Quaternion": "Quaternion",
  "System.Numerics.Matrix4x4": "Matrix4x4",
  "System.Collections.Generic.List<float>": "List<float>",
  "System.Collections.Generic.List<int>": "List<int>",
  "System.Collections.Generic.List<string>": "List<string>",
  "System.Collections.Generic.List<Guid>": "List<Guid>",
  "System.Collections.Generic.List<Vector4>": "List<Vector4>",
  "System.Text.StringBuilder": "StringBuilder",
  "System.DateTime": "DateTime",
  T3CoreDataClip: "DataClip",
};

export function canonicalizeTypeName(raw: string): string {
  const norm = normalizeTypeName(raw).replace(/\?+$/, "").trim();
  if (TYPE_ALIAS_MAP[norm]) return TYPE_ALIAS_MAP[norm];

  // Strip namespace prefixes outside generics while keeping generic arguments canonicalized
  const ltIdx = norm.indexOf("<");
  if (ltIdx !== -1 && norm.endsWith(">")) {
    const outer = norm.slice(0, ltIdx);
    const inner = norm.slice(ltIdx + 1, -1);
    const shortOuter = outer.includes(".") ? outer.slice(outer.lastIndexOf(".") + 1) : outer;
    const innerParts = inner.split(",").map((p) => canonicalizeTypeName(p.trim()));
    const combined = `${shortOuter}<${innerParts.join(", ")}>`;
    return TYPE_ALIAS_MAP[combined] ?? combined;
  }

  // Handle array suffix []
  if (norm.endsWith("[]")) {
    const elem = canonicalizeTypeName(norm.slice(0, -2));
    return `${elem}[]`;
  }

  const shortName = norm.includes(".") ? norm.slice(norm.lastIndexOf(".") + 1) : norm;
  return TYPE_ALIAS_MAP[shortName] ?? shortName;
}

export function isIntType(typeName: string): boolean {
  const c = canonicalizeTypeName(typeName);
  return c === "int";
}

// ---------------------------------------------------------------------------
// File Walking Helpers
// ---------------------------------------------------------------------------

function walkFiles(
  dir: string,
  extFilter: (filePath: string) => boolean,
  skipDirNames: Set<string> = new Set(["bin", "obj", ".git", ".meta", ".temp", "node_modules"])
): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;

  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirNames.has(entry.name)) {
          stack.push(fullPath);
        }
      } else if (entry.isFile() && extFilter(fullPath)) {
        out.push(fullPath);
      }
    }
  }
  out.sort();
  return out;
}

// ---------------------------------------------------------------------------
// Type Registry & Native Enum Extraction
// ---------------------------------------------------------------------------

export function scanTypeRegistrationsFromDir(
  files: string[],
  rootDir: string
): Record<string, TypeRegistrationEntry> {
  const registry: Record<string, TypeRegistrationEntry> = {};

  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("RegisterType")) continue;

    const rel = path.relative(rootDir, file);
    const parsed = parseTypeRegistrations(text, rel);
    for (const entry of parsed) {
      const canonical = canonicalizeTypeName(entry.typeName);
      const existing = registry[canonical];
      // Prefer the 5-arg entry if a type appears twice (e.g. overload forwarding)
      if (!existing || (!existing.hasJsonConverter && entry.hasJsonConverter)) {
        registry[canonical] = {
          ...entry,
          typeName: canonical,
        };
      }
    }
  }

  return registry;
}

export function scanEnumsFromFiles(
  files: string[],
  kind: "mapped-int" | "native-name",
  rootDir: string
): Map<string, EnumDefinition[]> {
  const byName = new Map<string, EnumDefinition[]>();
  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("enum ")) continue;
    const rel = path.relative(rootDir, file);
    const enums = parseCSharpEnums(text, kind, rel);
    for (const e of enums) {
      const list = byName.get(e.name) ?? [];
      list.push(e);
      byName.set(e.name, list);
    }
  }
  return byName;
}

// ---------------------------------------------------------------------------
// Index.json & Operator .md Docs Loader (optional overlay)
// ---------------------------------------------------------------------------

interface DocsOverlay {
  index: Record<string, { url?: string; summary?: string }>;
  mdByFullName: Map<string, ParsedMdDoc>;
}

export function loadDocsOverlay(docsFolder?: string): DocsOverlay {
  const index: Record<string, { url?: string; summary?: string }> = {};
  const mdByFullName = new Map<string, ParsedMdDoc>();

  if (!docsFolder || !fs.existsSync(docsFolder)) {
    return { index, mdByFullName };
  }

  const indexPath = path.join(docsFolder, "index.json");
  if (fs.existsSync(indexPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath, "utf8")) as Record<
        string,
        { url?: string; summary?: string }
      >;
      for (const [k, v] of Object.entries(raw)) {
        index[k.toLowerCase()] = v;
      }
    } catch {
      // Ignore malformed index.json
    }
  }

  const mdFiles = walkFiles(docsFolder, (f) => f.endsWith(".md") && path.basename(f) !== "README.md");
  for (const mdFile of mdFiles) {
    try {
      const rel = path.relative(docsFolder, mdFile).replace(/\\/g, "/");
      const withoutExt = rel.slice(0, -3);
      const fullNameLower = withoutExt.split("/").join(".").toLowerCase();
      const parsed = parseOperatorMd(fs.readFileSync(mdFile, "utf8"));
      mdByFullName.set(fullNameLower, parsed);
    } catch {
      // Skip unreadable md
    }
  }

  return { index, mdByFullName };
}

// ---------------------------------------------------------------------------
// Package Scanner (works for Lib, Examples/Io/Video, and user projects)
// ---------------------------------------------------------------------------

export interface ScanPackageOptions {
  packageName: string;
  packageDir: string;
  /** Subdirectory holding symbols (e.g. "Symbols" for Lib, or "" if .t3 files sit directly under packageDir) */
  symbolsSubdir?: string;
  /** Skip internal operators starting with '_' or inside '._' namespaces */
  skipInternal?: boolean;
  typeRegistry: Record<string, TypeRegistrationEntry>;
  nativeEnums: Record<string, EnumDefinition>;
  coreEnums: Map<string, EnumDefinition[]>;
  docsOverlay?: DocsOverlay;
  rootForRelativePaths?: string;
}

export interface ScanPackageResult {
  operators: CatalogOperator[];
  localTypes: Record<string, TypeRegistrationEntry>;
  stats: {
    t3InputsMissingCs: number;
    csInputsMissingT3: number;
    t3WithoutCsSamples: string[];
    csWithoutT3Samples: string[];
  };
}

export function scanOperatorPackage(opts: ScanPackageOptions): ScanPackageResult {
  const symbolsRoot = opts.symbolsSubdir
    ? path.join(opts.packageDir, opts.symbolsSubdir)
    : opts.packageDir;
  const relRoot = opts.rootForRelativePaths ?? opts.packageDir;

  // Scan package-wide enums for scoped fallback (step 2 of scoped lookup: same file -> same package -> Core)
  const packageCsFiles = walkFiles(opts.packageDir, (f) => f.endsWith(".cs"));
  const packageEnums = scanEnumsFromFiles(packageCsFiles, "mapped-int", relRoot);

  // Also pick up any package-local RegisterType calls
  const localTypes = scanTypeRegistrationsFromDir(packageCsFiles, relRoot);
  const mergedTypeRegistry: Record<string, TypeRegistrationEntry> = {
    ...opts.typeRegistry,
    ...localTypes,
  };

  // Walk all .t3 files in symbolsRoot, skipping Utils/ and .temp/
  const t3Files = walkFiles(
    symbolsRoot,
    (f) => f.endsWith(".t3"),
    new Set(["bin", "obj", ".git", ".meta", ".temp", "node_modules", "Utils", "Assets"])
  );

  const operators: CatalogOperator[] = [];
  let t3InputsMissingCs = 0;
  let csInputsMissingT3 = 0;
  const t3WithoutCsSamples: string[] = [];
  const csWithoutT3Samples: string[] = [];

  for (const t3Path of t3Files) {
    const baseName = path.basename(t3Path, ".t3");
    const relDir = path.relative(symbolsRoot, path.dirname(t3Path)).replace(/\\/g, "/");
    const nsParts = relDir ? relDir.split("/").filter(Boolean) : [];
    const namespace =
      nsParts.length > 0 ? `${opts.packageName}.${nsParts.join(".")}` : opts.packageName;

    if (opts.skipInternal) {
      if (baseName.startsWith("_") || nsParts.some((p) => p.startsWith("_"))) {
        continue;
      }
    }

    let t3Text: string;
    try {
      t3Text = fs.readFileSync(t3Path, "utf8");
    } catch {
      continue;
    }

    const parsedT3 = parseT3File(t3Text);
    if (!parsedT3) continue;

    const shortName = baseName || parsedT3.name;
    const csPath = t3Path.slice(0, -3) + ".cs";
    const t3uiPath = t3Path.slice(0, -3) + ".t3ui";

    const parsedCs = fs.existsSync(csPath)
      ? parseOperatorCsFile(fs.readFileSync(csPath, "utf8"), shortName, path.relative(relRoot, csPath))
      : null;

    const effectiveNamespace = parsedCs?.namespace || namespace;
    const fullName = `${effectiveNamespace}.${shortName}`;

    const parsedT3Ui = fs.existsSync(t3uiPath)
      ? parseT3UiFile(fs.readFileSync(t3uiPath, "utf8"))
      : null;

    const mdDoc = opts.docsOverlay?.mdByFullName.get(fullName.toLowerCase());
    const idxEntry = opts.docsOverlay?.index[fullName.toLowerCase()];

    // Join inputs on normalized GUID
    const csInputById = new Map((parsedCs?.inputs ?? []).map((inp) => [inp.id, inp]));
    const t3InputById = new Map(parsedT3.inputs.map((inp) => [inp.id, inp]));

    // Track mismatches for self-check
    for (const t3Inp of parsedT3.inputs) {
      if (parsedCs && !csInputById.has(t3Inp.id)) {
        t3InputsMissingCs++;
        if (t3WithoutCsSamples.length < 25) {
          t3WithoutCsSamples.push(`${fullName}.${t3Inp.commentName ?? t3Inp.id}`);
        }
      }
    }
    for (const csInp of parsedCs?.inputs ?? []) {
      if (!t3InputById.has(csInp.id)) {
        csInputsMissingT3++;
        if (csWithoutT3Samples.length < 25) {
          csWithoutT3Samples.push(`${fullName}.${csInp.fieldName}`);
        }
      }
    }

    // Build ordered input list: follow .cs declaration order (which matches TiXL's UI order),
    // then append any .t3-only inputs (rare/composite cases).
    const orderedIds: string[] = [];
    const seenIds = new Set<string>();
    for (const csInp of parsedCs?.inputs ?? []) {
      orderedIds.push(csInp.id);
      seenIds.add(csInp.id);
    }
    for (const t3Inp of parsedT3.inputs) {
      if (!seenIds.has(t3Inp.id)) {
        orderedIds.push(t3Inp.id);
        seenIds.add(t3Inp.id);
      }
    }

    const mdInputByName = new Map(
      (mdDoc?.inputs ?? []).map((inp) => [inp.name.toLowerCase(), inp])
    );

    const localEnumsByName = new Map<string, EnumDefinition[]>();
    for (const e of parsedCs?.localEnums ?? []) {
      const list = localEnumsByName.get(e.name) ?? [];
      list.push(e);
      localEnumsByName.set(e.name, list);
    }

    const inputs: CatalogInputSlot[] = [];
    for (const id of orderedIds) {
      const csInp = csInputById.get(id);
      const t3Inp = t3InputById.get(id);
      const uiInp = parsedT3Ui?.inputsById[id];
      const name = csInp?.fieldName ?? t3Inp?.commentName ?? id;
      const mdInp = mdInputByName.get(name.toLowerCase());

      const rawType = csInp?.type ?? mdInp?.type ?? "unknown";
      const canonicalType = canonicalizeTypeName(rawType);
      const regEntry = mergedTypeRegistry[canonicalType];

      const hasJsonConverter = regEntry ? regEntry.hasJsonConverter : null;
      const isConnectionOnly = hasJsonConverter === false;

      const slot: CatalogInputSlot = {
        id: normalizeGuid(id),
        name,
        type: canonicalType,
        isMultiInput: csInp?.isMultiInput ?? false,
        hasJsonConverter,
        isConnectionOnly,
        defaultValue: t3Inp?.defaultValue,
        relevancy: uiInp?.relevancy ?? mdInp?.relevancy,
        description: uiInp?.description ?? mdInp?.description,
      };

      // Resolve enum metadata (two distinct systems!)
      if (csInp?.mappedType) {
        if (isIntType(canonicalType)) {
          slot.enumKind = "mapped-int";
          slot.enumType = csInp.mappedType;
          const resolved = resolveScopedMappedEnum(
            csInp.mappedType,
            localEnumsByName,
            packageEnums,
            opts.coreEnums
          );
          if (resolved) {
            slot.enumIsFlags = resolved.isFlags;
            slot.enumValues = resolved.values;
          } else {
            slot.enumUnresolved = true;
          }
        } else {
          // Anomaly (e.g. BlendGradients.MixFactor is float with MappedType = typeof(BlendModes))
          slot.anomaly = `Input has MappedType = typeof(${csInp.mappedType}) on non-int type "${canonicalType}"; treated as ${canonicalType}, not an enum.`;
        }
      } else if (regEntry?.isNativeEnum) {
        slot.enumKind = "native-name";
        slot.enumType = canonicalType;
        const nativeDef = opts.nativeEnums[canonicalType];
        if (nativeDef) {
          slot.enumIsFlags = nativeDef.isFlags;
          slot.enumValues = nativeDef.values;
        } else {
          slot.enumUnresolved = true;
        }
      }

      inputs.push(slot);
    }

    // Outputs come from .cs (the only place output GUIDs live)
    const outputs: CatalogOutputSlot[] = (parsedCs?.outputs ?? []).map((o) => ({
      id: normalizeGuid(o.id),
      name: o.fieldName,
      type: canonicalizeTypeName(o.type),
      slotKind: o.slotKind,
    }));

    // Merge aliases from .t3ui and .md (deduplicated)
    const aliasSet = new Set<string>();
    for (const a of parsedT3Ui?.aliases ?? []) aliasSet.add(a);
    for (const a of mdDoc?.aliases ?? []) aliasSet.add(a);

    const summary = idxEntry?.summary || parsedT3Ui?.summary || mdDoc?.summary;
    const helpText = parsedT3Ui?.description || mdDoc?.helpText;
    const url = idxEntry?.url;

    operators.push({
      symbolId: normalizeGuid(parsedT3.symbolId),
      fullName,
      shortName,
      namespace: effectiveNamespace,
      packageName: opts.packageName,
      summary,
      helpText,
      url,
      aliases: [...aliasSet],
      inputs,
      outputs,
      sourceT3Path: path.relative(relRoot, t3Path),
      sourceCsPath: fs.existsSync(csPath) ? path.relative(relRoot, csPath) : undefined,
    });
  }

  return {
    operators,
    localTypes,
    stats: {
      t3InputsMissingCs,
      csInputsMissingT3,
      t3WithoutCsSamples,
      csWithoutT3Samples,
    },
  };
}

function resolveScopedMappedEnum(
  rawMappedType: string,
  localEnums: Map<string, EnumDefinition[]>,
  packageEnums: Map<string, EnumDefinition[]>,
  coreEnums: Map<string, EnumDefinition[]>
): EnumDefinition | null {
  const leafName = rawMappedType.includes(".")
    ? rawMappedType.slice(rawMappedType.lastIndexOf(".") + 1)
    : rawMappedType;
  const qualifierHint = rawMappedType.includes(".")
    ? rawMappedType.slice(0, rawMappedType.lastIndexOf("."))
    : null;

  // 1. Same .cs file first (including private nested enums!)
  const local = localEnums.get(leafName);
  if (local && local.length > 0) {
    return local[0];
  }

  // 2. Same package (Lib or user project)
  const inPkg = packageEnums.get(leafName);
  if (inPkg && inPkg.length > 0) {
    if (inPkg.length === 1) return inPkg[0];
    if (qualifierHint) {
      const qualParts = qualifierHint.split(".");
      const lastQual = qualParts[qualParts.length - 1];
      const matched = inPkg.find(
        (e) =>
          e.sourceFile &&
          (e.sourceFile.includes(`/${lastQual}.cs`) ||
            e.sourceFile.includes(`\\${lastQual}.cs`) ||
            e.sourceFile.endsWith(`${lastQual}.cs`))
      );
      if (matched) return matched;
    }
    // Prefer non-Symbols (e.g. Utils/) shared definition inside the package over an unrelated operator's private enum
    const shared = inPkg.find((e) => e.sourceFile && !e.sourceFile.includes("Symbols"));
    if (shared) return shared;
    return inPkg[0];
  }

  // 3. Core / Graphics / Graphics.Compat
  const inCore = coreEnums.get(leafName);
  if (inCore && inCore.length > 0) {
    if (inCore.length === 1) return inCore[0];
    if (qualifierHint) {
      const lastQual = qualifierHint.split(".").pop()!;
      const matched = inCore.find((e) => e.sourceFile?.includes(lastQual));
      if (matched) return matched;
    }
    return inCore[0];
  }

  return null;
}

// ---------------------------------------------------------------------------
// Full Prebuilt Catalog Builder (from TiXL source checkout)
// ---------------------------------------------------------------------------

export interface BuildCatalogOptions {
  tixlSourceDir: string;
  tixlVersion: string;
  sourceTag?: string;
  docsFolder?: string;
  /** Packages under Operators/ to include (default: ["Lib"]) */
  packages?: string[];
  skipInternal?: boolean;
}

export function buildCatalogFromSource(opts: BuildCatalogOptions): OperatorCatalogData {
  const srcRoot = opts.tixlSourceDir;

  // 1. Type registration from Core/Model/SymbolPackage.TypeRegistration.cs + any package RegisterType calls
  const coreFiles = walkFiles(path.join(srcRoot, "Core"), (f) => f.endsWith(".cs"));
  const graphicsCompatFiles = walkFiles(path.join(srcRoot, "Graphics.Compat"), (f) => f.endsWith(".cs"));
  const graphicsFiles = walkFiles(path.join(srcRoot, "Graphics"), (f) => f.endsWith(".cs"));
  const typeRegPath = path.join(srcRoot, "Core/Model/SymbolPackage.TypeRegistration.cs");

  const typeRegistry = scanTypeRegistrationsFromDir(
    fs.existsSync(typeRegPath) ? [typeRegPath, ...coreFiles] : coreFiles,
    srcRoot
  );

  // 2. Native enums (Graphics.Compat/Enums.Generated.cs, Graphics/Formats.Generated.cs, Core/Operator/EvaluationContext.cs, etc.)
  const coreAndGraphicsFiles = [...graphicsCompatFiles, ...graphicsFiles, ...coreFiles];
  const coreEnumsMap = scanEnumsFromFiles(coreAndGraphicsFiles, "mapped-int", srcRoot);
  const nativeEnums: Record<string, EnumDefinition> = {};

  for (const [typeName, entry] of Object.entries(typeRegistry)) {
    if (!entry.isNativeEnum) continue;
    const candidates = coreEnumsMap.get(typeName);
    if (candidates && candidates.length > 0) {
      nativeEnums[typeName] = {
        ...candidates[0],
        kind: "native-name",
      };
    }
  }

  // 3. Optional docs overlay (index.json + .md)
  const docsOverlay = loadDocsOverlay(opts.docsFolder);

  // 4. Scan requested operator packages
  const packages = opts.packages ?? ["Lib"];
  const allOperators: CatalogOperator[] = [];
  let totalT3MissingCs = 0;
  let totalCsMissingT3 = 0;
  const t3WithoutCsSamples: string[] = [];
  const csWithoutT3Samples: string[] = [];

  for (const pkg of packages) {
    const pkgDir = path.join(srcRoot, "Operators", pkg);
    if (!fs.existsSync(pkgDir)) continue;
    const hasSymbolsDir = fs.existsSync(path.join(pkgDir, "Symbols"));
    const res = scanOperatorPackage({
      packageName: pkg,
      packageDir: pkgDir,
      symbolsSubdir: hasSymbolsDir ? "Symbols" : "",
      skipInternal: opts.skipInternal ?? true,
      typeRegistry,
      nativeEnums,
      coreEnums: coreEnumsMap,
      docsOverlay,
      rootForRelativePaths: srcRoot,
    });
    allOperators.push(...res.operators);
    totalT3MissingCs += res.stats.t3InputsMissingCs;
    totalCsMissingT3 += res.stats.csInputsMissingT3;
    t3WithoutCsSamples.push(...res.stats.t3WithoutCsSamples);
    csWithoutT3Samples.push(...res.stats.csWithoutT3Samples);
  }

  allOperators.sort((a, b) => a.fullName.localeCompare(b.fullName));

  // 5. Self-check
  const selfCheck = runCatalogSelfCheck(
    allOperators,
    typeRegistry,
    totalT3MissingCs,
    totalCsMissingT3,
    t3WithoutCsSamples,
    csWithoutT3Samples
  );

  return {
    tixlVersion: opts.tixlVersion,
    builtAt: new Date().toISOString(),
    sourceTag: opts.sourceTag,
    typeRegistry,
    nativeEnums,
    operators: allOperators,
    selfCheck,
  };
}

export function runCatalogSelfCheck(
  operators: CatalogOperator[],
  typeRegistry: Record<string, TypeRegistrationEntry>,
  t3InputsMissingCs: number,
  csInputsMissingT3: number,
  t3WithoutCsSamples: string[],
  csWithoutT3Samples: string[]
): CatalogSelfCheck {
  let totalInputs = 0;
  let totalOutputs = 0;
  let operatorsWithZeroOutputs = 0;
  let multiInputCount = 0;
  let mappedEnumInputCount = 0;
  let nativeEnumInputCount = 0;
  let unresolvedMappedEnumInputCount = 0;
  let anomalyCount = 0;

  const unknownTypeInputs: CatalogSelfCheck["unknownTypeInputs"] = [];
  const invalidNativeEnumDefaults: CatalogSelfCheck["invalidNativeEnumDefaults"] = [];
  const zeroOutputOps: string[] = [];

  for (const op of operators) {
    totalInputs += op.inputs.length;
    totalOutputs += op.outputs.length;
    if (op.outputs.length === 0) {
      operatorsWithZeroOutputs++;
      if (zeroOutputOps.length < 25) zeroOutputOps.push(op.fullName);
    }

    for (const inp of op.inputs) {
      if (inp.isMultiInput) multiInputCount++;
      if (inp.enumKind === "mapped-int") {
        mappedEnumInputCount++;
        if (inp.enumUnresolved) unresolvedMappedEnumInputCount++;
      }
      if (inp.enumKind === "native-name") {
        nativeEnumInputCount++;
        // Verify .t3 defaultValue parses against enumValues
        if (inp.defaultValue !== undefined && inp.defaultValue !== null && inp.enumValues) {
          const valid = validateNativeEnumDefault(inp.defaultValue, inp.enumValues, inp.enumIsFlags);
          if (!valid) {
            invalidNativeEnumDefaults.push({
              operator: op.fullName,
              input: inp.name,
              defaultValue: inp.defaultValue,
              enumType: inp.enumType ?? inp.type,
            });
          }
        }
      }
      if (inp.anomaly) anomalyCount++;
      if (inp.hasJsonConverter === null) {
        unknownTypeInputs.push({
          operator: op.fullName,
          input: inp.name,
          type: inp.type,
        });
      }
    }
  }

  let connectionOnlyTypeCount = 0;
  let valueTypeCount = 0;
  for (const entry of Object.values(typeRegistry)) {
    if (entry.hasJsonConverter) valueTypeCount++;
    else connectionOnlyTypeCount++;
  }

  return {
    operatorCount: operators.length,
    totalInputs,
    totalOutputs,
    t3InputsMissingCs,
    csInputsMissingT3,
    operatorsWithZeroOutputs,
    multiInputCount,
    mappedEnumInputCount,
    nativeEnumInputCount,
    unresolvedMappedEnumInputCount,
    anomalyCount,
    connectionOnlyTypeCount,
    valueTypeCount,
    unknownTypeInputs,
    invalidNativeEnumDefaults,
    mismatchSamples: {
      t3WithoutCs: t3WithoutCsSamples.slice(0, 25),
      csWithoutT3: csWithoutT3Samples.slice(0, 25),
      zeroOutputOps,
    },
  };
}

function validateNativeEnumDefault(
  defaultValue: unknown,
  enumValues: Record<string, number>,
  isFlags?: boolean
): boolean {
  if (typeof defaultValue !== "string") return false;
  const trimmed = defaultValue.trim();
  if (!trimmed) return false;
  const keysLower = new Set(Object.keys(enumValues).map((k) => k.toLowerCase()));
  if (keysLower.has(trimmed.toLowerCase())) return true;
  if (isFlags || trimmed.includes(",")) {
    const parts = trimmed.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (parts.length > 0 && parts.every((p) => keysLower.has(p))) return true;
  }
  // C# Enum.ToString() on a flags value with no named combination emits integer string (e.g. "0")
  if (/^-?\d+$/.test(trimmed)) return true;
  return false;
}
