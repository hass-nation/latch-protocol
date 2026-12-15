import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The polyfill plugin injects `vite-plugin-node-polyfills/shims/*` into every
// module that touches a Node global. Modules inside the linked off-chain
// package resolve those imports from their own folder, where the plugin is not
// installed, so point them at this copy explicitly.
const shim = (name: "buffer" | "global" | "process") =>
  fileURLToPath(
    new URL(`./node_modules/vite-plugin-node-polyfills/shims/${name}/dist/index.js`, import.meta.url),
  );

// The off-chain package is linked from ../off-chain, so Vite must be allowed to
// serve one level up. `dedupe` keeps one copy of Mesh and React in the bundle:
// the linked package imports them too, and two copies of Mesh do not mix.
export default defineConfig({
  plugins: [
    react(),
    // Mesh's Cardano serialisation layer imports Node's `crypto`, `stream` and
    // `events` at module scope. Browsers have none of them, so they are
    // polyfilled (Buffer and process too) rather than aliased away.
    nodePolyfills({
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  resolve: {
    alias: {
      "vite-plugin-node-polyfills/shims/buffer": shim("buffer"),
      "vite-plugin-node-polyfills/shims/global": shim("global"),
      "vite-plugin-node-polyfills/shims/process": shim("process"),
    },
    dedupe: ["@meshsdk/core", "react", "react-dom"],
  },
  optimizeDeps: {
    exclude: ["latch-protocol-off-chain"],
  },
  server: {
    host: true,
    port: 5173,
    // No host is hardcoded. A tunnel or preview hostname is added per process
    // with __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS, which Vite only honours when
    // this list exists; localhost and IP addresses stay allowed.
    allowedHosts: [],
    fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] },
  },
  build: { target: "es2022" },
});
