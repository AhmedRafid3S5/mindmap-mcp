// demo.ts: talk to the server the same way Claude Desktop or Gemini CLI would.
// Run with: npm run build && npm run demo
// Then open http://localhost:4747 while it runs to watch the nodes appear.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "demo-client", version: "0.1.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["dist/src/index.js"],
    env: process.env as Record<string, string>,
    stderr: "inherit",
  })
);

const { tools } = await client.listTools();
console.log("Tools the server offers:", tools.map((t) => t.name).join(", "));

const call = async (name: string, args: Record<string, unknown>) => {
  const res = await client.callTool({ name, arguments: args });
  const out = (res.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
  console.log(`\n> ${name}\n${out}`);
  return out;
};
const pause = () => new Promise((r) => setTimeout(r, Number(process.env.DEMO_PAUSE ?? 1500)));

const started = await call("start_map", {
  title: "How large language models work",
  question: "How does an LLM generate text?",
  answer:
    "An LLM splits text into **tokens**, turns each token into an embedding, and passes them through " +
    "a stack of transformer layers. Each layer uses self-attention to mix information between tokens. " +
    "At the end it predicts a probability for every possible next token and samples one.",
  model: "claude",
});
const rootId = started.match(/root node_id: (\w+)/)![1];
await pause();

const tok = await call("add_followup", {
  parent_id: rootId,
  term: "Tokens",
  question: "What is a token exactly?",
  answer: "A token is a chunk of text, often a word piece. A tokenizer such as **BPE** splits 'unbelievable' into 'un', 'believ', 'able'.",
  source_quote: "tokens",
  model: "claude",
});
const tokId = tok.match(/node_id: (\w+)/)![1];
await pause();

await call("add_followup", {
  parent_id: tokId,
  term: "BPE",
  question: "What's BPE?",
  answer: "Byte Pair Encoding: start from single bytes and repeatedly merge the most frequent adjacent pair into a new token.",
  source_quote: "BPE",
  model: "gemini",
});
await pause();

// The user circles back to the ORIGINAL answer, so this attaches to the root.
await call("add_followup", {
  parent_id: rootId,
  term: "Self-attention",
  question: "Going back: what does self-attention do?",
  answer: "Each token scores how relevant every other token is to it, then takes a weighted mix of their values.",
  source_quote: "self-attention",
  model: "claude",
});

await pause();

// One message that asks about TWO separate ideas: each becomes its own node,
// and the viewer joins them with a dotted line ("asked in the same message").
const pair = await call("add_followups", {
  prompt: "What's an embedding, and how does sampling pick the next token?",
  model: "claude",
  items: [
    {
      parent_id: rootId,
      term: "Embeddings",
      question: "What's an embedding?",
      source_quote: "embedding",
      answer:
        "A vector of numbers that stands for a token. Similar tokens get nearby vectors.\n\n" +
        "| Token | Vector (first 3 dims) |\n|---|---|\n| `cat` | 0.21, -0.40, 0.88 |\n| `dog` | 0.19, -0.35, 0.91 |",
    },
    {
      parent_id: rootId,
      term: "Sampling",
      question: "How does sampling pick the next token?",
      source_quote: "samples one",
      answer:
        "Turn the scores into probabilities with softmax, then draw one at random:\n\n" +
        "```python\nprobs = softmax(logits / temperature)\nnext_id = random.choices(range(len(probs)), probs)[0]\n```",
    },
  ],
});

await pause();

// The user asks to change the code in the Sampling answer. The request is recorded
// as a follow-up as usual, and update_code puts the new code into the Sampling node
// while keeping the old version, so the viewer can step between them.
const samplingId = pair.match(/"Sampling" \(node_id: (\w+)\)/)![1];
const topk = await call("add_followup", {
  parent_id: samplingId,
  term: "Top-k sampling",
  question: "Can you change that code to only sample from the 5 likeliest tokens?",
  answer: "Sure: keep the k highest scores, renormalise, and sample from those. I updated the code in the Sampling answer.",
  source_quote: "draw one at random",
  model: "claude",
});
await call("update_code", {
  node_id: samplingId,
  from_node_id: topk.match(/node_id: (\w+)/)![1],
  note: "sample from the top 5 only",
  code:
    "k = 5\n" +
    "top = sorted(range(len(logits)), key=lambda i: logits[i], reverse=True)[:k]\n" +
    "probs = softmax([logits[i] / temperature for i in top])\n" +
    "next_id = random.choices(top, probs)[0]",
  model: "claude",
});

const mapId = started.match(/map_id: (\w+)/)![1];
await call("get_map", { map_id: mapId });

const { prompts } = await client.listPrompts();
console.log("\nPrompts:", prompts.map((p) => p.name).join(", "));
const { resources } = await client.listResources();
console.log("Resources:", resources.map((r) => r.uri).join(", "));

if (process.env.DEMO_KEEP_OPEN) {
  console.log("\nViewer still running at http://localhost:4747. Press Ctrl+C to stop.");
} else {
  await client.close();
}
