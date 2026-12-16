# mindmap-mcp

An MCP server that turns an AI conversation into a growing tree. Every time you ask
"wait, what does *X* mean?" about an earlier answer, the AI records it as a child node
under the answer *X* came from. A small browser page shows the tree live.

Works with any MCP client. Tested setup notes below for **Claude Desktop**, **Claude Code**
and **Gemini CLI**.

---

## How MCP works (the 2-minute version)

```
 ┌──────────────┐  launches + talks JSON-RPC  ┌──────────────────┐      ┌──────────────┐
 │ Claude / Gem │ ──── over stdin/stdout ───▶ │  this server     │ ───▶ │ maps.json    │
 │ (MCP client) │ ◀─── tool results ───────── │  (src/index.ts)  │      └──────┬───────┘
 └──────────────┘                             │  + viewer :4747  │ ◀───── watches ┘
                                              └──────────────────┘
```

1. The AI app (the **client**) starts this program as a child process.
2. It asks "what can you do?" The server answers with a list of **tools**, each with a
   name, a description and a JSON schema for its inputs.
3. The model reads those descriptions and **decides by itself** when to call a tool.
   That's why the descriptions in `src/index.ts` are written like instructions.
4. The client sends the arguments, the server runs the handler, and returns text.

An MCP server can offer three kinds of things, and this one uses all three:

| Kind | Who uses it | Here |
|---|---|---|
| **Tools** | the model calls them | `start_map`, `add_followup`, `add_followups`, `split_node`, `update_code`, `get_map`, `list_maps`, `update_node`, `delete_node` |
| **Prompts** | *you* pick them from a menu | `mindmap_mode`: tells the AI to log the conversation as it goes |
| **Resources** | the client attaches them as context | `mindmap://maps/{id}`: a whole map as JSON |

One rule to remember: **stdout belongs to the protocol.** A stray `console.log` breaks the
connection. Log with `console.error`.

## Files

| File | What it does |
|---|---|
| `src/store.ts` | Data model (maps and nodes) and the JSON file they're saved in |
| `src/index.ts` | The MCP server: tools, prompt, resource. **Start reading here.** |
| `src/viewer.ts` | Tiny HTTP server for the live view (not part of MCP) |
| `public/index.html` | The mind map page: branching tree drawn in SVG, plus a markdown renderer and code highlighter for answers (no dependencies). See [The viewer](#the-viewer) |
| `scripts/demo.ts` | A minimal MCP *client* that calls the tools, the same way Claude or Gemini would |

Data lives in `~/.mindmap-mcp/maps.json` (override with `MINDMAP_FILE`). The viewer runs on
`http://localhost:4747` (override with `MINDMAP_PORT`).

## Run it

Needs Node.js 20 or newer.

```bash
npm install
npm run build
DEMO_KEEP_OPEN=1 npm run demo   # builds a sample map; open http://localhost:4747 while it runs
```

To poke at the server by hand, the official MCP Inspector gives you a UI for every tool:

```bash
npm run inspect
```

## Connect it to an AI

In each config below, replace `/ABSOLUTE/PATH/TO` with where you put this folder.
On Windows use a path like `C:\\Users\\you\\mindmap-mcp\\dist\\src\\index.js` (double backslashes in JSON).

### Claude Desktop

Settings → Developer → Edit Config opens `claude_desktop_config.json`. Add:

```json
{
  "mcpServers": {
    "mindmap": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/mindmap-mcp/dist/src/index.js"]
    }
  }
}
```

Restart Claude Desktop. The `mindmap_mode` prompt shows up in the **+** menu of the chat box.

### Claude Code

```bash
claude mcp add mindmap -- node /ABSOLUTE/PATH/TO/mindmap-mcp/dist/src/index.js
```

### Gemini CLI

Add the same block to `~/.gemini/settings.json` (or `.gemini/settings.json` in a project):

```json
{
  "mcpServers": {
    "mindmap": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/mindmap-mcp/dist/src/index.js"]
    }
  }
}
```

Run `/mcp` inside Gemini CLI to check it's connected. The prompt is available as the
`/mindmap_mode` slash command.

Both apps can be connected at once: they share `maps.json`, and whichever starts first serves
the viewer, which picks up changes from both.

## Using it

1. Start a chat and run the **mindmap_mode** prompt (optionally with your first question).
2. Ask your question. The AI answers and calls `start_map`.
3. Open the link it gives you (`http://localhost:4747`).
4. Ask about anything you don't get, e.g. *"what's a tokenizer?"* A child node appears under
   the answer that mentioned it, and the term gets highlighted in that answer.
5. Ask about several things in one message (*"what are X and Y?"*) and the AI calls
   `add_followups`: each idea gets its own node, joined by a dotted line.
6. Circle back whenever you like (*"back to the first answer, what's self-attention?"*); it
   attaches to the original node, not the latest one.
7. Ask it to change code it showed earlier (*"make that function retry on timeouts"*). Your request
   becomes a follow-up as usual, and the AI calls `update_code` on the node that shows the code (often
   the central one): the node now shows the new code, and every earlier version is kept.

## The viewer

- **Click** a node to read its answer. Answers are rendered as markdown: headings, lists, tables,
  quotes, and code blocks in a dark box with syntax colors, line numbers and a **Copy** button.
  Words that led to a follow-up are highlighted; click one to jump to that follow-up.
- **Right-click** a node for a menu: *Show in conversation*, *Open answer*, *Center on map*,
  *Hide/Show its follow-ups*, and copy actions. *Copy a follow-up starter* puts
  `About "X" (mind map node …):` on your clipboard, so your next question in the chat lands under X.
- **Code that changed** gets a version bar on its code block: **‹ ›** step through versions, the
  list jumps straight to any one (each is labelled with what changed), and **Changes** shows that
  version as a diff against the one before it (green added, red removed). A note under the bar says
  when the version was made and links to the follow-up that asked for it. The node itself carries a
  small `</> v3` tag on the map, which bounces when a new version arrives. That follow-up's own
  answer lists *Changed the code in: </> X · v3*; click it to open the code at that version.
- **Conversation** (top left) opens the whole exchange as a chat, oldest first. *Show in conversation*
  scrolls it to the message that created a node and flashes it. The viewer can't scroll the chat
  inside Claude or Gemini itself: those apps give other programs no way to do that.
- **Drag the inner edge** of the answer panel or the conversation to make it wider or narrower.
  The width is remembered; double-click the edge to go back to the default.
- **Fit to screen** only moves the camera: it zooms and pans so every node that's shown fits the window.
- **Expand all / Collapse all** changes *which* nodes are shown. When some branches are folded it
  reads *Expand all · N hidden* and opens them all; otherwise it reads *Collapse all* and folds the
  map down to its first level. To fold just one branch, hover a node and click the **−** on its edge.
- **Solid lines** link a node to the answer it came from. **Dotted lines** join nodes that were asked
  about in the same message. Maps made before this existed get dotted lines too, wherever several
  nodes carry the exact same question. To split an old node that covered several ideas into one node
  per idea, ask the AI to use `split_node` on it.

## Known limits (and what's next)

- The model *chooses* whether to call the tools. With `mindmap_mode` on it's reliable, but it can
  occasionally skip one or pick the wrong parent. You can tell it "that should go under X" and it
  will fix it with `update_node` / `delete_node` + `add_followup`.
- The answer text is whatever the model passes in, so very long answers may be shortened by it.
- Step 3 of the plan (a built-in chat with real highlight-to-ask) removes both limits, because
  the app itself will create the nodes.
