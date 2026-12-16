// viewer.ts: a tiny local web server so you can watch the map grow.
//
// It is not part of MCP; it just runs inside the same process. It reads the
// same JSON file the tools write, and pushes a "changed" event to the browser
// (Server-Sent Events) whenever that file changes. Because it watches the file,
// it also picks up changes made by another MCP server process (e.g. Gemini CLI's
// copy while Claude Desktop's copy owns the port).

import { createServer } from "node:http";
import { readFileSync, watch, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as store from "./store.js";

const PORT = Number(process.env.MINDMAP_PORT ?? 4747);
export const VIEWER_URL = `http://localhost:${PORT}`;

// dist/src/viewer.js -> ../../public/index.html
const PAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "index.html");

export function startViewer() {
  const clients = new Set<import("node:http").ServerResponse>();

  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", VIEWER_URL);
    try {
      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(PAGE));
      } else if (url.pathname === "/api/maps") {
        json(res, store.listMaps());
      } else if (url.pathname.startsWith("/api/maps/")) {
        json(res, store.getMap(decodeURIComponent(url.pathname.slice("/api/maps/".length))));
      } else if (url.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write("retry: 2000\n\n");
        clients.add(res);
        req.on("close", () => clients.delete(res));
      } else {
        res.writeHead(404).end("not found");
      }
    } catch (err) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String((err as Error).message) }));
    }
  });

  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      // Another copy of this server (e.g. from a second AI app) already serves the viewer.
      console.error(`Viewer port ${PORT} in use; assuming another mindmap server is serving ${VIEWER_URL}`);
    } else {
      console.error("Viewer error:", err);
    }
  });

  httpServer.listen(PORT, "127.0.0.1", () => {
    console.error(`Mind map viewer: ${VIEWER_URL}`);
    // Watch the folder rather than the file: saves replace the file via rename.
    const dir = dirname(store.DB_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    let timer: NodeJS.Timeout | undefined;
    watch(dir, () => {
      clearTimeout(timer);
      timer = setTimeout(() => clients.forEach((c) => c.write("data: changed\n\n")), 100);
    });
  });
}

function json(res: import("node:http").ServerResponse, body: unknown) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
