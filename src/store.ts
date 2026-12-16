// store.ts: the data model and its storage.
//
// A "map" is one tree that starts from one question you asked the AI.
// Every node is a question + the AI's answer. A child node is a follow-up
// about a term (or passage) you didn't understand in its parent's answer.
//
// Everything is kept in a single JSON file so that several MCP server
// processes (for example Claude Desktop AND Gemini CLI running at the same
// time) can share the same maps. We re-read the file before every change,
// which keeps things simple and is plenty fast for a personal tool.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export interface MindNode {
  id: string;
  mapId: string;
  parentId: string | null; // null for the root node
  term: string;            // short label: the concept/term this node explains
  question: string;        // what the user asked
  answer: string;          // what the AI answered
  sourceQuote?: string;    // the exact text in the parent answer that prompted this follow-up
  model?: string;          // which AI answered (e.g. "claude", "gemini")
  // Set when one user message asked about several separate ideas: every node
  // created from that one message shares the same groupId, and groupPrompt
  // holds the whole message as the user wrote it. Older nodes have neither.
  groupId?: string;
  groupPrompt?: string;
  // Code blocks in this node's answer that the AI has changed since (see updateCode).
  // The answer always shows the latest version; every earlier one is kept here.
  codeHistory?: CodeTrack[];
  createdAt: string;
}

/** One code block of an answer, followed across its changes. */
export interface CodeTrack {
  id: string;
  lang?: string;
  versions: CodeVersion[]; // oldest first; the last one is what the answer shows
}

export interface CodeVersion {
  code: string;
  note?: string;       // what changed, in a few words
  fromNodeId?: string; // the follow-up where the change was asked for, if any
  model?: string;
  at: string;
}

export interface MindMap {
  id: string;
  title: string;
  rootId: string;
  createdAt: string;
  updatedAt: string;
}

interface Db {
  maps: MindMap[];
  nodes: MindNode[];
}

export const DB_FILE =
  process.env.MINDMAP_FILE ?? join(homedir(), ".mindmap-mcp", "maps.json");

function load(): Db {
  if (!existsSync(DB_FILE)) return { maps: [], nodes: [] };
  return JSON.parse(readFileSync(DB_FILE, "utf8")) as Db;
}

function save(db: Db): void {
  mkdirSync(dirname(DB_FILE), { recursive: true });
  // Write to a temp file then rename, so a reader never sees half a file.
  const tmp = DB_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(db, null, 2));
  renameSync(tmp, DB_FILE);
}

const shortId = () => randomUUID().slice(0, 8);
const now = () => new Date().toISOString();

export function listMaps(): MindMap[] {
  return load().maps.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getMap(mapId: string): { map: MindMap; nodes: MindNode[] } {
  const db = load();
  const map = db.maps.find((m) => m.id === mapId);
  if (!map) throw new Error(`No map with id "${mapId}". Call list_maps to see existing maps.`);
  return { map, nodes: db.nodes.filter((n) => n.mapId === mapId) };
}

export function startMap(input: {
  title: string;
  question: string;
  answer: string;
  model?: string;
}): { map: MindMap; root: MindNode } {
  const db = load();
  const mapId = shortId();
  const root: MindNode = {
    id: shortId(),
    mapId,
    parentId: null,
    term: input.title,
    question: input.question,
    answer: input.answer,
    model: input.model,
    createdAt: now(),
  };
  const map: MindMap = { id: mapId, title: input.title, rootId: root.id, createdAt: now(), updatedAt: now() };
  db.maps.push(map);
  db.nodes.push(root);
  save(db);
  return { map, root };
}

export function addFollowup(input: {
  parentId: string;
  term: string;
  question: string;
  answer: string;
  sourceQuote?: string;
  model?: string;
}): MindNode {
  const db = load();
  const parent = db.nodes.find((n) => n.id === input.parentId);
  if (!parent) throw new Error(`No node with id "${input.parentId}". Call get_map to see node ids.`);
  const node: MindNode = {
    id: shortId(),
    mapId: parent.mapId,
    parentId: parent.id,
    term: input.term,
    question: input.question,
    answer: input.answer,
    sourceQuote: input.sourceQuote,
    model: input.model,
    createdAt: now(),
  };
  db.nodes.push(node);
  touch(db, parent.mapId);
  save(db);
  return node;
}

/**
 * One user message that asked about several separate ideas: each idea becomes
 * its own node (usually siblings under the same parent), and they are tied
 * together with a shared groupId so the viewer can show they were asked at once.
 */
export function addFollowups(input: {
  prompt: string;
  model?: string;
  items: { parentId: string; term: string; question: string; answer: string; sourceQuote?: string }[];
}): MindNode[] {
  if (input.items.length === 0) throw new Error("items is empty: pass one entry per idea.");
  const db = load();
  const groupId = input.items.length > 1 ? shortId() : undefined;
  let mapId: string | undefined;
  const created: MindNode[] = [];
  const t0 = Date.now();
  input.items.forEach((item, i) => {
    const parent = db.nodes.find((n) => n.id === item.parentId) ?? created.find((n) => n.id === item.parentId);
    if (!parent) throw new Error(`No node with id "${item.parentId}". Call get_map to see node ids.`);
    if (mapId && parent.mapId !== mapId) throw new Error("All items of one prompt must belong to the same map.");
    mapId = parent.mapId;
    const node: MindNode = {
      id: shortId(),
      mapId: parent.mapId,
      parentId: parent.id,
      term: item.term,
      question: item.question,
      answer: item.answer,
      sourceQuote: item.sourceQuote,
      model: input.model,
      groupId,
      groupPrompt: groupId ? input.prompt : undefined,
      // 1 ms apart so creation order (and so sibling order) follows the order asked.
      createdAt: new Date(t0 + i).toISOString(),
    };
    created.push(node);
  });
  db.nodes.push(...created);
  touch(db, mapId!);
  save(db);
  return created;
}

/**
 * Fix an older node that covered several ideas in one: the node keeps the first
 * part (and its id), and every further part becomes a new sibling. All parts are
 * grouped as "asked together". Existing children can be moved to the part they belong to.
 */
export function splitNode(input: {
  nodeId: string;
  parts: { term: string; question: string; answer: string; sourceQuote?: string; childIds?: string[] }[];
}): MindNode[] {
  if (input.parts.length < 2) throw new Error("Pass at least two parts to split a node.");
  const db = load();
  const node = db.nodes.find((n) => n.id === input.nodeId);
  if (!node) throw new Error(`No node with id "${input.nodeId}".`);
  if (node.parentId === null) throw new Error("The root node can't be split; split one of its follow-ups instead.");
  const groupId = shortId();
  const prompt = node.groupPrompt ?? node.question;
  const t0 = new Date(node.createdAt).getTime();
  const result: MindNode[] = input.parts.map((part, i) => {
    const target: MindNode =
      i === 0
        ? node
        : {
            id: shortId(),
            mapId: node.mapId,
            parentId: node.parentId,
            term: "",
            question: "",
            answer: "",
            model: node.model,
            createdAt: new Date(t0 + i).toISOString(),
          };
    target.term = part.term;
    target.question = part.question;
    target.answer = part.answer;
    target.sourceQuote = part.sourceQuote;
    target.groupId = groupId;
    target.groupPrompt = prompt;
    if (i > 0) db.nodes.push(target);
    return target;
  });
  input.parts.forEach((part, i) => {
    for (const cid of part.childIds ?? []) {
      const child = db.nodes.find((n) => n.id === cid && n.parentId === node.id);
      if (!child) throw new Error(`"${cid}" is not a child of ${node.id}.`);
      child.parentId = result[i].id;
    }
  });
  touch(db, node.mapId);
  save(db);
  return result;
}

export function updateNode(input: { nodeId: string; term?: string; answer?: string }): MindNode {
  const db = load();
  const node = db.nodes.find((n) => n.id === input.nodeId);
  if (!node) throw new Error(`No node with id "${input.nodeId}".`);
  if (input.term !== undefined) node.term = input.term;
  if (input.answer !== undefined) node.answer = input.answer;
  touch(db, node.mapId);
  save(db);
  return node;
}

// ---------------------------------------------------------------------------
// Code versions. A node's answer may hold code that the conversation then keeps
// changing ("now add retries", "rename that function"). updateCode swaps the new
// code into the answer, so the node always shows the current code, and keeps
// every earlier version so the viewer can step back through them.
// ---------------------------------------------------------------------------

interface Fence {
  open: number;  // line of the opening fence
  close: number; // line of the closing fence (lines.length if it was never closed)
  indent: number;
  fence: string;
  lang: string;
  code: string;
}

// Fenced code blocks, found the same way the viewer's markdown renderer finds them.
function findFences(lines: string[]): Fence[] {
  const out: Fence[] = [];
  const lead = (l: string) => l.match(/^\s*/)![0].length;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(`{3,}|~{3,})\s*([^\s`]*)/);
    if (!m) continue;
    const fence = m[2], indent = m[1].length;
    let j = i + 1;
    while (j < lines.length && !(lines[j].trim().startsWith(fence) && lines[j].trim().replace(/^[`~]+/, "").trim() === "")) j++;
    const code = lines.slice(i + 1, j).map((l) => l.slice(Math.min(indent, lead(l)))).join("\n");
    out.push({ open: i, close: j, indent, fence, lang: m[3], code });
    i = j;
  }
  return out;
}

const normCode = (s: string) => s.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd()).join("\n").trim();

// How alike two pieces of code are (0..3): picks which block an edit belongs to.
// Shared whole lines count most; shared words catch a block whose every line changed a little.
function likeness(a: string, b: string): number {
  const overlap = (x: string[], y: string[]) => {
    const sy = new Set(y), sx = new Set(x);
    return sx.size && sy.size ? [...sx].filter((t) => sy.has(t)).length / Math.max(sx.size, sy.size) : 0;
  };
  const lines = (s: string) => normCode(s).split("\n").map((l) => l.trim()).filter(Boolean);
  const words = (s: string) => s.match(/[A-Za-z_]\w*|\d+/g) ?? [];
  return 2 * overlap(lines(a), lines(b)) + overlap(words(a), words(b));
}

export function updateCode(input: {
  nodeId: string;
  code: string;
  block?: number; // 1-based; omitted = the block most like the new code
  lang?: string;
  note?: string;
  fromNodeId?: string;
  model?: string;
}): { node: MindNode; track: CodeTrack; version: number; block: number; unchanged: boolean } {
  const db = load();
  const node = db.nodes.find((n) => n.id === input.nodeId);
  if (!node) throw new Error(`No node with id "${input.nodeId}". Call get_map to see node ids.`);
  if (input.fromNodeId && !db.nodes.some((n) => n.id === input.fromNodeId))
    throw new Error(`No node with id "${input.fromNodeId}" (from_node_id).`);
  const code = input.code.replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");

  const lines = node.answer.replace(/\r\n?/g, "\n").split("\n");
  const fences = findFences(lines);
  let idx: number;
  if (input.block !== undefined) {
    idx = input.block - 1;
    if (idx < 0 || idx > fences.length)
      throw new Error(`Block ${input.block} doesn't exist: that answer has ${fences.length} code block(s).`);
  } else if (fences.length <= 1) {
    idx = 0;
  } else {
    const want = input.lang?.toLowerCase();
    const scores = fences.map((f) => likeness(f.code, code) + (want && f.lang.toLowerCase() === want ? 1 : 0));
    idx = scores.indexOf(Math.max(...scores));
  }
  const target = fences[idx]; // undefined: the answer had no such block, so the code is added at the end
  const lang = input.lang ?? (target?.lang || undefined);

  node.codeHistory ??= [];
  let track = target
    ? node.codeHistory.find((t) => normCode(t.versions[t.versions.length - 1].code) === normCode(target.code))
    : undefined;
  if (!track) {
    track = { id: shortId(), lang, versions: [] };
    if (target) track.versions.push({ code: target.code, note: "Original", model: node.model, at: node.createdAt });
    node.codeHistory.push(track);
  }
  if (lang) track.lang = lang;

  const last = track.versions[track.versions.length - 1];
  if (last && normCode(last.code) === normCode(code))
    return { node, track, version: track.versions.length, block: idx + 1, unchanged: true };

  track.versions.push({ code, note: input.note, fromNodeId: input.fromNodeId, model: input.model, at: now() });

  // Put the new code into the answer, keeping the block's fence and indentation.
  if (target) {
    const pad = " ".repeat(target.indent);
    const openLine = target.lang || !lang ? lines[target.open] : `${pad}${target.fence}${lang}`;
    lines.splice(target.open, target.close - target.open + 1, openLine, ...code.split("\n").map((l) => (l ? pad + l : l)), pad + target.fence);
    node.answer = lines.join("\n");
  } else {
    node.answer = `${node.answer.trimEnd()}\n\n\`\`\`${lang ?? ""}\n${code}\n\`\`\``;
  }
  touch(db, node.mapId);
  save(db);
  return { node, track, version: track.versions.length, block: target ? idx + 1 : fences.length + 1, unchanged: false };
}

export function deleteNode(nodeId: string): number {
  const db = load();
  const node = db.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`No node with id "${nodeId}".`);
  if (node.parentId === null) {
    // Deleting the root deletes the whole map.
    const before = db.nodes.length;
    db.nodes = db.nodes.filter((n) => n.mapId !== node.mapId);
    db.maps = db.maps.filter((m) => m.id !== node.mapId);
    save(db);
    return before - db.nodes.length;
  }
  // Collect the node and all of its descendants.
  const doomed = new Set([nodeId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of db.nodes) {
      if (n.parentId && doomed.has(n.parentId) && !doomed.has(n.id)) {
        doomed.add(n.id);
        grew = true;
      }
    }
  }
  db.nodes = db.nodes.filter((n) => !doomed.has(n.id));
  touch(db, node.mapId);
  save(db);
  return doomed.size;
}

function touch(db: Db, mapId: string) {
  const map = db.maps.find((m) => m.id === mapId);
  if (map) map.updatedAt = now();
}

/** A compact text outline of a map, for the AI to read. Answers are left out to save tokens. */
export function outline(mapId: string): string {
  const { map, nodes } = getMap(mapId);
  const kids = (id: string) => nodes.filter((n) => n.parentId === id);
  const lines = [`Map "${map.title}" (map_id: ${map.id})`];
  const walk = (n: MindNode, depth: number) => {
    const group = n.groupId ? `  (asked together: group ${n.groupId})` : "";
    const changed = (n.codeHistory ?? []).filter((t) => t.versions.length > 1);
    const code = changed.length ? `  (code changed: ${changed.map((t) => `v${t.versions.length}`).join(", ")})` : "";
    lines.push(`${"  ".repeat(depth)}- ${n.term}  [node_id: ${n.id}]${group}${code}`);
    kids(n.id).forEach((c) => walk(c, depth + 1));
  };
  const root = nodes.find((n) => n.id === map.rootId);
  if (root) walk(root, 0);
  return lines.join("\n");
}
