import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BridgeError, type TixlBridgeClient } from "../bridge/client.js";
import { collectPostMutationFeedback } from "../bridge/diagnostics.js";
import type { BridgeGraphStateResult, BridgeShaderErrorsResult } from "../bridge/types.js";
import { canonicalizeTypeName } from "../catalog/builder.js";
import type { OperatorCatalogStore } from "../catalog/store.js";
import type { CatalogInputSlot } from "../catalog/types.js";
import { normalizeGuid } from "../guid.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "../..");

const BUILTIN_PACKAGES = new Set([
  "lib",
  "io",
  "video",
  "typeoperators",
  "types",
  "examples",
  "skills",
  "core",
  "editor",
  "abletonlink",
  "communityexamples",
  "mediapipe",
  "ndi",
  "spout",
]);

const READABLE_EXTS = new Set([".cs", ".hlsl", ".slang", ".t3", ".t3ui", ".json", ".csproj"]);
const EDITABLE_PHASE2A_EXTS = new Set([".cs", ".hlsl", ".slang"]);
const SKIP_DIRS = new Set(["bin", "obj", ".temp", ".meta", ".git", "node_modules", "dependencies"]);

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

function isBuiltInPackageName(name: string): boolean {
  const clean = name.trim().toLowerCase().split(" ")[0];
  return BUILTIN_PACKAGES.has(clean);
}

async function getEditableProjectsRoot(bridge: TixlBridgeClient): Promise<string> {
  const paths = bridge.pathsInfo ?? (await bridge.initialize()).paths;
  if (!paths.projects) {
    throw new Error("TiXL did not report a projects directory via getPaths.");
  }
  return path.resolve(paths.projects);
}

function resolveProjectFileSafe(
  projectsRoot: string,
  project: string,
  relativePath: string,
  allowedExts: Set<string>
): { ok: true; projectDir: string; absPath: string; ext: string } | { ok: false; error: string } {
  const trimmedProject = project.trim();
  if (!trimmedProject || trimmedProject.includes("/") || trimmedProject.includes("\\") || trimmedProject.includes("..")) {
    return { ok: false, error: `Invalid project folder name "${project}".` };
  }
  if (isBuiltInPackageName(trimmedProject)) {
    return {
      ok: false,
      error: `Refused: "${project}" is a built-in TiXL package. Only editable user projects under "${projectsRoot}" may be modified.`,
    };
  }

  const projectDir = path.resolve(projectsRoot, trimmedProject);
  if (!projectDir.startsWith(projectsRoot + path.sep) || !fs.existsSync(projectDir)) {
    return {
      ok: false,
      error: `Editable project "${trimmedProject}" not found under "${projectsRoot}". Use tixl_list_projects to see available user projects.`,
    };
  }

  if (relativePath.split(/[\\/]/).includes("..")) {
    return {
      ok: false,
      error: `Path "${relativePath}" must not contain parent-directory ("..") segments.`,
    };
  }

  const absPath = path.resolve(projectDir, relativePath);
  if (!absPath.startsWith(projectDir + path.sep)) {
    return {
      ok: false,
      error: `Path "${relativePath}" escapes the project directory "${projectDir}".`,
    };
  }

  const ext = path.extname(absPath).toLowerCase();
  if (!allowedExts.has(ext)) {
    return {
      ok: false,
      error: `File extension "${ext || "(none)"}" is not allowed here. Allowed: ${[...allowedExts].join(", ")}.`,
    };
  }

  return { ok: true, projectDir, absPath, ext };
}

function listProjectFiles(projectDir: string): {
  shaders: string[];
  csharp: string[];
  symbols: string[];
} {
  const shaders: string[] = [];
  const csharp: string[] = [];
  const symbols: string[] = [];

  const stack = [projectDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) {
          stack.push(path.join(dir, e.name));
        }
      } else if (e.isFile()) {
        const full = path.join(dir, e.name);
        const rel = path.relative(projectDir, full).replace(/\\/g, "/");
        const ext = path.extname(e.name).toLowerCase();
        if (ext === ".hlsl" || ext === ".slang") shaders.push(rel);
        else if (ext === ".cs") csharp.push(rel);
        else if (ext === ".t3") symbols.push(rel);
      }
    }
  }

  shaders.sort();
  csharp.sort();
  symbols.sort();
  return { shaders, csharp, symbols };
}

export function registerPhase2Tools(
  server: McpServer,
  bridge: TixlBridgeClient,
  catalog: OperatorCatalogStore
): string[] {
  const registered: string[] = [];

  // 1. tixl_list_projects (editable user projects & their shaders / C# files)
  if (bridge.hasMethod("getPaths")) {
    server.tool(
      "tixl_list_projects",
      "List editable user projects under TiXL's projects directory along with their .hlsl/.slang shaders, .cs operator files, and .t3 symbols. Built-in packages (Lib, etc.) are excluded because they are read-only.",
      {
        project: z.string().optional().describe("Optional single user project folder name to inspect."),
      },
      async ({ project }) => {
        const projectsRoot = await getEditableProjectsRoot(bridge);
        if (!fs.existsSync(projectsRoot)) {
          return okResult({ projectsRoot, projects: [] });
        }

        const dirs = fs
          .readdirSync(projectsRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !isBuiltInPackageName(d.name))
          .filter((d) => !project || d.name.toLowerCase() === project.toLowerCase());

        const projects = dirs.map((d) => {
          const dirPath = path.join(projectsRoot, d.name);
          const files = listProjectFiles(dirPath);
          return {
            name: d.name,
            path: dirPath,
            shaderCount: files.shaders.length,
            csharpCount: files.csharp.length,
            symbolCount: files.symbols.length,
            ...files,
          };
        });

        return okResult({ projectsRoot, count: projects.length, projects });
      }
    );
    registered.push("tixl_list_projects");
  }

  // 2. tixl_read_project_file
  if (bridge.hasMethod("getPaths")) {
    server.tool(
      "tixl_read_project_file",
      "Read a .cs, .hlsl, .slang, .t3, or .t3ui file inside an editable user project (with line numbers). Refuses built-in packages and paths outside TiXL's projects directory.",
      {
        project: z.string().min(1).describe("Editable user project folder name (e.g. 'Test')."),
        relativePath: z.string().min(1).describe("Path relative to the project folder (e.g. 'Symbols/Test.cs' or 'Assets/shaders/my.hlsl')."),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
      },
      async ({ project, relativePath, startLine, endLine }) => {
        const projectsRoot = await getEditableProjectsRoot(bridge);
        const resolved = resolveProjectFileSafe(projectsRoot, project, relativePath, READABLE_EXTS);
        if (!resolved.ok) return isErrorResult({ error: resolved.error });
        if (!fs.existsSync(resolved.absPath)) {
          return isErrorResult({ error: `File does not exist: ${relativePath} in project ${project}` });
        }

        const raw = fs.readFileSync(resolved.absPath, "utf8");
        const lines = raw.split(/\r?\n/);
        const s = Math.max(1, startLine ?? 1);
        const e = Math.min(lines.length, endLine ?? Math.min(lines.length, s + 399));
        const numbered = lines
          .slice(s - 1, e)
          .map((line, idx) => `${s + idx}: ${line}`)
          .join("\n");

        return okResult({
          project,
          relativePath,
          totalLines: lines.length,
          range: `${s}-${e}`,
          content: numbered,
        });
      }
    );
    registered.push("tixl_read_project_file");
  }

  // 3. tixl_edit_project_file (Phase 2a: existing .hlsl/.slang/.cs in editable user projects ONLY)
  if (bridge.hasMethod("getPaths")) {
    server.tool(
      "tixl_edit_project_file",
      "Edit an EXISTING .hlsl, .slang, or .cs file inside an editable user project (refuses built-in packages like Lib and refuses creating brand-new files). Automatically saves a backup before writing. After editing .cs files, call tixl_reload(project) to recompile and update the catalog; after editing .hlsl/.slang files, pump/check shader errors or reload.",
      {
        project: z.string().min(1).describe("Editable user project folder name (e.g. 'Test')."),
        relativePath: z.string().min(1).describe("Path to existing .cs, .hlsl, or .slang file relative to the project folder."),
        edits: z
          .array(
            z.object({
              target: z.string().min(1).describe("Exact existing text to replace (must match uniquely)."),
              replacement: z.string().describe("Replacement text."),
            })
          )
          .optional()
          .describe("Targeted search-and-replace edits (preferred over full content overwrite)."),
        content: z
          .string()
          .optional()
          .describe("Full replacement file content (use only when replacing the entire file)."),
      },
      async ({ project, relativePath, edits, content }) => {
        if ((!edits || edits.length === 0) && content === undefined) {
          return isErrorResult({ error: "Provide either 'edits' or 'content'." });
        }

        const projectsRoot = await getEditableProjectsRoot(bridge);
        const resolved = resolveProjectFileSafe(
          projectsRoot,
          project,
          relativePath,
          EDITABLE_PHASE2A_EXTS
        );
        if (!resolved.ok) return isErrorResult({ error: resolved.error });

        if (!fs.existsSync(resolved.absPath)) {
          return isErrorResult({
            error: `File "${relativePath}" does not exist in project "${project}". Phase 2a only edits existing .hlsl/.slang/.cs files.`,
          });
        }

        const before = fs.readFileSync(resolved.absPath, "utf8");
        let after = before;

        if (edits && edits.length > 0) {
          for (let i = 0; i < edits.length; i++) {
            const { target, replacement } = edits[i];
            const firstIdx = after.indexOf(target);
            if (firstIdx === -1) {
              return isErrorResult({
                error: `Edit #${i} target text not found in "${relativePath}". Read the file first with tixl_read_project_file.`,
              });
            }
            const secondIdx = after.indexOf(target, firstIdx + target.length);
            if (secondIdx !== -1) {
              return isErrorResult({
                error: `Edit #${i} target text appears multiple times in "${relativePath}". Include more surrounding context so it matches uniquely.`,
              });
            }
            after = after.slice(0, firstIdx) + replacement + after.slice(firstIdx + target.length);
          }
        } else if (content !== undefined) {
          after = content;
        }

        // Write backup copy before mutating
        const backupDir = path.join(PROJECT_ROOT, ".tixl-cache", "backups", project);
        fs.mkdirSync(backupDir, { recursive: true });
        const safeName = relativePath.replace(/[\\/]/g, "__");
        const backupPath = path.join(backupDir, `${Date.now()}-${safeName}`);
        fs.writeFileSync(backupPath, before, "utf8");

        fs.writeFileSync(resolved.absPath, after, "utf8");

        const isShader = resolved.ext === ".hlsl" || resolved.ext === ".slang";
        let shaderFeedback: Record<string, unknown> | undefined;
        if (isShader && bridge.hasMethod("getShaderErrors")) {
          // Pump frames so TiXL's file watcher picks up shader hot-reload if active
          const fb = await collectPostMutationFeedback(bridge);
          shaderFeedback = fb as unknown as Record<string, unknown>;
        }

        return okResult({
          project,
          relativePath,
          bytesBefore: Buffer.byteLength(before, "utf8"),
          bytesAfter: Buffer.byteLength(after, "utf8"),
          backupPath,
          nextStep:
            resolved.ext === ".cs"
              ? `Call tixl_reload(project: "${project}") to recompile C# changes and rescan the catalog.`
              : `Shader saved. Check shaderErrors below (or call tixl_screenshot to force evaluation of pinned operators).`,
          ...(shaderFeedback ? { feedback: shaderFeedback } : {}),
        });
      }
    );
    registered.push("tixl_edit_project_file");
  }

  // 4. tixl_reload (Phase 2a: compile editable project with >=60s timeout + Slang shader errors + catalog rescan)
  if (bridge.hasMethod("reload")) {
    server.tool(
      "tixl_reload",
      "Recompile and reload an editable user project in TiXL (refuses built-in packages like Lib). Blocks TiXL's main thread while compiling, so uses a 90s default timeout. Returns full COMPILE_FAILED details plus getShaderErrors (for Slang shaders), and on success automatically rescans that project's .t3/.t3ui/.cs files and RegisterType calls into the catalog.",
      {
        project: z
          .string()
          .min(1)
          .describe("Editable project display name or folder name (e.g. 'Test')."),
        timeoutSeconds: z
          .number()
          .int()
          .min(60)
          .max(180)
          .optional()
          .default(90)
          .describe("Timeout in seconds (minimum 60s, default 90s)."),
      },
      async ({ project, timeoutSeconds }) => {
        if (isBuiltInPackageName(project)) {
          return isErrorResult({
            error: `Refused: "${project}" is a built-in TiXL package and cannot be hot-reloaded (only editable user projects support reload).`,
          });
        }

        try {
          const data = await bridge.withAgentBusy(
            `Reloading project ${project}`,
            `Reloaded ${project}`,
            async () => {
              const { result: reloadRes } = await bridge.call<{ durationSeconds?: number }>(
                "reload",
                { project },
                timeoutSeconds * 1_000
              );

              // Rescan project .t3/.t3ui/.cs + RegisterType calls so new/changed slots reach the catalog immediately
              const catalogRefresh = await catalog.refreshUserCatalog(bridge, {
                projectName: project,
                callExportDocs: false,
              });

              const feedback = await collectPostMutationFeedback(bridge);
              return {
                project,
                reloaded: true,
                durationSeconds: reloadRes?.durationSeconds,
                catalogRefresh: {
                  scannedProjects: catalogRefresh.scannedProjects,
                  overlayOperatorCount: catalogRefresh.overlayOperatorCount,
                  regressionWarnings: catalogRefresh.regression.warnings,
                },
                feedback,
              };
            }
          );
          return okResult(data);
        } catch (err) {
          // Capture COMPILE_FAILED details + Slang shader errors + consume current log tail so stale errors don't bleed into the next clean reload
          let shaderErrors: BridgeShaderErrorsResult | null = null;
          try {
            if (bridge.hasMethod("getShaderErrors")) {
              shaderErrors = (await bridge.call<BridgeShaderErrorsResult>("getShaderErrors")).result;
            }
          } catch {
            // Non-fatal
          }
          try {
            await collectPostMutationFeedback(bridge, { skipPump: true });
          } catch {
            // Non-fatal
          }

          const code = err instanceof BridgeError ? err.code : "RELOAD_FAILED";
          const detail = err instanceof Error ? err.message : String(err);

          return isErrorResult({
            project,
            reloaded: false,
            code: code ?? "RELOAD_FAILED",
            compileError: detail,
            shaderErrors: shaderErrors?.failures ?? [],
          });
        }
      }
    );
    registered.push("tixl_reload");
  }

  // 5. tixl_get_output (live output value / texture / buffer / geometry probe)
  if (bridge.hasMethod("getOutput")) {
    server.tool(
      "tixl_get_output",
      "Read the live evaluated output of an operator in the focused composition without taking a screenshot: returns scalar/vector/string values, Texture2D dimensions & format, BufferWithViews element counts/samples, or Geometry bounds/counts/manifold stats.",
      {
        childId: z.string().optional().describe("Child node GUID in the focused composition (omit for root composition)."),
        output: z.string().optional().describe("Output name or GUID (omit for the first output)."),
        update: z
          .boolean()
          .optional()
          .default(true)
          .describe("Force pull-evaluation of the slot if nothing else is pulling it (default true)."),
        readCount: z
          .number()
          .int()
          .min(0)
          .max(64)
          .optional()
          .describe("Optional number of elements/points to read back for BufferWithViews, StructuredList, or Geometry."),
        readOffset: z.number().int().min(0).optional(),
      },
      async ({ childId, output, update, readCount, readOffset }) => {
        const data = await bridge.withAgentBusy("Reading output value", "Output read", async () => {
          const params: Record<string, unknown> = { update };
          if (childId) params.childId = normalizeGuid(childId);
          if (output) {
            // DebugServer accepts outputId (Guid) or outputName (string)
            if (/^\{?[0-9a-fA-F-]{36}\}?$/.test(output.trim())) {
              params.outputId = normalizeGuid(output);
            } else {
              params.outputName = output;
            }
          }
          if (readCount !== undefined) params.readCount = readCount;
          if (readOffset !== undefined) params.readOffset = readOffset;

          const { result, envelope } = await bridge.call<Record<string, unknown>>("getOutput", params);
          return { ...result, frame: envelope.frame, structureVersion: envelope.structureVersion };
        });
        return okResult(data);
      }
    );
    registered.push("tixl_get_output");
  }

  // 6. tixl_create_operator (Phase 2b: create matching .cs, .t3, .t3ui in an editable user project + reload + verify)
  if (bridge.hasMethod("getPaths") && bridge.hasMethod("reload")) {
    server.tool(
      "tixl_create_operator",
      "Create a brand-new custom operator from scratch (.cs, .t3, .t3ui with fresh lowercase GUIDs) inside an editable user project, validate EVERY input/output type against TiXL's registered types BEFORE reloading (preventing the unregistered-type modal freeze), run reload, verify the operator loaded in TiXL with the expected slots, and add it to the catalog. Refuses built-in packages and existing files.",
      {
        project: z.string().min(1).describe("Editable user project folder name (e.g. 'Test')."),
        name: z
          .string()
          .min(1)
          .describe("Valid C# class name for the new operator (e.g. 'WavePulse', 'CustomWarpSDF')."),
        subNamespace: z
          .string()
          .optional()
          .describe("Optional dot-separated sub-namespace under Symbols/ (e.g. 'fx' or 'math.waves')."),
        kind: z
          .enum(["value", "composite", "sdf"])
          .optional()
          .default("value")
          .describe("'value' (standard C# Update operator), 'composite' (subgraph container), or 'sdf' (IGraphNodeOp ShaderGraphNode operator)."),
        description: z.string().optional().describe("Operator help description (written into .t3ui)."),
        inputs: z
          .array(
            z.object({
              name: z.string().min(1).describe("Valid C# field name (e.g. 'Amplitude', 'Mode')."),
              type: z
                .string()
                .min(1)
                .describe("Registered TiXL C# type (e.g. 'float', 'int', 'Vector3', 'Texture2D', 'Command', 'CullMode', 'ShaderGraphNode')."),
              isMultiInput: z.boolean().optional().default(false),
              defaultValue: z
                .unknown()
                .optional()
                .describe("Optional default value (native enums use name strings; mapped enums use option name or int; connection-only inputs are forced to null)."),
              description: z.string().optional(),
              relevancy: z.enum(["Required", "Relevant", "Optional"]).optional(),
              mappedEnum: z
                .object({
                  enumName: z.string().min(1),
                  options: z.record(z.number().int()).describe("Map of optionName -> integer value."),
                })
                .optional()
                .describe("Optional mapped integer enum (only valid on 'int' inputs)."),
            })
          )
          .default([]),
        outputs: z
          .array(
            z.object({
              name: z.string().min(1).describe("Valid C# output field name (e.g. 'Result', 'Output')."),
              type: z.string().min(1).describe("Registered TiXL C# type (e.g. 'float', 'Vector3', 'Command', 'Texture2D', 'ShaderGraphNode')."),
            })
          )
          .default([]),
        updateBody: z
          .string()
          .optional()
          .describe("For kind='value': C# statements placed inside `private void Update(EvaluationContext context) { ... }`."),
        extraMembers: z
          .string()
          .optional()
          .describe("Optional extra C# private fields/helper methods inserted inside the operator class."),
        extraUsings: z
          .array(z.string())
          .optional()
          .describe("Optional extra C# `using ...;` namespaces (without the 'using' keyword or semicolon)."),
        sdfPostShaderCode: z
          .string()
          .optional()
          .describe("For kind='sdf': HLSL/Slang body placed inside GetPostShaderCode's AppendCall."),
        sdfGlobalsCode: z
          .string()
          .optional()
          .describe("For kind='sdf': optional global HLSL/Slang helper functions for AddDefinitions."),
        rollbackOnCompileError: z
          .boolean()
          .optional()
          .default(false)
          .describe("If true, delete the newly created .cs/.t3/.t3ui files if reload returns COMPILE_FAILED."),
      },
      async (args) => {
        const projectsRoot = await getEditableProjectsRoot(bridge);
        const trimmedProject = args.project.trim();
        if (
          !trimmedProject ||
          trimmedProject.includes("/") ||
          trimmedProject.includes("\\") ||
          trimmedProject.includes("..")
        ) {
          return isErrorResult({ error: `Invalid project folder name "${args.project}".` });
        }
        if (isBuiltInPackageName(trimmedProject)) {
          return isErrorResult({
            error: `Refused: "${args.project}" is a built-in package. New operators may only be created in editable user projects.`,
          });
        }

        const projectDir = path.resolve(projectsRoot, trimmedProject);
        if (!projectDir.startsWith(projectsRoot + path.sep) || !fs.existsSync(projectDir)) {
          return isErrorResult({
            error: `Editable project "${trimmedProject}" not found under "${projectsRoot}".`,
          });
        }

        // Validate C# class identifier
        if (!isValidCSharpIdent(args.name)) {
          return isErrorResult({
            error: `Invalid operator name "${args.name}". Must be a valid non-keyword C# identifier (e.g. WavePulse).`,
          });
        }

        // Validate optional subNamespace
        const subParts = args.subNamespace
          ? args.subNamespace
              .split(".")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        for (const p of subParts) {
          if (!isValidCSharpIdent(p)) {
            return isErrorResult({
              error: `Invalid subNamespace segment "${p}". Use valid dot-separated identifiers.`,
            });
          }
        }

        // Determine target directory & C# namespace from <Project>.csproj <RootNamespace>
        const rootNamespace = readRootNamespaceFromProject(projectDir, trimmedProject);
        const fullNamespace =
          subParts.length > 0 ? `${rootNamespace}.${subParts.join(".")}` : rootNamespace;
        const symbolsDir = path.join(projectDir, "Symbols", ...subParts);
        const csPath = path.join(symbolsDir, `${args.name}.cs`);
        const t3Path = path.join(symbolsDir, `${args.name}.t3`);
        const t3uiPath = path.join(symbolsDir, `${args.name}.t3ui`);

        for (const f of [csPath, t3Path, t3uiPath]) {
          if (fs.existsSync(f)) {
            return isErrorResult({
              error: `File already exists: "${path.relative(projectDir, f)}". Choose a different name or edit the existing file with tixl_edit_project_file.`,
            });
          }
        }

        // Default outputs for kind="sdf" if user omitted outputs
        const rawOutputs =
          args.outputs.length > 0
            ? args.outputs
            : args.kind === "sdf"
              ? [{ name: "Result", type: "ShaderGraphNode" }]
              : [];

        // Validate EVERY input & output type against TiXL's registered types BEFORE touching disk!
        const typeRegistry = catalog.getTypeRegistry();
        const nativeEnums = catalog.getNativeEnums();
        const validTypeNames = Object.keys(typeRegistry).sort();

        const seenFieldNames = new Set<string>();
        const preparedInputs: Array<{
          id: string;
          name: string;
          type: string;
          isMultiInput: boolean;
          t3Default: unknown;
          description?: string;
          relevancy?: string;
          mappedEnum?: { enumName: string; options: Record<string, number> };
        }> = [];

        for (const inp of args.inputs) {
          if (!isValidCSharpIdent(inp.name)) {
            return isErrorResult({ error: `Invalid input field name "${inp.name}".` });
          }
          if (seenFieldNames.has(inp.name)) {
            return isErrorResult({ error: `Duplicate slot field name "${inp.name}".` });
          }
          seenFieldNames.add(inp.name);

          const canonType = canonicalizeTypeName(inp.type);
          const reg = typeRegistry[canonType];
          if (!reg) {
            return isErrorResult({
              code: "UNREGISTERED_TYPE",
              error: `Refused: input "${inp.name}" uses unregistered TiXL type "${inp.type}" (canonical "${canonType}"). Loading an unregistered type freezes TiXL with a modal dialog.`,
              registeredTypes: validTypeNames,
            });
          }

          if (inp.mappedEnum) {
            if (canonType !== "int") {
              return isErrorResult({
                error: `mappedEnum on input "${inp.name}" is only valid when type is "int" (got "${canonType}").`,
              });
            }
            if (!isValidCSharpIdent(inp.mappedEnum.enumName)) {
              return isErrorResult({ error: `Invalid enumName "${inp.mappedEnum.enumName}".` });
            }
            const optKeys = Object.keys(inp.mappedEnum.options);
            if (optKeys.length === 0 || !optKeys.every(isValidCSharpIdent)) {
              return isErrorResult({
                error: `mappedEnum "${inp.mappedEnum.enumName}" options must be non-empty valid C# identifiers.`,
              });
            }
          }

          // Compute validated .t3 DefaultValue (native enums -> string name; mapped enums -> int; connection-only -> null)
          let t3Default: unknown;
          if (!reg.hasJsonConverter) {
            t3Default = null;
          } else if (inp.mappedEnum) {
            const firstOptVal = Object.values(inp.mappedEnum.options)[0] ?? 0;
            const candidate = inp.defaultValue !== undefined ? inp.defaultValue : firstOptVal;
            const fakeSlot: CatalogInputSlot = {
              id: "00000000-0000-0000-0000-000000000000",
              name: inp.name,
              type: "int",
              isMultiInput: false,
              hasJsonConverter: true,
              isConnectionOnly: false,
              enumKind: "mapped-int",
              enumType: inp.mappedEnum.enumName,
              enumValues: inp.mappedEnum.options,
            };
            const valRes = catalog.validateAndNormalizeInputValue(fakeSlot, candidate);
            if (!valRes.ok) {
              return isErrorResult({ error: `Default for "${inp.name}": ${valRes.error}` });
            }
            t3Default = valRes.wireValue;
          } else if (reg.isNativeEnum) {
            const enumDef = nativeEnums[canonType];
            const firstOptName = enumDef ? Object.keys(enumDef.values)[0] : undefined;
            const candidate = inp.defaultValue !== undefined ? inp.defaultValue : firstOptName;
            const fakeSlot: CatalogInputSlot = {
              id: "00000000-0000-0000-0000-000000000000",
              name: inp.name,
              type: canonType,
              isMultiInput: false,
              hasJsonConverter: true,
              isConnectionOnly: false,
              enumKind: "native-name",
              enumType: canonType,
              enumIsFlags: enumDef?.isFlags,
              enumValues: enumDef?.values,
            };
            const valRes = catalog.validateAndNormalizeInputValue(fakeSlot, candidate);
            if (!valRes.ok) {
              return isErrorResult({ error: `Default for native enum "${inp.name}": ${valRes.error}` });
            }
            t3Default = valRes.wireValue;
          } else {
            const candidate =
              inp.defaultValue !== undefined ? inp.defaultValue : defaultJsonForValueType(canonType);
            const fakeSlot: CatalogInputSlot = {
              id: "00000000-0000-0000-0000-000000000000",
              name: inp.name,
              type: canonType,
              isMultiInput: inp.isMultiInput ?? false,
              hasJsonConverter: true,
              isConnectionOnly: false,
            };
            const valRes = catalog.validateAndNormalizeInputValue(fakeSlot, candidate);
            if (!valRes.ok) {
              return isErrorResult({ error: `Default for "${inp.name}": ${valRes.error}` });
            }
            t3Default = valRes.wireValue;
          }

          preparedInputs.push({
            id: crypto.randomUUID().toLowerCase(),
            name: inp.name,
            type: canonType,
            isMultiInput: inp.isMultiInput ?? false,
            t3Default,
            description: inp.description,
            relevancy: inp.relevancy,
            mappedEnum: inp.mappedEnum,
          });
        }

        const preparedOutputs: Array<{ id: string; name: string; type: string }> = [];
        for (const out of rawOutputs) {
          if (!isValidCSharpIdent(out.name)) {
            return isErrorResult({ error: `Invalid output field name "${out.name}".` });
          }
          if (seenFieldNames.has(out.name)) {
            return isErrorResult({ error: `Duplicate slot field name "${out.name}".` });
          }
          seenFieldNames.add(out.name);

          const canonType = canonicalizeTypeName(out.type);
          if (!typeRegistry[canonType]) {
            return isErrorResult({
              code: "UNREGISTERED_TYPE",
              error: `Refused: output "${out.name}" uses unregistered TiXL type "${out.type}" (canonical "${canonType}").`,
              registeredTypes: validTypeNames,
            });
          }

          preparedOutputs.push({
            id: crypto.randomUUID().toLowerCase(),
            name: out.name,
            type: canonType,
          });
        }

        const symbolId = crypto.randomUUID().toLowerCase();
        const csSource = renderOperatorCs({
          namespace: fullNamespace,
          name: args.name,
          symbolId,
          kind: args.kind,
          inputs: preparedInputs,
          outputs: preparedOutputs,
          updateBody: args.updateBody,
          extraMembers: args.extraMembers,
          extraUsings: args.extraUsings,
          sdfPostShaderCode: args.sdfPostShaderCode,
          sdfGlobalsCode: args.sdfGlobalsCode,
        });
        const t3Source = renderOperatorT3(symbolId, args.name, preparedInputs);
        const t3uiSource = renderOperatorT3Ui(
          symbolId,
          args.name,
          args.description,
          preparedInputs,
          preparedOutputs
        );

        // Write files cleanly
        fs.mkdirSync(symbolsDir, { recursive: true });
        fs.writeFileSync(csPath, csSource, "utf8");
        fs.writeFileSync(t3Path, t3Source, "utf8");
        fs.writeFileSync(t3uiPath, t3uiSource, "utf8");

        const relFiles = {
          cs: path.relative(projectDir, csPath).replace(/\\/g, "/"),
          t3: path.relative(projectDir, t3Path).replace(/\\/g, "/"),
          t3ui: path.relative(projectDir, t3uiPath).replace(/\\/g, "/"),
        };

        // Reload editable project and verify operator loaded with expected slots
        try {
          const data = await bridge.withAgentBusy(
            `Creating & reloading ${fullNamespace}.${args.name}`,
            `Created ${args.name}`,
            async () => {
              const { result: reloadRes } = await bridge.call<{ durationSeconds?: number }>(
                "reload",
                { project: trimmedProject },
                90_000
              );

              // Refresh catalog for this project so the new operator is immediately usable
              await catalog.refreshUserCatalog(bridge, {
                projectName: trimmedProject,
                callExportDocs: false,
              });

              // Verify TiXL's live SymbolRegistry loaded our new operator!
              const { result: loadedGraph } = await bridge.call<BridgeGraphStateResult>(
                "getGraphState",
                { compositionId: symbolId, includeDefaults: false }
              );

              const catalogOp = catalog.getBySymbolId(symbolId);
              const feedback = await collectPostMutationFeedback(bridge);

              return {
                created: true,
                project: trimmedProject,
                symbolId,
                fullName: catalogOp?.fullName ?? `${fullNamespace}.${args.name}`,
                loadedInTixlName: loadedGraph.symbolName,
                files: relFiles,
                reloadDurationSeconds: reloadRes?.durationSeconds,
                verifiedInputs: (catalogOp?.inputs ?? []).map((i) => ({
                  name: i.name,
                  id: i.id,
                  type: i.type,
                  isMultiInput: i.isMultiInput,
                  enumKind: i.enumKind,
                })),
                verifiedOutputs: (catalogOp?.outputs ?? []).map((o) => ({
                  name: o.name,
                  id: o.id,
                  type: o.type,
                })),
                feedback,
              };
            }
          );

          return okResult(data);
        } catch (err) {
          let shaderErrors: BridgeShaderErrorsResult | null = null;
          try {
            if (bridge.hasMethod("getShaderErrors")) {
              shaderErrors = (await bridge.call<BridgeShaderErrorsResult>("getShaderErrors")).result;
            }
          } catch {
            // Non-fatal
          }
          try {
            await collectPostMutationFeedback(bridge, { skipPump: true });
          } catch {
            // Non-fatal
          }

          let rolledBackFiles = false;
          if (args.rollbackOnCompileError) {
            for (const f of [csPath, t3Path, t3uiPath]) {
              try {
                if (fs.existsSync(f)) fs.unlinkSync(f);
              } catch {
                // Ignore
              }
            }
            rolledBackFiles = true;
          }

          return isErrorResult({
            created: false,
            project: trimmedProject,
            symbolId,
            files: relFiles,
            rolledBackFiles,
            code: err instanceof BridgeError ? err.code : "CREATE_RELOAD_FAILED",
            compileError: err instanceof Error ? err.message : String(err),
            shaderErrors: shaderErrors?.failures ?? [],
          });
        }
      }
    );
    registered.push("tixl_create_operator");
  }

  return registered;
}

// ---------------------------------------------------------------------------
// Phase 2b Template Renderers (.cs, .t3, .t3ui)
// ---------------------------------------------------------------------------

const CSHARP_KEYWORDS = new Set([
  "abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char", "checked",
  "class", "const", "continue", "decimal", "default", "delegate", "do", "double", "else",
  "enum", "event", "explicit", "extern", "false", "finally", "fixed", "float", "for",
  "foreach", "goto", "if", "implicit", "in", "int", "interface", "internal", "is", "lock",
  "long", "namespace", "new", "null", "object", "operator", "out", "override", "params",
  "private", "protected", "public", "readonly", "ref", "return", "sbyte", "sealed", "short",
  "sizeof", "stackalloc", "static", "string", "struct", "switch", "this", "throw", "true",
  "try", "typeof", "uint", "ulong", "unchecked", "unsafe", "ushort", "using", "virtual",
  "void", "volatile", "while",
]);

function isValidCSharpIdent(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !CSHARP_KEYWORDS.has(name);
}

function readRootNamespaceFromProject(projectDir: string, fallbackName: string): string {
  try {
    const csprojFiles = fs.readdirSync(projectDir).filter((f) => f.endsWith(".csproj"));
    for (const f of csprojFiles) {
      const xml = fs.readFileSync(path.join(projectDir, f), "utf8");
      const m = /<RootNamespace>\s*([^<\s]+)\s*<\/RootNamespace>/i.exec(xml);
      if (m) return m[1].trim();
    }
  } catch {
    // Fallback
  }
  return fallbackName;
}

function defaultJsonForValueType(typeName: string): unknown {
  switch (typeName) {
    case "float":
    case "double":
      return 0.0;
    case "int":
      return 0;
    case "bool":
      return false;
    case "string":
      return "";
    case "Guid":
      return "00000000-0000-0000-0000-000000000000";
    case "Vector2":
      return { X: 0.0, Y: 0.0 };
    case "Vector3":
      return { X: 0.0, Y: 0.0, Z: 0.0 };
    case "Vector4":
      return { X: 1.0, Y: 1.0, Z: 1.0, W: 1.0 };
    case "Quaternion":
      return { X: 0.0, Y: 0.0, Z: 0.0, W: 1.0 };
    case "Int2":
      return { X: 0, Y: 0 };
    case "Int3":
      return { X: 0, Y: 0, Z: 0 };
    case "Matrix4x4":
      return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    case "List<float>":
    case "List<int>":
    case "List<string>":
    case "List<Guid>":
    case "List<Vector4>":
      return { Values: [] };
    default:
      return null;
  }
}

function csharpSlotTypeArg(canonType: string): string {
  // Reference types under <Nullable>enable</Nullable> stay clean; value types stay non-nullable.
  return canonType;
}

function renderOperatorCs(opts: {
  namespace: string;
  name: string;
  symbolId: string;
  kind: "value" | "composite" | "sdf";
  inputs: Array<{
    id: string;
    name: string;
    type: string;
    isMultiInput: boolean;
    mappedEnum?: { enumName: string; options: Record<string, number> };
  }>;
  outputs: Array<{ id: string; name: string; type: string }>;
  updateBody?: string;
  extraMembers?: string;
  extraUsings?: string[];
  sdfPostShaderCode?: string;
  sdfGlobalsCode?: string;
}): string {
  const usings = new Set<string>([
    "System.Runtime.InteropServices",
    "T3.Core.Operator",
    "T3.Core.Operator.Attributes",
    "T3.Core.Operator.Slots",
  ]);
  if (opts.kind === "sdf") {
    usings.add("T3.Core.DataTypes.ShaderGraph");
  }
  const hasFormat = [...opts.inputs, ...opts.outputs].some((s) => s.type === "Format");
  if (hasFormat) {
    usings.add("T3.Graphics");
  }
  const hasShaderNode = [...opts.inputs, ...opts.outputs].some((s) => s.type === "ShaderGraphNode");
  if (hasShaderNode) {
    usings.add("T3.Core.DataTypes.ShaderGraph");
  }
  for (const u of opts.extraUsings ?? []) {
    const clean = u.replace(/^using\s+/i, "").replace(/;$/, "").trim();
    if (clean) usings.add(clean);
  }

  const lines: string[] = [];
  for (const u of usings) {
    lines.push(`using ${u};`);
  }
  lines.push("");
  lines.push(`namespace ${opts.namespace};`);
  lines.push("");
  lines.push(`[Guid("${opts.symbolId}")]`);

  const iface = opts.kind === "sdf" ? ", IGraphNodeOp" : "";
  lines.push(`internal sealed class ${opts.name} : Instance<${opts.name}>${iface}`);
  lines.push("{");

  // Outputs
  for (const out of opts.outputs) {
    lines.push(`    [Output(Guid = "${out.id}")]`);
    lines.push(`    public readonly Slot<${csharpSlotTypeArg(out.type)}> ${out.name} = new();`);
    lines.push("");
  }

  // Constructor & Update
  if (opts.kind === "value" && opts.outputs.length > 0) {
    lines.push(`    public ${opts.name}()`);
    lines.push("    {");
    lines.push(`        ${opts.outputs[0].name}.UpdateAction += Update;`);
    lines.push("    }");
    lines.push("");
    lines.push("    private void Update(EvaluationContext context)");
    lines.push("    {");
    if (opts.updateBody && opts.updateBody.trim()) {
      for (const bl of opts.updateBody.trim().split(/\r?\n/)) {
        lines.push(`        ${bl}`);
      }
    } else {
      lines.push("        // TODO: compute output value from inputs");
    }
    lines.push("    }");
    lines.push("");
  } else if (opts.kind === "sdf") {
    const outName = opts.outputs[0]?.name ?? "Result";
    const fieldInputs = opts.inputs.filter((i) => i.type === "ShaderGraphNode").map((i) => i.name);
    const ctorArgs = fieldInputs.length > 0 ? `, ${fieldInputs.join(", ")}` : "";
    lines.push(`    public ${opts.name}()`);
    lines.push("    {");
    lines.push(`        ShaderNode = new ShaderGraphNode(this, null${ctorArgs});`);
    lines.push(`        ${outName}.Value = ShaderNode;`);
    lines.push(`        ${outName}.UpdateAction += Update;`);
    lines.push("    }");
    lines.push("");
    lines.push("    private void Update(EvaluationContext context)");
    lines.push("    {");
    lines.push("        ShaderNode.Update(context);");
    lines.push("    }");
    lines.push("");
    lines.push("    public ShaderGraphNode ShaderNode { get; }");
    lines.push("");
    if (opts.sdfGlobalsCode && opts.sdfGlobalsCode.trim()) {
      lines.push("    void IGraphNodeOp.AddDefinitions(CodeAssembleContext c)");
      lines.push("    {");
      lines.push(`        c.Globals["${opts.name}_helpers"] = """`);
      for (const gl of opts.sdfGlobalsCode.trim().split(/\r?\n/)) {
        lines.push(`            ${gl}`);
      }
      lines.push('            """;');
      lines.push("    }");
      lines.push("");
    }
    if (opts.sdfPostShaderCode && opts.sdfPostShaderCode.trim()) {
      lines.push("    void IGraphNodeOp.GetPostShaderCode(CodeAssembleContext cac, int inputIndex)");
      lines.push("    {");
      lines.push("        var c = cac;");
      lines.push("        cac.AppendCall($\"\"\"");
      for (const sl of opts.sdfPostShaderCode.trim().split(/\r?\n/)) {
        lines.push(`            ${sl}`);
      }
      lines.push('            """);');
      lines.push("    }");
      lines.push("");
    }
  }

  if (opts.extraMembers && opts.extraMembers.trim()) {
    for (const ml of opts.extraMembers.trim().split(/\r?\n/)) {
      lines.push(`    ${ml}`);
    }
    lines.push("");
  }

  // Nested mapped enums (if any)
  for (const inp of opts.inputs) {
    if (inp.mappedEnum) {
      lines.push(`    private enum ${inp.mappedEnum.enumName}`);
      lines.push("    {");
      for (const [optName, optVal] of Object.entries(inp.mappedEnum.options)) {
        lines.push(`        ${optName} = ${optVal},`);
      }
      lines.push("    }");
      lines.push("");
    }
  }

  // Inputs
  for (const inp of opts.inputs) {
    const slotClass = inp.isMultiInput ? "MultiInputSlot" : "InputSlot";
    const mappedAttr = inp.mappedEnum ? `, MappedType = typeof(${inp.mappedEnum.enumName})` : "";
    lines.push(`    [Input(Guid = "${inp.id}"${mappedAttr})]`);
    lines.push(`    public readonly ${slotClass}<${csharpSlotTypeArg(inp.type)}> ${inp.name} = new();`);
    lines.push("");
  }

  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

function renderOperatorT3(
  symbolId: string,
  name: string,
  inputs: Array<{ id: string; name: string; t3Default: unknown }>
): string {
  const inputBlocks = inputs.map((inp) => {
    const defJson = JSON.stringify(inp.t3Default, null, 2)
      .split("\n")
      .map((l, idx) => (idx === 0 ? l : `      ${l}`))
      .join("\n");
    return `    {\n      "Id": "${inp.id}"/*${inp.name}*/,\n      "DefaultValue": ${defJson}\n    }`;
  });

  const inputsSection =
    inputBlocks.length > 0 ? `[\n${inputBlocks.join(",\n")}\n  ]` : "[]";

  return [
    "{",
    '  "FormatVersion": 3,',
    `  "Id": "${symbolId}"/*${name}*/,`,
    `  "Inputs": ${inputsSection},`,
    '  "Children": [],',
    '  "Connections": []',
    "}",
    "",
  ].join("\n");
}

function renderOperatorT3Ui(
  symbolId: string,
  name: string,
  description: string | undefined,
  inputs: Array<{ id: string; name: string; description?: string; relevancy?: string }>,
  outputs: Array<{ id: string; name: string }>
): string {
  const inputUiBlocks = inputs.map((inp, idx) => {
    const props: string[] = [`      "InputId": "${inp.id}"/*${inp.name}*/`];
    if (inp.relevancy && inp.relevancy !== "Optional") {
      props.push(`      "Relevancy": ${JSON.stringify(inp.relevancy)}`);
    }
    props.push(
      `      "Position": {\n        "X": -200.0,\n        "Y": ${(idx * 75).toFixed(1)}\n      }`
    );
    if (inp.description) {
      props.push(`      "Description": ${JSON.stringify(inp.description)}`);
    }
    return `    {\n${props.join(",\n")}\n    }`;
  });

  const outputUiBlocks = outputs.map((out, idx) => {
    return [
      "    {",
      `      "OutputId": "${out.id}"/*${out.name}*/,`,
      "      \"Position\": {",
      "        \"X\": 300.0,",
      `        "Y": ${(idx * 75).toFixed(1)}`,
      "      }",
      "    }",
    ].join("\n");
  });

  const lines: string[] = [
    "{",
    '  "FormatVersion": 3,',
    `  "Id": "${symbolId}"/*${name}*/,`,
    `  "Description": ${JSON.stringify(description ?? "")},`,
    `  "InputUis": ${inputUiBlocks.length > 0 ? `[\n${inputUiBlocks.join(",\n")}\n  ]` : "[]"},`,
    '  "SymbolChildUis": [],',
    `  "OutputUis": ${outputUiBlocks.length > 0 ? `[\n${outputUiBlocks.join(",\n")}\n  ]` : "[]"}`,
    "}",
    "",
  ];
  return lines.join("\n");
}
