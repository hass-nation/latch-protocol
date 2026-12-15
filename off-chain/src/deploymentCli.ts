import { readFileSync } from "node:fs";

import { verifyDeploymentManifest } from "./deployment.js";

// Check a deployment manifest against the bundled blueprint and parameters.
// Usage: npx tsx src/deploymentCli.ts <manifest.json>
// Exit 0 when every derived identifier matches the manifest, 1 otherwise.

function usage(): never {
  console.error("Usage: npx tsx src/deploymentCli.ts <manifest.json>");
  process.exit(2);
}

const manifestPath = process.argv[2];
if (manifestPath === undefined || manifestPath.startsWith("-")) usage();

let raw: unknown;
try {
  raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
} catch (error) {
  console.error(`Cannot read manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const result = verifyDeploymentManifest(raw);
console.log(`Deployment manifest: ${manifestPath}`);
if (result.computed !== null) {
  const computed = result.computed;
  console.log(`  network:             ${computed.network} (network id ${computed.networkId})`);
  console.log(`  settings policy:     ${computed.settingsPolicyId}`);
  console.log(`  settings token name: ${computed.settingsTokenName}`);
  console.log(`  settings address:    ${computed.settingsAddress}`);
  console.log(`  offer policy:        ${computed.offerPolicyId}`);
  console.log(`  Latch script hash:   ${computed.scriptHash}`);
  console.log(`  Latch script address:${computed.scriptAddress}`);
}
if (result.ok) {
  console.log("OK: the manifest matches the identifiers derived from the bundled blueprint and its parameters.");
  process.exit(0);
}
console.error("FAILED: the manifest does not match:");
for (const problem of result.problems) console.error(`  - ${problem}`);
process.exit(1);
