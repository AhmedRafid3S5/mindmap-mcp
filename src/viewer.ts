// viewer.ts: a tiny local web server so you can watch the map grow.
//
// It is not part of MCP; it just runs inside the same process. It reads the
// same JSON file the tools write, and pushes a "changed" event to the browser
// (Server-Sent Events) whenever that file changes. Because it watches the file,
// it also picks up changes made by another MCP server process (e.g. Gemini CLI's
// copy while Claude Desktop's copy owns the port).
//
// handleViewerRequest() is exported so the HTTP entry point (src/http.ts) can
// also serve the viewer on its own public port.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, watch, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as store from "./store.js";

const PORT = Number(process.env.MINDMAP_PORT ?? 4747);
// The link the tools hand out. Set MINDMAP_PUBLIC_URL when the server runs
// somewhere other than your own machine (see README, "Claude in the browser").
export const VIEWER_URL = (process.env.MINDMAP_PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, "");

// dist/src/viewer.js -> ../../public/index.html
const PAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "index.html");

// Browsers listening for "changed" events, shared by every server that serves the viewer.
const clients = new Set<ServerResponse>();
let watching = false;

/** Watch the data folder once and tell every open viewer when it changes. */
function watchStore() {
  if (watching) return;
  watching = true;
  // Watch the folder rather than the file: saves replace the file via rename.
  const dir = dirname(store.DB_FILE);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  let timer: NodeJS.Timeout | undefined;
  watch(dir, () => {
    clearTimeout(timer);
    timer = setTimeout(() => clients.forEach((c) => c.write("data: changed\n\n")), 100);
  });
}

/** Serve one viewer request. Returns false if the path isn't a viewer path. */
export function handleViewerRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(PAGE));
    } else if (url.pathname === "/api/maps") {
      json(res, store.listMaps());
    } else if (url.pathname.startsWith("/api/maps/")) {
      json(res, store.getMap(decodeURIComponent(url.pathname.slice("/api/maps/".length))));
    } else if (url.pathname === "/api/events") {
      watchStore();
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write("retry: 2000\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
    } else {
      return false;
    }
  } catch (err) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String((err as Error).message) }));
  }
  return true;
}

export function startViewer() {
  const httpServer = createServer((req, res) => {
    if (!handleViewerRequest(req, res)) res.writeHead(404).end("not found");
  });

  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      // Another copy of this server (e.g. from a second AI app) already serves the viewer.
      console.error(`Viewer port ${PORT} in use; assuming another mindmap server is serving http://localhost:${PORT}`);
    } else {
      console.error("Viewer error:", err);
    }
  });

  httpServer.listen(PORT, "127.0.0.1", () => {
    console.error(`Mind map viewer: http://localhost:${PORT}`);
    watchStore();
  });
}

function json(res: ServerResponse, body: unknown) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
