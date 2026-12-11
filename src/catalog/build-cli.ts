import fs from "node:fs";
import path from "node:path";
import { buildCatalogFromSource } from "./builder.js";

const tixlSourceDir = path.resolve(process.argv[2] ?? "vendor/tixl");
const outPath = path.resolve(process.argv[3] ?? "data/catalog-v4.4.0.19.json");
const tixlVersion = process.argv[4] ?? "4.4.0.19";

console.log(`Building TiXL operator catalog from ${tixlSourceDir} (version ${tixlVersion})...`);

const catalog = buildCatalogFromSource({
  tixlSourceDir,
  tixlVersion,
  sourceTag: `v${tixlVersion}`,
  packages: ["Lib", "TypeOperators", "Io", "Video", "Examples"],
  skipInternal: false,
});

const sc = catalog.selfCheck;
console.log("\n=== Catalog Self-Check ===");
console.log(`Operators:                  ${sc.operatorCount}`);
console.log(`Total inputs:               ${sc.totalInputs}`);
console.log(`Total outputs:              ${sc.totalOutputs}`);
console.log(`Multi-inputs:               ${sc.multiInputCount}`);
console.log(`Mapped-int enums:           ${sc.mappedEnumInputCount} (unresolved: ${sc.unresolvedMappedEnumInputCount})`);
console.log(`Native-name enums:          ${sc.nativeEnumInputCount}`);
console.log(`Anomalies:                  ${sc.anomalyCount}`);
console.log(`Value types (5-arg):        ${sc.valueTypeCount}`);
console.log(`Connection-only (3-arg):    ${sc.connectionOnlyTypeCount}`);
console.log(`t3 inputs missing .cs:      ${sc.t3InputsMissingCs}`);
console.log(`cs inputs missing .t3:      ${sc.csInputsMissingT3}`);
console.log(`Operators with 0 outputs:   ${sc.operatorsWithZeroOutputs}`);
console.log(`Unknown input types:        ${sc.unknownTypeInputs.length}`);
console.log(`Invalid native enum defs:   ${sc.invalidNativeEnumDefaults.length}`);

if (sc.mismatchSamples?.t3WithoutCs.length) {
  console.log("\nSample .t3 inputs missing .cs:", sc.mismatchSamples.t3WithoutCs.slice(0, 10));
}
if (sc.mismatchSamples?.csWithoutT3.length) {
  console.log("\nSample .cs inputs missing .t3:", sc.mismatchSamples.csWithoutT3.slice(0, 10));
}
if (sc.mismatchSamples?.zeroOutputOps.length) {
  console.log("\nSample 0-output ops:", sc.mismatchSamples.zeroOutputOps.slice(0, 10));
}
if (sc.unknownTypeInputs.length) {
  console.log("\nSample unknown input types:", sc.unknownTypeInputs.slice(0, 15));
}
if (sc.invalidNativeEnumDefaults.length) {
  console.log("\nInvalid native enum defaults:", sc.invalidNativeEnumDefaults.slice(0, 15));
}

// Check specific spec assertions!
const raymarch = catalog.operators.find((o) => o.shortName === "RaymarchField");
const colorGeom = catalog.operators.find((o) => o.shortName === "ColorGeometry");
const blendGrad = catalog.operators.find((o) => o.shortName === "BlendGradients");
const drawMesh = catalog.operators.find((o) => o.shortName === "DrawMesh");
const groupOp = catalog.operators.find((o) => o.shortName === "Group");

console.log("\n=== Spot Checks ===");
console.log(
  "RaymarchField.UVMapping:",
  raymarch?.inputs.find((i) => i.name === "UVMapping")
);
console.log(
  "ColorGeometry.Mapping:",
  colorGeom?.inputs.find((i) => i.enumType?.includes("Mapping"))
);
console.log(
  "BlendGradients.MixFactor:",
  blendGrad?.inputs.find((i) => i.name === "MixFactor")
);
console.log(
  "DrawMesh.Culling:",
  drawMesh?.inputs.find((i) => i.name === "Culling")
);
console.log(
  "Group.Commands:",
  groupOp?.inputs.find((i) => i.name === "Commands")
);

// Fail build if mismatch rate > 5%
const totalSlotsChecked = Math.max(1, sc.totalInputs);
const mismatchRate = (sc.t3InputsMissingCs + sc.csInputsMissingT3) / totalSlotsChecked;
if (mismatchRate > 0.05) {
  console.error(`\nFAIL: Input mismatch rate ${(mismatchRate * 100).toFixed(2)}% exceeds 5% threshold!`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(catalog, null, 2));
console.log(`\nWrote catalog to ${outPath} (${(fs.statSync(outPath).size / 1024).toFixed(1)} KB)`);
