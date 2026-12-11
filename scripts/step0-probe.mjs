import fs from "node:fs";
import path from "node:path";
import net from "node:net";

const PORT = Number(process.env.TIXL_BRIDGE_PORT || 9042);

class SimpleClient {
  constructor(port) {
    this.port = port;
    this.id = 1;
    this.buf = "";
    this.pending = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.createConnection({ host: "127.0.0.1", port: this.port });
      this.sock.on("connect", () => resolve());
      this.sock.on("error", reject);
      this.sock.on("data", (chunk) => {
        this.buf += chunk.toString("utf8");
        let nl;
        while ((nl = this.buf.indexOf("\n")) !== -1) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (this.pending && String(msg.id) === this.pending.id) {
            const p = this.pending;
            this.pending = null;
            p.resolve(msg);
          }
        }
      });
    });
  }

  call(method, args = {}) {
    return new Promise((resolve) => {
      const id = String(this.id++);
      this.pending = { id, resolve };
      this.sock.write(JSON.stringify({ ...args, id, method }) + "\n");
    });
  }

  close() {
    this.sock?.destroy();
  }
}

const client = new SimpleClient(PORT);
await client.connect();

const createdIds = [];
const report = {};

async function addTemp(symbolName, x, y) {
  const res = await client.call("addOp", { symbolName, posX: x, posY: y });
  if (!res.ok) throw new Error(`addOp(${symbolName}) failed: ${JSON.stringify(res)}`);
  createdIds.push(res.result.childId);
  return res.result.childId;
}

try {
  await client.call("setAgentState", { state: "busy", note: "Step 0 bridge verification" });

  // 0. getVersion & getPaths
  const version = await client.call("getVersion");
  const paths = await client.call("getPaths");
  report.version = version.result;
  report.paths = paths.result;
  console.log("getVersion:", version.result.editorVersion, `(${version.result.methods.length} methods)`);
  console.log("getPaths:", paths.result);

  // Baseline log seq
  const logStart = await client.call("getLogTail", { minLevel: "debug" });
  let seq = logStart.result.latestSeq ?? -1;

  // Quirk 1: Single-input overwrite + undo drops wire completely
  const valA = await addTemp("Value", 5000, 0);
  const valB = await addTemp("Value", 5000, 100);
  const addNode = await addTemp("Add", 5200, 0);
  await client.call("connect", { sourceChildId: valA, targetChildId: addNode, targetInput: "Input1" });
  await client.call("connect", { sourceChildId: valB, targetChildId: addNode, targetInput: "Input1" });
  await client.call("undo");
  const gs1 = await client.call("getGraphState", { includeDefaults: false });
  const wiresToAdd = gs1.result.connections.filter((c) => c.targetParentOrChildId === addNode);
  report.quirk1_singleInputOverwriteUndo = {
    wiresRemainingAfterUndo: wiresToAdd.length,
    verified: wiresToAdd.length === 0,
  };
  console.log("Quirk 1 (single-input overwrite + undo):", report.quirk1_singleInputOverwriteUndo);

  // Quirk 2: Multi-input out-of-bounds index returns ok, connects nothing, logs "Out of bound"
  const grp = await addTemp("Group", 5500, 0);
  const draw1 = await addTemp("DrawMesh", 5200, 300);
  const draw2 = await addTemp("DrawMesh", 5200, 400);
  const draw3 = await addTemp("DrawMesh", 5200, 500);
  const draw4 = await addTemp("DrawMesh", 5200, 600);

  const oobRes = await client.call("connect", {
    sourceChildId: draw1,
    targetChildId: grp,
    targetInput: "Commands",
    multiInputIndex: 5,
  });
  await client.call("pumpFrames", { count: 1 });
  const logAfterOob = await client.call("getLogTail", { sinceSeq: seq, minLevel: "debug" });
  seq = logAfterOob.result.latestSeq ?? seq;
  const gs2 = await client.call("getGraphState", { includeDefaults: false });
  const grpWiresAfterOob = gs2.result.connections.filter((c) => c.targetParentOrChildId === grp);
  const hasOobLog = logAfterOob.result.entries.some((e) => /out of bound/i.test(e.message));
  // Undo empty undo step
  await client.call("undo");
  report.quirk2_multiInputOutOfBounds = {
    bridgeOk: oobRes.ok,
    wiresConnected: grpWiresAfterOob.length,
    logContainsOutOfBound: hasOobLog,
    logMatches: logAfterOob.result.entries.filter((e) => /out of bound/i.test(e.message)),
    verified: oobRes.ok && grpWiresAfterOob.length === 0 && hasOobLog,
  };
  console.log("Quirk 2 (multi-input out-of-bounds):", report.quirk2_multiInputOutOfBounds);

  // Quirk 3: Multi-input order: connect 3 at 0,1,2 then insert 4th at index 0
  await client.call("connect", { sourceChildId: draw1, targetChildId: grp, targetInput: "Commands", multiInputIndex: 0 });
  await client.call("connect", { sourceChildId: draw2, targetChildId: grp, targetInput: "Commands", multiInputIndex: 1 });
  await client.call("connect", { sourceChildId: draw3, targetChildId: grp, targetInput: "Commands", multiInputIndex: 2 });
  await client.call("connect", { sourceChildId: draw4, targetChildId: grp, targetInput: "Commands", multiInputIndex: 0 });
  const gs3 = await client.call("getGraphState", { includeDefaults: false });
  const grpOrder = gs3.result.connections
    .filter((c) => c.targetParentOrChildId === grp)
    .map((c) => c.sourceParentOrChildId);
  const expectedOrder = [draw4, draw1, draw2, draw3];
  report.quirk3_multiInputOrder = {
    expectedOrder,
    actualOrder: grpOrder,
    verified: JSON.stringify(grpOrder) === JSON.stringify(expectedOrder),
  };
  console.log("Quirk 3 (multi-input order):", report.quirk3_multiInputOrder);

  // Quirk 4: Mapped integer enum vs Native string enum
  const raymarch = await addTemp("RaymarchField", 5800, 0);
  const mappedOk = await client.call("setInput", { childId: raymarch, inputName: "UVMapping", value: 0 });
  const mappedBad = await client.call("setInput", { childId: raymarch, inputName: "UVMapping", value: "Box" });
  const nativeOk = await client.call("setInput", { childId: draw1, inputName: "Culling", value: "None" });
  const nativeBad = await client.call("setInput", { childId: draw1, inputName: "Culling", value: 0 });
  report.quirk4_enums = {
    mappedIntOk: mappedOk.ok,
    mappedStringError: mappedBad.error,
    nativeStringOk: nativeOk.ok,
    nativeIntError: nativeBad.error,
    verified: mappedOk.ok && !mappedBad.ok && nativeOk.ok && !nativeBad.ok,
  };
  console.log("Quirk 4 (mapped vs native enums):", report.quirk4_enums);

  // Quirk 5: Silent no-op on connection-only Command input
  const noopRes = await client.call("setInput", { childId: grp, inputName: "Commands", value: "hello" });
  report.quirk5_connectionOnlySilentNoop = {
    bridgeOk: noopRes.ok,
    verified: noopRes.ok === true,
  };
  console.log("Quirk 5 (connection-only setInput silent no-op):", report.quirk5_connectionOnlySilentNoop);

  // Quirk 6: Unfocused composition lacks node diagnostics (status/statusInside/codeInputStatus)
  const unfocused = await client.call("getGraphState", {
    compositionId: "1ec749af-fe7d-4728-9855-d1fa3e879751",
    includeDefaults: false,
  });
  const anyDiagFields = unfocused.result.children.some(
    (c) => "status" in c || "statusMessage" in c || "statusInside" in c || "codeInputStatus" in c
  );
  report.quirk6_unfocusedNoDiagnostics = {
    compositionName: unfocused.result.symbolName,
    childCount: unfocused.result.children.length,
    anyDiagFieldsPresent: anyDiagFields,
    verified: !anyDiagFields,
  };
  console.log("Quirk 6 (unfocused composition omits diagnostics):", report.quirk6_unfocusedNoDiagnostics);

  fs.mkdirSync(path.resolve("data"), { recursive: true });
  fs.writeFileSync(path.resolve("data/bridge-probe-step0.json"), JSON.stringify(report, null, 2));
} finally {
  // Clean up every temporary op we added
  for (const childId of createdIds.reverse()) {
    await client.call("deleteOp", { childId });
  }
  await client.call("setAgentState", { state: "ready", note: "Step 0 complete (cleaned up)" });
  client.close();
}
