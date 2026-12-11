# TiXL MCP Server

A **Model Context Protocol (MCP)** server for **[TiXL (Tooll 3)](https://github.com/tixl3d/tixl)** — built primarily for **Claude Code** (and compatible with Claude Desktop, Cursor, and any stdio MCP client).

It connects to TiXL's localhost TCP JSON-lines Debug Bridge (`127.0.0.1:9042`), ships a prebuilt operator catalog verified against **TiXL v4.4.0.19**, works around known upstream bridge quirks, and lets AI agents build 3D/SDF/particle/shader graphs, inspect live renders, edit custom shaders/C# operators, hot-reload projects, and create brand-new operators from scratch.

---

## Features

- **Prebuilt v4.4.0.19 Operator Catalog** (`data/catalog-v4.4.0.19.json`):
  - **1,280 operators** across `Lib`, `TypeOperators`, `Io`, `Video`, and `Examples` (**6,778 inputs**, **1,687 outputs**, **161 multi-inputs**, **518 mapped-int enums**, **133 native-name enums**).
  - Editable vs. connection-only types derived directly from `SymbolPackage.TypeRegistration.cs` (38 value types vs. 41 connection-only types).
  - Automatic on-demand scanning and version-keyed caching for user projects and extensions.
- **Built-In Safety & TiXL v4.4.0.19 Bug Workarounds**:
  - **Capability-gated**: inspects `getVersion().methods` and never exposes dangerous/test-only bridge commands (`shutdown`, `stallMainThread`, `runBenchmark`, `syncSkillQuest`, `releaseGpuResources`, `setFrameLatency`, `setVSync`).
  - **Lazy-connect startup**: boots in <1.5 s even when TiXL is closed, so Claude Code never hangs or marks the server failed on startup.
  - **Single-input replace guard**: refuses overwriting an existing single-input wire unless `replace: true` is passed (since TiXL's `AddConnectionCommand.Undo` cannot restore the replaced wire) and logs replaced sources in `tixl_replaced_wires`.
  - **Multi-input order & bounds verification**: appends by default, rejects out-of-bounds indices up front, verifies every wire by list position in `getGraphState`, checks logs for `"Out of bound"`, and drops empty undo steps on failure.
  - **Connection-only input refusal**: refuses `tixl_set_input` on types without a JSON converter (`Command`, `Texture2D`, `MeshBuffers`, `BufferWithViews`, `ShaderGraphNode`, etc.) to prevent silent no-ops.
  - **Dual enum translation**: accepts option names or integers and automatically sends operator-scoped integers for mapped-int enums (`InputSlot<int>` + `MappedType`) and canonical string names (or `"A, B"` for `[Flags]`) for native enums (`JsonToEnumValue<T>`). Handles anomalies like `BlendGradients.MixFactor`.
  - **Ergonomic JSON normalization**: accepts `[x, y, z]`, `{x, y, z}`, `{r, g, b, a}`, or bare arrays for `List<T>` and normalizes them into TiXL's exact `{"X": ...}` / `{"Values": [...]}` shapes.
  - **Nested composition support**: inspect and edit nested compositions via `compositionId` without moving the user's view, with explicit `diagnostics: unavailable` reporting when unfocused.
  - **Automatic post-mutation feedback**: after every edit, runs `pumpFrames(1)` + `getShaderErrors` + `getLogTail` + focused node diagnostics (`status`, `statusMessage`, `statusInside`, `codeInputStatus`).
- **Custom Shaders & Operators (Phase 2a & 2b)**:
  - Safely read and edit `.hlsl`, `.slang`, and `.cs` files in editable user projects only (built-in packages like `Lib` are refused; timestamped backups are saved before every write).
  - `tixl_reload` with a 90 s default timeout, full C# `COMPILE_FAILED` + Slang shader error reporting, and automatic catalog rescan.
  - `tixl_create_operator` creates matching `.cs`, `.t3`, and `.t3ui` files with fresh lowercase GUIDs, **pre-validates every input/output type against TiXL's registered types** before reloading (preventing the unregistered-type modal freeze), reloads, and verifies live registration.

---

## Requirements

- **TiXL v4.4.0.19+** (macOS, Windows, or Linux) with Debug Bridge enabled:
  - In TiXL: **Settings → Diagnostics → Debug Bridge** (port `9042`), or
  - Launch via CLI:
    ```bash
    # macOS
    /Applications/TiXL.app/Contents/MacOS/TiXL --debug-server 9042 --window 1600x900 --no-splash --no-reopen

    # Windows
    TiXL.exe --debug-server 9042 --window 1600x900 --no-splash --no-reopen
    ```
- **Node.js >= 20**

---

## Installation

```bash
git clone https://github.com/ritual-coder/tixl-mcp.git
cd tixl-mcp
npm install
npm run build
```

### Setup for Claude Code (Recommended)

Register `tixl` globally so it is available in any directory:

```bash
claude mcp add --scope user tixl -e TIXL_BRIDGE_PORT=9042 -- node "/absolute/path/to/tixl-mcp/dist/index.js"
```

Install the bundled Claude Code skill so Claude always follows the catalog-first TiXL workflow:

```bash
mkdir -p ~/.claude/skills && cp -R "/absolute/path/to/tixl-mcp/.claude/skills/tixl" ~/.claude/skills/tixl
```

Inside Claude Code, run `/mcp` to confirm `tixl` is connected (**34 tools**).

> **Tip:** Opening Claude Code directly inside the cloned repo also auto-discovers the project-level `.mcp.json` and `.claude/skills/tixl/SKILL.md`.

### Setup for Claude Desktop / Cursor / Other MCP Clients

Add to your MCP config JSON:

```json
{
  "mcpServers": {
    "tixl": {
      "command": "node",
      "args": ["/absolute/path/to/tixl-mcp/dist/index.js"],
      "env": {
        "TIXL_BRIDGE_PORT": "9042"
      }
    }
  }
}
```

---

## Tools Reference (34 Tools)

| Category | Tools |
|---|---|
| **Read-Only & Visual** | `tixl_status`, `tixl_get_graph`, `tixl_screenshot` (`output` / `ui`), `tixl_get_output`, `tixl_get_diagnostics` |
| **Catalog & Guide** | `tixl_guide`, `tixl_search_operators`, `tixl_describe_operator`, `tixl_refresh_catalog` (plus MCP resource `tixl://guide/how-tixl-works`) |
| **Graph Editing** | `tixl_add_op`, `tixl_connect`, `tixl_set_input`, `tixl_build_chain`, `tixl_delete_op`, `tixl_delete_selection`, `tixl_undo`, `tixl_redo`, `tixl_replaced_wires` |
| **View, Playback & Projects** | `tixl_open_project`, `tixl_new_project`, `tixl_pin_output`, `tixl_set_bypass`, `tixl_set_time`, `tixl_set_playback`, `tixl_layout`, `tixl_focus_view` |
| **Snapshots** | `tixl_save_snapshot`, `tixl_apply_snapshot`, `tixl_list_snapshots` |
| **Custom Code & Shaders** | `tixl_list_projects`, `tixl_read_project_file`, `tixl_edit_project_file`, `tixl_reload`, `tixl_create_operator` |

---

## Development & Upgrading for New TiXL Versions

### Run Live Regression Tests (15 Tests)
With TiXL open and Debug Bridge enabled on port `9042`:

```bash
npm run test:regression
```

### Rebuild the Prebuilt Operator Catalog
To regenerate `data/catalog-v<version>.json` from a TiXL source checkout:

```bash
git clone --depth 1 --branch v4.4.0.19 https://github.com/tixl3d/tixl.git vendor/tixl
npm run build:catalog
```

### Security
- Localhost-only (`127.0.0.1`) TCP client; the MCP server runs strictly over `stdio` with no network listener.
- File editing and operator creation are strictly sandboxed to editable user projects inside TiXL's `getPaths.projects` directory.

---

## License

MIT — see [LICENSE](LICENSE).
