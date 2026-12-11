import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTixlMcpServer, FORBIDDEN_BRIDGE_METHODS } from "../server.js";
import { TIXL_GUIDE_URI } from "../resources/guide.js";

interface TestOutcome {
  name: string;
  passed: boolean;
  detail?: string;
}

const outcomes: TestOutcome[] = [];
const cleanupChildIds: Array<{ childId: string; compositionId?: string }> = [];

function parseToolJson(res: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  const txt = res.content.find((c) => c.type === "text")?.text;
  return txt ? JSON.parse(txt) : null;
}

async function runTest(name: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn();
    outcomes.push({ name, passed: true, detail: detail ?? undefined });
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    outcomes.push({ name, passed: false, detail: msg });
    console.error(`FAIL  ${name} — ${msg}`);
  }
}

const { server, bridge, registeredTools } = await createTixlMcpServer();
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "tixl-regression-tester", version: "0.1.0" });

await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

async function callTool(name: string, args: Record<string, unknown> = {}) {
  return (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  };
}

try {
  // 0. Guardrails: no forbidden methods exposed, guide resource readable
  await runTest("Guardrails & MCP resource", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const forbidden of FORBIDDEN_BRIDGE_METHODS) {
      assert.ok(
        !names.some((n) => n.toLowerCase().includes(forbidden.toLowerCase())),
        `Forbidden method "${forbidden}" leaked into tool list!`
      );
    }
    const res = await client.readResource({ uri: TIXL_GUIDE_URI });
    assert.ok(
      res.contents.length > 0 &&
        "text" in res.contents[0] &&
        res.contents[0].text.includes("Pull-Based")
    );
    return `${registeredTools.length} tools registered; 0 forbidden; guide resource OK`;
  });

  // 1. Read-only tools: status, get_graph, screenshot (output & ui), search, describe
  await runTest("Read-only tools (status, get_graph, screenshot output+ui)", async () => {
    const statusRes = await callTool("tixl_status");
    assert.ok(!statusRes.isError);
    const status = parseToolJson(statusRes);
    assert.equal(status.version.editorVersion, "4.4.0.19");

    const graphRes = await callTool("tixl_get_graph");
    assert.ok(!graphRes.isError);
    const graph = parseToolJson(graphRes);
    assert.equal(graph.diagnostics, "available");

    const shotUi = await callTool("tixl_screenshot", { target: "ui" });
    assert.ok(!shotUi.isError);
    const imgBlock = shotUi.content.find((c) => c.type === "image");
    assert.ok(imgBlock && imgBlock.mimeType === "image/png" && (imgBlock.data?.length ?? 0) > 1000);

    return `v${status.version.editorVersion}, ${graph.totalChildren} nodes, ui PNG captured (${imgBlock.data!.length} b64 chars)`;
  });

  // 2. Regression: Single-input overwrite refused without replace:true, logged with replace:true
  await runTest("Single-input overwrite guard + replaced-wires log", async () => {
    const vA = parseToolJson(await callTool("tixl_add_op", { operator: "Types.Values.Value", posX: 6000, posY: 0 }));
    const vB = parseToolJson(await callTool("tixl_add_op", { operator: "Types.Values.Value", posX: 6000, posY: 100 }));
    const addOp = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.numbers.float.basic.Add", posX: 6250, posY: 0 }));
    assert.ok(vA.childId && vB.childId && addOp.childId, `addOp failed: ${JSON.stringify({ vA, vB, addOp })}`);
    cleanupChildIds.push({ childId: vA.childId }, { childId: vB.childId }, { childId: addOp.childId });

    const c1 = await callTool("tixl_connect", {
      sourceChildId: vA.childId,
      targetChildId: addOp.childId,
      targetInput: "Input1",
    });
    assert.ok(!c1.isError, `Initial connect failed: ${JSON.stringify(parseToolJson(c1))}`);

    const c2Refused = await callTool("tixl_connect", {
      sourceChildId: vB.childId,
      targetChildId: addOp.childId,
      targetInput: "Input1",
    });
    assert.ok(c2Refused.isError, "Expected overwrite without replace:true to be refused!");
    const refusedData = parseToolJson(c2Refused);
    assert.equal(refusedData.existingWire.sourceChildId, vA.childId);
    assert.equal(refusedData.existingWire.sourceOutputName, "Result");

    const c2Allowed = await callTool("tixl_connect", {
      sourceChildId: vB.childId,
      targetChildId: addOp.childId,
      targetInput: "Input1",
      replace: true,
    });
    assert.ok(!c2Allowed.isError);
    const allowedData = parseToolJson(c2Allowed);
    assert.equal(allowedData.replacedWire.replacedSourceChildId, vA.childId);
    assert.equal(allowedData.replacedWire.replacedSourceOutputName, "Result");

    const logData = parseToolJson(await callTool("tixl_replaced_wires"));
    assert.ok(logData.count >= 1);
    return `refused without replace:true; allowed with replace:true and logged source Result`;
  });

  // 3. Regression: 3-source build_chain into an already-wired multi-input ([Group].Commands)
  await runTest("3-source build_chain into pre-wired multi-input + duplicate source", async () => {
    const grp = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.render.transform.Group", posX: 6700, posY: 300 }));
    const d0 = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.mesh.draw.DrawMesh", posX: 6400, posY: 200 }));
    cleanupChildIds.push({ childId: grp.childId }, { childId: d0.childId });

    const preWire = await callTool("tixl_connect", {
      sourceChildId: d0.childId,
      targetChildId: grp.childId,
      targetInput: "Commands",
    });
    assert.ok(!preWire.isError);

    const chainRes = await callTool("tixl_build_chain", {
      autoLayout: false,
      nodes: [
        { ref: "d1", operator: "Lib.mesh.draw.DrawMesh", posX: 6400, posY: 300 },
        { ref: "d2", operator: "Lib.mesh.draw.DrawMesh", posX: 6400, posY: 400 },
        { ref: "d3", operator: "Lib.mesh.draw.DrawMesh", posX: 6400, posY: 500 },
      ],
      connections: [
        { from: "d1", to: grp.childId, targetInput: "Commands" },
        { from: "d2", to: grp.childId, targetInput: "Commands" },
        { from: "d3", to: grp.childId, targetInput: "Commands" },
      ],
    });
    assert.ok(!chainRes.isError, `build_chain failed: ${JSON.stringify(parseToolJson(chainRes))}`);
    const chainData = parseToolJson(chainRes);
    for (const n of chainData.createdNodes) cleanupChildIds.push({ childId: n.childId });

    // Wire same source d0 a second time into Group.Commands (duplicate identical wire test!)
    const dupRes = await callTool("tixl_connect", {
      sourceChildId: d0.childId,
      targetChildId: grp.childId,
      targetInput: "Commands",
    });
    assert.ok(!dupRes.isError, `duplicate wire connect failed: ${JSON.stringify(parseToolJson(dupRes))}`);

    // Verify all 5 wires in exact list order [d0, d1, d2, d3, d0]
    const g = parseToolJson(await callTool("tixl_get_graph", { childIds: [grp.childId] }));
    const wires = g.connections.filter((c: { targetChildId: string }) => c.targetChildId === grp.childId);
    const actualSources = wires.map((w: { sourceChildId: string }) => w.sourceChildId);
    const expectedSources = [
      d0.childId,
      chainData.createdNodes[0].childId,
      chainData.createdNodes[1].childId,
      chainData.createdNodes[2].childId,
      d0.childId,
    ];
    assert.deepEqual(actualSources, expectedSources);
    assert.deepEqual(
      wires.map((w: { multiInputIndex: number }) => w.multiInputIndex),
      [0, 1, 2, 3, 4]
    );
    return `5 wires verified in exact order [0..4], including duplicate source`;
  });

  // 4. Regression: set_input refused on connection-only inputs (Command & Texture2D)
  await runTest("Refuse set_input on connection-only inputs (Command, Texture2D)", async () => {
    const grp = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.render.transform.Group", posX: 7000, posY: 0 }));
    const blur = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.image.fx.blur.Blur", posX: 7000, posY: 120 }));
    cleanupChildIds.push({ childId: grp.childId }, { childId: blur.childId });

    const r1 = await callTool("tixl_set_input", { childId: grp.childId, input: "Commands", value: "anything" });
    assert.ok(r1.isError);
    assert.equal(parseToolJson(r1).code, "CONNECTION_ONLY");

    const r2 = await callTool("tixl_set_input", { childId: blur.childId, input: "Image", value: null });
    assert.ok(r2.isError);
    assert.equal(parseToolJson(r2).code, "CONNECTION_ONLY");

    return `Command & Texture2D both refused cleanly with CONNECTION_ONLY`;
  });

  // 5. Regression: Scoped mapped-int enums with colliding enum names (MappingModes)
  await runTest("Scoped mapped-int enums (MappingModes on RaymarchField vs ColorGeometry)", async () => {
    const rm = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.field.render.RaymarchField", posX: 7200, posY: 0 }));
    const cg = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.geometry.attribute.ColorGeometry", posX: 7200, posY: 120 }));
    assert.ok(rm.childId && cg.childId, `addOp failed: ${JSON.stringify({ rm, cg })}`);
    cleanupChildIds.push({ childId: rm.childId }, { childId: cg.childId });

    const s1 = await callTool("tixl_set_input", { childId: rm.childId, input: "UVMapping", value: "Local_XZ" });
    assert.ok(!s1.isError);
    assert.equal(parseToolJson(s1).sentValue, 4);

    const s2 = await callTool("tixl_set_input", { childId: cg.childId, input: "Mapping", value: "PingPong" });
    assert.ok(!s2.isError);
    assert.equal(parseToolJson(s2).sentValue, 2);

    const g = parseToolJson(await callTool("tixl_get_graph", { childIds: [rm.childId, cg.childId] }));
    const rmVal = g.children.find((c: { childId: string }) => c.childId === rm.childId).inputs.find((i: { name: string }) => i.name === "UVMapping").value;
    const cgVal = g.children.find((c: { childId: string }) => c.childId === cg.childId).inputs.find((i: { name: string }) => i.name === "Mapping").value;
    assert.equal(rmVal, 4);
    assert.equal(cgVal, 2);
    return `RaymarchField.UVMapping="Local_XZ"->4, ColorGeometry.Mapping="PingPong"->2`;
  });

  // 6. Regression: Native enum (CullMode) by name AND by number, plus invalid 0 rejected
  await runTest("Native enum (DrawMesh.Culling) by name and number + reject invalid 0", async () => {
    const dm = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.mesh.draw.DrawMesh", posX: 7450, posY: 0 }));
    cleanupChildIds.push({ childId: dm.childId });

    const byName = await callTool("tixl_set_input", { childId: dm.childId, input: "Culling", value: "Front" });
    assert.ok(!byName.isError);
    assert.equal(parseToolJson(byName).sentValue, "Front");

    const byNum = await callTool("tixl_set_input", { childId: dm.childId, input: "Culling", value: 1 });
    assert.ok(!byNum.isError);
    assert.equal(parseToolJson(byNum).sentValue, "None");

    const badZero = await callTool("tixl_set_input", { childId: dm.childId, input: "Culling", value: 0 });
    assert.ok(badZero.isError);
    assert.equal(parseToolJson(badZero).code, "INVALID_ENUM");

    return `"Front"->"Front", 1->"None", invalid 0 rejected`;
  });

  // 7. Regression: BlendGradients.MixFactor float anomaly + ergonomic vector normalization
  await runTest("BlendGradients.MixFactor float anomaly + Vector3 array auto-normalization", async () => {
    const desc = parseToolJson(await callTool("tixl_describe_operator", { nameOrId: "BlendGradients" }));
    const mf = desc.inputs.find((i: { name: string }) => i.name === "MixFactor");
    assert.ok(mf.anomaly && mf.anomaly.includes("float"), "Expected anomaly note in describe_operator!");

    const bg = parseToolJson(await callTool("tixl_add_op", { operator: "BlendGradients", posX: 7700, posY: 0 }));
    const sph = parseToolJson(await callTool("tixl_add_op", { operator: "Lib.field.generate.sdf.SphereSDF", posX: 7700, posY: 120 }));
    cleanupChildIds.push({ childId: bg.childId }, { childId: sph.childId });

    const mfRes = await callTool("tixl_set_input", { childId: bg.childId, input: "MixFactor", value: 0.35 });
    assert.ok(!mfRes.isError);
    assert.equal(parseToolJson(mfRes).sentValue, 0.35);

    const vecRes = await callTool("tixl_set_input", { childId: sph.childId, input: "Center", value: [1.5, 2.5, -3.0] });
    assert.ok(!vecRes.isError);
    assert.deepEqual(parseToolJson(vecRes).sentValue, { X: 1.5, Y: 2.5, Z: -3 });

    const badFloat = await callTool("tixl_set_input", { childId: sph.childId, input: "Radius", value: "bad" });
    assert.ok(badFloat.isError);
    assert.equal(parseToolJson(badFloat).code, "INVALID_SHAPE");

    return `MixFactor anomaly documented & float 0.35 accepted; Vector3 [1.5,2.5,-3]->{X,Y,Z}; bad float rejected`;
  });

  // 8. Regression: Unfocused nested composition (diagnostics unavailable note + view never changes)
  await runTest("Unfocused nested composition inspection & edit without changing focus", async () => {
    const beforeCtx = parseToolJson(await callTool("tixl_status")).context;
    const howToId = "1ec749af-fe7d-4728-9855-d1fa3e879751"; // HowToUseTixl
    const testCompId = "e96f4d98-4cae-4286-8507-a47e43214cac"; // Test
    const nestedId = beforeCtx.compositionSymbolId === howToId ? testCompId : howToId;

    const nestedGraph = parseToolJson(await callTool("tixl_get_graph", { compositionId: nestedId }));
    assert.equal(nestedGraph.diagnostics, "unavailable (composition not focused)");

    // Add + delete a temporary op inside nested composition via build_chain + delete_op
    const nestedChain = await callTool("tixl_build_chain", {
      compositionId: nestedId,
      nodes: [
        { ref: "a", operator: "Types.Values.Value" },
        { ref: "b", operator: "Lib.numbers.float.basic.Add" },
      ],
      connections: [{ from: "a", to: "b", targetInput: "Input1" }],
    });
    assert.ok(!nestedChain.isError, `nested build_chain failed: ${JSON.stringify(parseToolJson(nestedChain))}`);
    const ncData = parseToolJson(nestedChain);
    assert.equal(ncData.feedback.diagnosticsAvailability, "unavailable");
    assert.ok(ncData.feedback.diagnosticsNote.includes("node diagnostics unavailable"));

    // Clean up nested nodes via tixl_delete_op
    for (const n of ncData.createdNodes) {
      const del = await callTool("tixl_delete_op", { childId: n.childId, compositionId: nestedId });
      assert.ok(!del.isError);
    }

    const afterCtx = parseToolJson(await callTool("tixl_status")).context;
    assert.equal(afterCtx.compositionSymbolId, beforeCtx.compositionSymbolId);
    return `focused view unchanged (${afterCtx.compositionName}); diagnostics=unavailable noted`;
  });

  // 9. Regression: build_chain mid-chain rollback on failure
  await runTest("build_chain automatic rollback on mid-chain failure", async () => {
    const beforeGraph = parseToolJson(await callTool("tixl_get_graph"));
    const failChain = await callTool("tixl_build_chain", {
      autoLayout: false,
      nodes: [
        { ref: "s", operator: "Lib.field.generate.sdf.SphereSDF", posX: 8000, posY: 0 },
        { ref: "g", operator: "Lib.render.transform.Group", posX: 8250, posY: 0 },
      ],
      connections: [
        // Type mismatch: ShaderGraphNode -> Command! Should fail and roll back both nodes
        { from: "s", to: "g", targetInput: "Commands" },
      ],
    });
    assert.ok(failChain.isError);
    const failData = parseToolJson(failChain);
    assert.equal(failData.rolledBack, true);

    const afterGraph = parseToolJson(await callTool("tixl_get_graph"));
    assert.equal(afterGraph.totalChildren, beforeGraph.totalChildren);
    return `rolled back ${failData.undoneSteps} steps cleanly; node count unchanged (${afterGraph.totalChildren})`;
  });

  // 10. Real creative starter chain: SDF scene + pin output + output screenshot
  await runTest("Full SDF starter chain via build_chain + output PNG screenshot", async () => {
    const res = await callTool("tixl_build_chain", {
      autoLayout: false,
      pinRef: "rt",
      nodes: [
        { ref: "sphere", operator: "Lib.field.generate.sdf.SphereSDF", posX: 8400, posY: 0, inputs: { Radius: 1.2 } },
        { ref: "disp", operator: "Lib.field.adjust.NoiseDisplaceSDF", posX: 8620, posY: 0, inputs: { Amount: 0.25, Scale: 1.5 } },
        { ref: "march", operator: "Lib.field.render.RaymarchField", posX: 8840, posY: 0, inputs: { UVMapping: "Local_Triplanar" } },
        { ref: "cam", operator: "Lib.render.camera.OrbitCamera", posX: 9060, posY: 0 },
        { ref: "rt", operator: "Lib.image.generate.basic.RenderTarget", posX: 9280, posY: 0, inputs: { Resolution: [512, 512] } },
      ],
      connections: [
        { from: "sphere", to: "disp", targetInput: "InputField" },
        { from: "disp", to: "march", targetInput: "SdfField" },
        { from: "march", sourceOutput: "DrawCommand", to: "cam", targetInput: "Command" },
        { from: "cam", sourceOutput: "Output", to: "rt", targetInput: "Command" },
      ],
    });
    assert.ok(!res.isError, `SDF starter chain failed: ${JSON.stringify(parseToolJson(res))}`);
    const data = parseToolJson(res);
    for (const n of data.createdNodes) cleanupChildIds.push({ childId: n.childId });
    assert.equal(data.createdNodes.length, 5);
    assert.equal(data.connections.length, 4);
    assert.equal(data.feedback.shaderErrors.length, 0);

    const shotOut = await callTool("tixl_screenshot", { target: "output" });
    assert.ok(!shotOut.isError, `output screenshot failed: ${JSON.stringify(parseToolJson(shotOut))}`);
    const outImg = shotOut.content.find((c) => c.type === "image");
    assert.ok(outImg && outImg.mimeType === "image/png" && (outImg.data?.length ?? 0) > 100);
    return `5 ops, 4 wires, 0 shader errors, rendered output PNG captured (${outImg.data!.length} b64 chars)`;
  });

  // 11. Live output probe (tixl_get_output)
  await runTest("tixl_get_output live float evaluation probe", async () => {
    const chain = await callTool("tixl_build_chain", {
      autoLayout: false,
      nodes: [
        { ref: "a", operator: "Types.Values.Value", posX: 9500, posY: 0, inputs: { Float: 12.5 } },
        { ref: "b", operator: "Types.Values.Value", posX: 9500, posY: 100, inputs: { Float: 7.25 } },
        { ref: "sum", operator: "Lib.numbers.float.basic.Add", posX: 9720, posY: 0 },
      ],
      connections: [
        { from: "a", to: "sum", targetInput: "Input1" },
        { from: "b", to: "sum", targetInput: "Input2" },
      ],
    });
    assert.ok(!chain.isError);
    const cData = parseToolJson(chain);
    for (const n of cData.createdNodes) cleanupChildIds.push({ childId: n.childId });
    const sumId = cData.createdNodes.find((n: { ref: string }) => n.ref === "sum").childId;

    const outRes = await callTool("tixl_get_output", { childId: sumId, update: true });
    assert.ok(!outRes.isError);
    const outData = parseToolJson(outRes);
    assert.equal(outData.value, 19.75);
    return `12.5 + 7.25 = ${outData.value} (${outData.valueType})`;
  });

  // 12. Phase 2a: editable project listing, built-in refusal, safe edit + live reload + restore
  await runTest("Phase 2a: project guardrails, edit Symbols/Test.cs, live reload & restore", async () => {
    const listData = parseToolJson(await callTool("tixl_list_projects"));
    const testProj = listData.projects.find((p: { name: string }) => p.name === "Test");
    assert.ok(testProj, "Expected editable project 'Test' to be listed");

    // Built-in Lib must be refused for read, edit, and reload
    const libEdit = await callTool("tixl_edit_project_file", {
      project: "Lib",
      relativePath: "Symbols/Test.cs",
      content: "// nope",
    });
    assert.ok(libEdit.isError);

    const libReload = await callTool("tixl_reload", { project: "Lib" });
    assert.ok(libReload.isError);

    const traversal = await callTool("tixl_read_project_file", {
      project: "Test",
      relativePath: "../Test/Symbols/Test.cs",
    });
    assert.ok(traversal.isError);

    // Read Test.cs, append harmless comment, reload live, then restore exact original
    const readRes = parseToolJson(
      await callTool("tixl_read_project_file", { project: "Test", relativePath: "Symbols/Test.cs" })
    );
    assert.ok(readRes.totalLines > 0);
    const rawOriginal = readRes.content
      .split("\n")
      .map((l: string) => l.replace(/^\d+:\s/, ""))
      .join("\n");

    const marker = "\n// tixl-mcp phase2a reload verification\n";
    const editRes = await callTool("tixl_edit_project_file", {
      project: "Test",
      relativePath: "Symbols/Test.cs",
      content: rawOriginal + marker,
    });
    assert.ok(!editRes.isError, `edit failed: ${JSON.stringify(parseToolJson(editRes))}`);

    try {
      const reloadRes = await callTool("tixl_reload", { project: "Test", timeoutSeconds: 90 });
      assert.ok(!reloadRes.isError, `reload failed: ${JSON.stringify(parseToolJson(reloadRes))}`);
      const rData = parseToolJson(reloadRes);
      assert.equal(rData.reloaded, true);
      assert.ok(rData.catalogRefresh.scannedProjects.includes("Test"));
      return `Lib refused; Test reloaded in ${rData.durationSeconds}s & catalog rescanned`;
    } finally {
      await callTool("tixl_edit_project_file", {
        project: "Test",
        relativePath: "Symbols/Test.cs",
        content: rawOriginal,
      });
    }
  });

  // 13. Read-only diagnostics tool (tixl_get_diagnostics)
  await runTest("tixl_get_diagnostics read-only check without modifying structureVersion", async () => {
    const beforeStatus = parseToolJson(await callTool("tixl_status"));
    const diagRes = await callTool("tixl_get_diagnostics");
    assert.ok(!diagRes.isError);
    const diag = parseToolJson(diagRes);
    assert.equal(diag.diagnosticsAvailability, "available");
    assert.equal(diag.structureVersion, beforeStatus.structureVersion);
    return `structureVersion unchanged (${diag.structureVersion}), ${diag.shaderErrors.length} shader errors`;
  });

  // 14. Phase 2b: tixl_create_operator (refuses unregistered type, creates real op with mapped+native enums, reloads, instantiates, evaluates, cleans up)
  await runTest("Phase 2b: tixl_create_operator from scratch + live evaluation + cleanup", async () => {
    // Unregistered type MUST be refused before touching disk or reloading
    const badType = await callTool("tixl_create_operator", {
      project: "Test",
      name: "McpBadTypeOp",
      inputs: [{ name: "Bad", type: "CompletelyFakeType" }],
      outputs: [{ name: "Out", type: "float" }],
    });
    assert.ok(badType.isError);
    assert.equal(parseToolJson(badType).code, "UNREGISTERED_TYPE");

    const opName = "McpPhase2bTestOp";
    const createdRes = await callTool("tixl_create_operator", {
      project: "Test",
      name: opName,
      description: "Temporary Phase 2b verification operator.",
      kind: "value",
      inputs: [
        { name: "A", type: "float", defaultValue: 2.5 },
        { name: "B", type: "float", defaultValue: 4.0 },
        {
          name: "Mode",
          type: "int",
          defaultValue: "Multiply",
          mappedEnum: { enumName: "MathModes", options: { Add: 0, Multiply: 1 } },
        },
        { name: "FaceCulling", type: "CullMode", defaultValue: "Front" },
      ],
      outputs: [{ name: "Result", type: "float" }],
      updateBody:
        "Result.Value = Mode.GetValue(context) == 1 ? A.GetValue(context) * B.GetValue(context) : A.GetValue(context) + B.GetValue(context);",
      rollbackOnCompileError: true,
    });
    assert.ok(!createdRes.isError, `create_operator failed: ${JSON.stringify(parseToolJson(createdRes))}`);
    const created = parseToolJson(createdRes);
    assert.equal(created.created, true);
    assert.equal(created.loadedInTixlName, opName);
    assert.equal(created.verifiedInputs.length, 4);
    assert.equal(created.verifiedOutputs.length, 1);

    const projectsRoot = parseToolJson(await callTool("tixl_status")).paths.projects;
    let instanceId: string | undefined;

    try {
      // Instantiate the brand-new operator in Test and evaluate it live!
      const addedRes = await callTool("tixl_add_op", { operator: created.fullName, posX: 9900, posY: 0 });
      assert.ok(!addedRes.isError, `add_op for new operator failed: ${JSON.stringify(parseToolJson(addedRes))}`);
      instanceId = parseToolJson(addedRes).childId;

      const eval1 = parseToolJson(await callTool("tixl_get_output", { childId: instanceId, update: true }));
      assert.equal(eval1.value, 10);

      // Flip mapped enum Mode by option name ("Add" -> 0) and re-evaluate!
      const setMode = await callTool("tixl_set_input", { childId: instanceId, input: "Mode", value: "Add" });
      assert.ok(!setMode.isError, `set_input Mode failed: ${JSON.stringify(parseToolJson(setMode))}`);
      assert.equal(parseToolJson(setMode).sentValue, 0);

      const eval2 = parseToolJson(await callTool("tixl_get_output", { childId: instanceId, update: true }));
      assert.equal(eval2.value, 6.5);

      return `unregistered type refused; ${created.fullName} loaded, evaluated 2.5*4=10 and Mode="Add"->6.5`;
    } finally {
      if (instanceId) {
        await callTool("tixl_delete_op", { childId: instanceId });
      }
      for (const rel of [created.files.cs, created.files.t3, created.files.t3ui]) {
        const full = path.join(projectsRoot, "Test", rel);
        if (fs.existsSync(full)) fs.unlinkSync(full);
      }
      await callTool("tixl_reload", { project: "Test", timeoutSeconds: 90 });
    }
  });
} finally {
  // Clean up all temporary nodes in reverse order
  for (const item of cleanupChildIds.reverse()) {
    try {
      await callTool("tixl_delete_op", {
        childId: item.childId,
        ...(item.compositionId ? { compositionId: item.compositionId } : {}),
      });
    } catch {
      // Ignore cleanup errors
    }
  }
  await bridge.setAgentState("ready", "Regression suite finished");
  bridge.close();
}

const failed = outcomes.filter((o) => !o.passed);
console.log(`\n=== Summary: ${outcomes.length - failed.length}/${outcomes.length} passed ===`);
if (failed.length > 0) {
  process.exit(1);
}
