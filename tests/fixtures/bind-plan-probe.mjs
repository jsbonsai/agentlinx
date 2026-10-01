// Bind-plan probe: what does a LinkNode built with no bind option resolve in THIS process?
//
// The answer depends on the process environment (OMP_LINK_NETWORK, OMP_LINK_BIND), which is
// the whole point: run under the test suite's isolation preload it must be the loopback
// default whatever the parent shell exported; run without it, it must follow the export.
//
// stdout protocol: one JSON line, {"networkMode":..., "bindHost":..., "modeSource":...}
// State is confined to OMP_LINK_PROBE_DIR, which the caller creates and removes.

import { LinkNode } from "../../src/link-node.js";
import { setCustomAuditLogPath } from "../../src/audit.js";

const dir = process.env.OMP_LINK_PROBE_DIR;
if (!dir) {
  console.log("FIXTURE_MISCONFIGURED");
  process.exit(2);
}

setCustomAuditLogPath(`${dir}/audit.log`);

const node = new LinkNode({ port: 0, customOmpDir: dir, terminalName: "bind-plan-probe" });
console.log(JSON.stringify({
  networkMode: node.networkMode,
  bindHost: node.bindHost,
  modeSource: node.bindPlan.modeSource,
}));
