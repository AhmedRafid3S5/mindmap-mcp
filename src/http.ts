#!/usr/bin/env node
// http.ts: the same MCP server, over HTTP instead of stdio.
//
// Claude Code / Claude Desktop launch src/index.ts themselves and talk over
// stdin/stdout. Claude in the browser (claude.ai custom connectors) can't do
// that: it calls the server from Anthropic's cloud, so the server has to be a
// public HTTPS URL that speaks MCP's "Streamable HTTP" transport. This file is
// that server. Put it behind a tunnel or a host that gives you HTTPS on port
// 443 (see README, "Claude in the browser"), and add <url>/mcp as a connector.
//
// Routes:
//   POST /mcp          MCP endpoint (needs the API key)
//   GET  /health       "ok", for uptime checks (no key)
//   /, /api/...        the live viewer (needs the API key; open /?key=... once)
//
// The key can be sent as "Authorization: Bearer <key>" or as "?key=<key>" in
// the URL, so the connector works whether or not you can set request headers.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual, createHash, webcrypto } from "node:crypto";

// Node 18 has no global `crypto`, which the MCP SDK's HTTP transport uses.
if (!(globalThis as { crypto?: unknown }).crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as store from "./store.js";
import { createMcpServer } from "./server.js";
import { handleViewerRequest, startViewer, VIEWER_URL } from "./viewer.js";

const PORT = Number(process.env.PORT ?? 8000);
const HOST = process.env.HOST ?? "0.0.0.0";
const API_KEY = process.env.MCP_API_KEY ?? "";
const NO_AUTH = process.env.MINDMAP_NO_AUTH === "1";
const COOKIE = "mindmap_key";

if (!API_KEY && !NO_AUTH) {
  console.error(
    "MCP_API_KEY is not set. Anyone who finds a public URL could call your tools, so the HTTP server\n" +
      "refuses to start without one. Make one with:  openssl rand -hex 24\n" +
      "then run:  MCP_API_KEY=<that key> npm run start:http\n" +
      "(Set MINDMAP_NO_AUTH=1 to skip this, only for local testing.)"
  );
  process.exit(1);
}

// Compare hashes so the comparison takes the same time whatever the input.
const digest = (s: string) => createHash("sha256").update(s).digest();
const keyMatches = (given: string | undefined | null) =>
  NO_AUTH || (!!given && timingSafeEqual(digest(given), digest(API_KEY)));

function cookieKey(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
}

function bearerKey(req: IncomingMessage): string | undefined {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
  return m?.[1].trim();
}

function unauthorized(res: ServerResponse) {
  res.writeHead(401, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "unauthorized" }));
}

// Stateless mode: every request gets a fresh server + transport. The data lives
// in the JSON file, so nothing is lost between requests, and it keeps working
// when a host restarts or runs several copies.
async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") {
    // No server-initiated streams or sessions in stateless mode.
    res.writeHead(405, { allow: "POST", "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }));
    return;
  }
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      if (!keyMatches(bearerKey(req) ?? url.searchParams.get("key"))) return unauthorized(res);
      await handleMcp(req, res);
      return;
    }

    // The viewer. Opening /?key=<key> once stores the key in a cookie, so the
    // page's own requests (/api/...) are let in without it.
    const queryKey = url.searchParams.get("key");
    if (!keyMatches(cookieKey(req) ?? bearerKey(req) ?? queryKey)) {
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
      res.end("Unauthorized. Open this page once as /?key=<your MCP_API_KEY>.");
      return;
    }
    if (queryKey && !NO_AUTH) {
      const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
      res.setHeader(
        "set-cookie",
        `${COOKIE}=${encodeURIComponent(queryKey)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`
      );
    }
    if (!handleViewerRequest(req, res)) res.writeHead(404).end("not found");
  } catch (err) {
    console.error("Request failed:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
    }
  }
});

httpServer.listen(PORT, HOST, () => {
  console.error(`mindmap MCP server (HTTP) on http://${HOST}:${PORT}/mcp. Data file: ${store.DB_FILE}`);
  console.error(`Viewer on this port too: http://localhost:${PORT}/?key=...  (links in tool results use ${VIEWER_URL})`);
  // Running on your own machine (e.g. behind a tunnel)? Then also serve the viewer on
  // localhost:4747 like the stdio server does, so the links the tools hand out work.
  if (!process.env.MINDMAP_PUBLIC_URL) startViewer();
  if (NO_AUTH) console.error("WARNING: MINDMAP_NO_AUTH=1, anyone who can reach this port can use it.");
});
