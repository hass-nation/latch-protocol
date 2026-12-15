// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GiftCardContract, ProtocolSettings } from "latch-protocol-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables, persisting the Settings deployment) live behind the
// "latch-protocol-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./contract.js";
export * from "./math.js";
export * from "./settings.js";
export * from "./latch.js";
export * from "./deployment.js";

