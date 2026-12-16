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

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as store from "./store.js";
import { startViewer, VIEWER_URL } from "./viewer.js";

const server = new McpServer({ name: "mindmap", version: "0.1.0" });

// Small helper: tool results are a list of content blocks; we only need text.
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

// ---------------------------------------------------------------------------
// TOOLS: functions the model can call.
// The descriptions matter a lot: they are the only thing that tells the model
// WHEN to call a tool. Write them like instructions to a colleague.
// ---------------------------------------------------------------------------

server.registerTool(
  "start_map",
  {
    title: "Start a mind map",
    description:
      "Start a new mind map for a conversation topic. Call this after answering the user's first " +
      "substantial question on a new topic. Pass the user's question and your full answer. " +
      "Returns the map_id and the root node_id; use the node_id as parent_id for follow-ups.",
    inputSchema: {
      title: z.string().describe("Short title for the topic, e.g. 'How transformers work'"),
      question: z.string().describe("The user's question, as they asked it"),
      answer: z.string().describe("Your full answer to that question (markdown is fine)"),
      model: z.string().optional().describe("Which AI is answering, e.g. 'claude' or 'gemini'"),
    },
  },
  async ({ title, question, answer, model }) => {
    const { map, root } = store.startMap({ title, question, answer, model });
    return text(
      `Started map "${map.title}". map_id: ${map.id}, root node_id: ${root.id}. ` +
        `Live view: ${VIEWER_URL}/#${map.id}`
    );
  }
);

server.registerTool(
  "add_followup",
  {
    title: "Add a follow-up node",
    description:
      "Record a follow-up question as a child node. Call this every time the user asks about a term, " +
      "concept or passage from an earlier answer (e.g. 'what does X mean?'). If one message asks about " +
      "SEVERAL separate ideas, call add_followups instead, so each idea gets its own node. parent_id is the node whose " +
      "answer contained that term, which is not always the latest node: if the user circles back to an " +
      "older answer, attach to that older node. Pass your full answer to the follow-up.",
    inputSchema: {
      parent_id: z.string().describe("node_id of the answer the term came from"),
      term: z.string().describe("The term or concept being explained, as a short label"),
      question: z.string().describe("The user's follow-up question"),
      answer: z.string().describe("Your full answer to the follow-up"),
      source_quote: z
        .string()
        .optional()
        .describe("The exact words from the parent answer the user was asking about, if known"),
      model: z.string().optional().describe("Which AI is answering, e.g. 'claude' or 'gemini'"),
    },
  },
  async ({ parent_id, term, question, answer, source_quote, model }) => {
    const node = store.addFollowup({
      parentId: parent_id,
      term,
      question,
      answer,
      sourceQuote: source_quote,
      model,
    });
    return text(`Added "${node.term}" (node_id: ${node.id}) under ${parent_id}.`);
  }
);

server.registerTool(
  "add_followups",
  {
    title: "Add several follow-ups asked in one message",
    description:
      "Use this instead of add_followup when ONE user message asks about two or more separate ideas " +
      "(e.g. 'what are X and Y, and how does Z work?'). Split the message into one item per idea, answer " +
      "each idea in its own item, and pass them all in a single call: each becomes its own node, and the " +
      "viewer links them with a dotted line to show they were asked together. Items usually share a " +
      "parent_id, but each may attach to whichever earlier answer its idea came from.",
    inputSchema: {
      prompt: z.string().describe("The user's whole message, as they wrote it"),
      items: z
        .array(
          z.object({
            parent_id: z.string().describe("node_id of the answer this idea came from"),
            term: z.string().describe("Short label for this one idea"),
            question: z.string().describe("The part of the message about this idea, as a question"),
            answer: z.string().describe("Your full answer about this idea only"),
            source_quote: z.string().optional().describe("Exact words from the parent answer, if known"),
          })
        )
        .min(1)
        .describe("One entry per separate idea, in the order the user asked them"),
      model: z.string().optional().describe("Which AI is answering, e.g. 'claude' or 'gemini'"),
    },
  },
  async ({ prompt, items, model }) => {
    const nodes = store.addFollowups({
      prompt,
      model,
      items: items.map((i) => ({
        parentId: i.parent_id,
        term: i.term,
        question: i.question,
        answer: i.answer,
        sourceQuote: i.source_quote,
      })),
    });
    return text(
      `Added ${nodes.length} node(s): ` + nodes.map((n) => `"${n.term}" (node_id: ${n.id}) under ${n.parentId}`).join("; ")
    );
  }
);

server.registerTool(
  "split_node",
  {
    title: "Split a node that covers several ideas",
    description:
      "Split an existing node whose question asked about several separate ideas into one node per idea " +
      "(for maps made before add_followups existed, or when the user asks). The node keeps the first part " +
      "and its id; the other parts become siblings, and all are marked as asked together. Use child_ids to " +
      "move the node's existing follow-ups under the part they belong to.",
    inputSchema: {
      node_id: z.string(),
      parts: z
        .array(
          z.object({
            term: z.string(),
            question: z.string(),
            answer: z.string().describe("The answer for this idea only"),
            source_quote: z.string().optional(),
            child_ids: z.array(z.string()).optional().describe("Children of node_id that belong under this part"),
          })
        )
        .min(2),
    },
  },
  async ({ node_id, parts }) => {
    const nodes = store.splitNode({
      nodeId: node_id,
      parts: parts.map((p) => ({
        term: p.term,
        question: p.question,
        answer: p.answer,
        sourceQuote: p.source_quote,
        childIds: p.child_ids,
      })),
    });
    return text(`Split into ${nodes.length} nodes: ` + nodes.map((n) => `"${n.term}" (node_id: ${n.id})`).join(", "));
  }
);

server.registerTool(
  "get_map",
  {
    title: "Show a map's outline",
    description:
      "Get the tree outline of a map with every node_id. Call this when you need to find which node " +
      "a follow-up belongs under, or when the user asks to see the map.",
    inputSchema: { map_id: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ map_id }) => text(store.outline(map_id))
);

server.registerTool(
  "list_maps",
  {
    title: "List maps",
    description: "List all mind maps, most recently updated first.",
    annotations: { readOnlyHint: true },
  },
  async () => {
    const maps = store.listMaps();
    if (maps.length === 0) return text("No maps yet.");
    return text(maps.map((m) => `- ${m.title} (map_id: ${m.id}, updated ${m.updatedAt})`).join("\n"));
  }
);

server.registerTool(
  "update_node",
  {
    title: "Edit a node",
    description: "Change a node's label or replace its answer, e.g. when the user asks to correct or shorten it.",
    inputSchema: {
      node_id: z.string(),
      term: z.string().optional(),
      answer: z.string().optional(),
    },
  },
  async ({ node_id, term, answer }) => {
    const node = store.updateNode({ nodeId: node_id, term, answer });
    return text(`Updated "${node.term}" (node_id: ${node.id}).`);
  }
);

server.registerTool(
  "update_code",
  {
    title: "Update code shown in a node",
    description:
      "Call this every time you change code that an earlier answer in the map shows (most often the root " +
      "node's): a fix, a refactor, a new feature the user asked for. Pass the COMPLETE new code, not a diff. " +
      "The node's answer is updated to show it, and the previous version is kept, so the user can step back " +
      "through every version in the viewer. Record the exchange as usual too: call add_followup for the " +
      "user's request first, then pass its node_id as from_node_id so the version links to where it was asked.",
    inputSchema: {
      node_id: z.string().describe("node_id of the answer whose code you changed (usually the root)"),
      code: z.string().describe("The complete new version of that code"),
      note: z.string().optional().describe("What changed, in a few words, e.g. 'retry on timeout'"),
      from_node_id: z.string().optional().describe("node_id of the follow-up where the change was asked for"),
      block: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          "Which code block of that answer, counting from 1, if it has several. Leave out to pick the block most " +
            "like the new code. One more than the number of blocks adds a new block."
        ),
      language: z.string().optional().describe("Language of the code, e.g. 'python', if the block doesn't say"),
      model: z.string().optional().describe("Which AI made the change, e.g. 'claude' or 'gemini'"),
    },
  },
  async ({ node_id, code, note, from_node_id, block, language, model }) => {
    const r = store.updateCode({ nodeId: node_id, code, note, fromNodeId: from_node_id, block, lang: language, model });
    if (r.unchanged) return text(`Code block ${r.block} of "${r.node.term}" already shows this code (v${r.version}); nothing saved.`);
    return text(`Updated code block ${r.block} of "${r.node.term}" (node_id: ${r.node.id}) to v${r.version}.`);
  }
);

server.registerTool(
  "delete_node",
  {
    title: "Delete a node",
    description:
      "Delete a node and all its children. Deleting a root node deletes the whole map. Only call this when the user asks.",
    inputSchema: { node_id: z.string() },
    annotations: { destructiveHint: true },
  },
  async ({ node_id }) => text(`Deleted ${store.deleteNode(node_id)} node(s).`)
);

// ---------------------------------------------------------------------------
// PROMPTS: reusable instructions the USER picks (shown as a slash command in
// Gemini CLI, and in the "+" / attachments menu in Claude Desktop).
// This one switches the model into "always log to the mind map" mode.
// ---------------------------------------------------------------------------

server.registerPrompt(
  "mindmap_mode",
  {
    title: "Mind map mode",
    description: "Ask the AI to record this conversation as a mind map as it goes",
    argsSchema: { topic: z.string().optional().describe("Optional topic to start with") },
  },
  ({ topic }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            "For the rest of this conversation, keep a mind map of it using the mindmap tools.\n" +
            "- After you answer my first question on a topic, call start_map with my question and your full answer.\n" +
            "- Whenever I ask about a term or passage from an earlier answer, answer it, then call add_followup " +
            "with parent_id set to the node whose answer contained that term (it may be an older one), " +
            "and source_quote set to the exact words I asked about.\n" +
            "- If one message of mine asks about several separate ideas, call add_followups once with one item " +
            "per idea (each with its own answer) instead of putting them all in one node.\n" +
            "- When you change code shown in an earlier answer (often the first one), record my request with " +
            "add_followup as usual, then call update_code on the node that shows the code, with the complete " +
            "new code, a short note and from_node_id set to that follow-up. The map keeps every version.\n" +
            "- Use markdown in answers: fenced code blocks with a language (```python), and real markdown tables.\n" +
            "- Don't mention the tool calls unless I ask; just keep answering normally.\n" +
            `- Tell me the live view link (${VIEWER_URL}) once, after the map is created.` +
            (topic ? `\n\nMy first question: ${topic}` : ""),
        },
      },
    ],
  })
);

// ---------------------------------------------------------------------------
// RESOURCES: read-only data the client can attach as context, addressed by URI.
// ---------------------------------------------------------------------------

server.registerResource(
  "map",
  new ResourceTemplate("mindmap://maps/{mapId}", {
    list: async () => ({
      resources: store.listMaps().map((m) => ({ uri: `mindmap://maps/${m.id}`, name: m.title })),
    }),
  }),
  { title: "Mind map", description: "A whole mind map as JSON", mimeType: "application/json" },
  async (uri, { mapId }) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(store.getMap(String(mapId)), null, 2) }],
  })
);

// ---------------------------------------------------------------------------
// Start up: connect over stdio, and start the browser viewer next to it.
// ---------------------------------------------------------------------------

await server.connect(new StdioServerTransport());
console.error(`mindmap MCP server running. Data file: ${store.DB_FILE}`);
startViewer();
