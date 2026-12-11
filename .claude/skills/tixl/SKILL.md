---
name: tixl
description: Build, inspect, debug, and render real-time visual graphs in TiXL (Tooll 3) using the tixl MCP server. Use whenever the user asks to create scenes, shaders, SDFs, particles, audio-reactive visuals, post-FX, or inspect/edit a TiXL project.
---

# Working with TiXL via the `tixl` MCP

Follow this workflow so every graph builds cleanly on the first try:

## 1. Orient First
1. Call `tixl_status` to check the open project, focused composition, output window pin state, and timeline.
2. Call `tixl_guide` once if you need a refresher on core TiXL data types or verified starter chains.
3. Call `tixl_get_graph` (with `onlySelected: true` or `childIds` on large graphs) before modifying existing nodes.

## 2. Never Guess Operator or Slot Names
- Always look up operators with `tixl_search_operators` and inspect their exact input/output names, `isMultiInput` flags, connection-only status, and enum options with `tixl_describe_operator`.
- Pass full namespaced names (e.g. `Lib.field.adjust.NoiseDisplaceSDF`) or `symbolId`s to `tixl_add_op` / `tixl_build_chain` to avoid short-name ambiguity.

## 3. Build Graphs with `tixl_build_chain`
- Prefer `tixl_build_chain` over individual calls when creating 2+ connected nodes: it validates everything up front, tracks multi-input wire counts automatically, rolls back on mid-chain failure, lays out nodes cleanly, and verifies all wires + order in one pass.
- **Pull-based rendering**: TiXL only evaluates what the Output Window pulls. Pass `pinRef` in `tixl_build_chain` (or call `tixl_pin_output`) on your final `RenderTarget`, `OrbitCamera`, or `Texture2D` FX node, then call `tixl_screenshot` (`target: "output"` or `"ui"`) to visually inspect your work.

## 4. Key TiXL Rules (Enforced by the MCP)
- **Connection-only inputs** (`Command`, `Texture2D`, `MeshBuffers`, `BufferWithViews`, `ShaderGraphNode`, etc.): ALWAYS use `tixl_connect`, never `tixl_set_input`.
- **Single-input rewiring cannot be undone**: `tixl_connect` refuses to overwrite an existing single-input wire unless you explicitly pass `replace: true`. Use `tixl_replaced_wires` to see any replaced sources.
- **No single-wire disconnect**: To remove wiring, use `tixl_delete_op` or `tixl_delete_selection` (`disconnect: true`).
- **Multi-inputs append by default**: Pass `position: "first"` or `multiInputIndex: 0` only when you want to insert at the front.
- **Enums**: Pass option names or numbers to `tixl_set_input` — the MCP automatically sends integers for mapped-int enums and canonical names for native enums.
- **Nested compositions**: Passing `compositionId` never moves the user's view, but node-level diagnostics are unavailable unless that composition is focused in TiXL. Always check `feedback.shaderErrors`, `feedback.logWarningsAndErrors`, and `feedback.nodeDiagnostics` after edits.

## 5. Custom Shaders & Operators (Phase 2a & 2b)
- Only editable user projects (listed via `tixl_list_projects`) may be edited — built-in packages like `Lib` are read-only and refused.
- Use `tixl_read_project_file` → `tixl_edit_project_file` on existing `.hlsl`, `.slang`, or `.cs` files (automatic backups are saved before each write).
- Use `tixl_create_operator` to create a brand-new custom operator (`.cs` + `.t3` + `.t3ui` with fresh lowercase GUIDs) inside an editable user project (`kind: "value" | "composite" | "sdf"`). It checks all input/output types against TiXL's registered types BEFORE reloading (preventing the unregistered-type modal freeze), calls `reload`, verifies the new symbol loaded in TiXL, and adds it to the catalog.
- After editing `.cs` operator files, call `tixl_reload(project)` (90s timeout, returns `COMPILE_FAILED` + Slang `shaderErrors` on failure, and rescans the project into the catalog on success).
- Use `tixl_get_diagnostics` (read-only) to inspect Slang shader errors, log warnings, and focused node diagnostics without making dummy writes.
- Use `tixl_get_output` to probe live scalar/vector/texture/buffer/geometry outputs directly without needing a screenshot.
