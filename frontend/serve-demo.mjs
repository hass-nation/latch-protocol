#!/usr/bin/env node
// Serve the built Latch demo and proxy Blockfrost through the server, so a
// hosted demo works without putting a provider key in the browser bundle.
//
//   VITE_BLOCKFROST_BASE_URL=/api/blockfrost/ npm run build
//   BLOCKFROST_PROJECT_ID=preprod... PORT=4173 node serve-demo.mjs
//
// Requests to /api/blockfrost/* go to the Blockfrost-compatible API for
// BLOCKFROST_NETWORK (preprod by default, or preview) with the project id
// added on the server. The key is never logged or sent to the browser.
//
// The proxy is not a general relay: it allows only the read endpoints this
// app uses and POST tx/submit, rejects dot segments, and caps request bodies.
// It does not rate-limit; put it behind a host or gateway that does for a
// public deployment.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(fileURLToPath(new URL("./dist/", import.meta.url)));
const port = Number((process.env.PORT ?? "4173").trim());
const network = (process.env.BLOCKFROST_NETWORK ?? "preprod").trim().toLowerCase();
const projectId = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();

if (network !== "preprod" && network !== "preview") {
  console.error('BLOCKFROST_NETWORK must be "preprod" or "preview".');
  process.exit(1);
}
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  console.error("PORT must be a whole number from 1 to 65535.");
  process.exit(1);
}
if (!existsSync(join(dist, "index.html"))) {
  console.error("No frontend/dist/index.html. Run `npm run build` first.");
  process.exit(1);
}

const upstream = `https://cardano-${network}.blockfrost.io/api/v0`;
const PROXY_PREFIX = "/api/blockfrost/";
const MAX_BODY_BYTES = 512 * 1024;
const SUBMIT_PATH = "tx/submit";
// Read-only Blockfrost paths the app needs (chain time, protocol parameters,
// address and tx UTxOs, asset metadata). Everything else is refused.
const READ_PATHS = [
  /^blocks\/(?:latest|\d+)$/,
  /^epochs\/(?:latest|\d+)(?:\/parameters)?$/,
  /^genesis$/,
  /^addresses\/[a-z0-9_]+\/utxos$/,
  /^assets\/[a-f0-9]{56,120}$/,
  /^txs\/[a-f0-9]{64}(?:\/utxos)?$/,
];
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(body));
}

/** Decode the proxied path, or return null for anything with dot or empty segments. */
function proxyPath(url) {
  let rest;
  try {
    rest = decodeURIComponent(url.pathname.slice(PROXY_PREFIX.length));
  } catch {
    return null;
  }
  if (rest === "" || rest.includes("\\") || rest.includes("\0")) return null;
  if (rest.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return rest;
}

async function proxy(req, res, url) {
  if (projectId === "") {
    sendJson(res, 503, { error: "BLOCKFROST_PROJECT_ID is not set on the demo server." });
    return;
  }
  const rest = proxyPath(url);
  if (rest === null) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  if (rest === SUBMIT_PATH) {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed." }, { allow: "POST" });
      return;
    }
  } else if (READ_PATHS.some((pattern) => pattern.test(rest))) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed." }, { allow: "GET, HEAD" });
      return;
    }
  } else {
    sendJson(res, 404, { error: "Not found." });
    return;
  }

  const declared = Number(req.headers["content-length"] ?? "0");
  if (req.method === "POST" && Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    sendJson(res, 413, { error: "Request body too large." }, { connection: "close" });
    return;
  }

  let body;
  if (req.method === "POST") {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.resume();
        sendJson(res, 413, { error: "Request body too large." }, { connection: "close" });
        return;
      }
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks);
  }

  const target = `${upstream}/${rest}${rest === SUBMIT_PATH ? "" : url.search}`;

  try {
    const headers = { project_id: projectId, accept: "application/json" };
    if (body !== undefined) {
      headers["content-type"] = req.headers["content-type"] ?? "application/json";
    }
    const response = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: "error",
    });
    const payload = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, {
      "content-type": response.headers.get("content-type") ?? "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : payload);
  } catch {
    sendJson(res, 502, { error: "Blockfrost request failed." });
  }
}

function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed." }, { allow: "GET, HEAD" });
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendJson(res, 400, { error: "Bad request path." });
    return;
  }

  let file = resolve(dist, normalize(`.${pathname === "/" ? "/index.html" : pathname}`));
  if (file !== dist && !file.startsWith(dist + sep)) {
    sendJson(res, 403, { error: "Forbidden." });
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    // A missing asset (a path with an extension) is a real 404. Anything else
    // is a client-side route, which gets the single-page app's index.html.
    if (extname(pathname) !== "" && !pathname.endsWith(".html")) {
      sendJson(res, 404, { error: "Not found." });
      return;
    }
    file = join(dist, "index.html");
  }

  const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    "content-type": type,
    "cache-control": file.endsWith("index.html") ? "no-store" : "public, max-age=300",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

const server = createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  } catch {
    sendJson(res, 400, { error: "Bad request." });
    return;
  }
  if (url.pathname === "/api/blockfrost" || url.pathname.startsWith(PROXY_PREFIX)) {
    if (url.pathname === "/api/blockfrost") {
      url.pathname = PROXY_PREFIX;
    }
    void proxy(req, res, url);
    return;
  }
  serveStatic(req, res, url);
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Latch demo: http://localhost:${port}`);
  console.log(
    projectId === ""
      ? "BLOCKFROST_PROJECT_ID is not set: /api/blockfrost/* returns 503."
      : `Blockfrost proxy: /api/blockfrost/* -> ${upstream} (key held on the server)`,
  );
});
