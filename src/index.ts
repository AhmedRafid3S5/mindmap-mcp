#!/usr/bin/env node
// index.ts: the MCP server.
//
// How MCP works, in one paragraph:
// An AI app (Claude Desktop, Gemini CLI, ...) is the "client". It launches this
// program as a child process and talks to it over stdin/stdout using JSON-RPC
// messages. On start-up the client asks "what tools do you have?" and we answer
// with each tool's name, description and input schema. The model reads those
// descriptions and decides on its own when to call a tool. When it does, the
// client sends us the arguments, we run the handler below and send back a result.
//
// IMPORTANT: stdout belongs to the protocol. Never console.log() here, or you
// will corrupt the JSON-RPC stream. Use console.error() for logs.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as store from "./store.js";
import { startViewer } from "./viewer.js";
import { createMcpServer } from "./server.js";

// The tools, prompt and resource are defined in server.ts (shared with the
// HTTP entry point, src/http.ts, which Claude in the browser connects to).
const server = createMcpServer();

// ---------------------------------------------------------------------------
// Start up: connect over stdio, and start the browser viewer next to it.
// ---------------------------------------------------------------------------

await server.connect(new StdioServerTransport());
console.error(`mindmap MCP server running. Data file: ${store.DB_FILE}`);
startViewer();
