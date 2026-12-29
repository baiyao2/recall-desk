import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MCP_URL = process.env.MEKO_MCP_URL || "https://mcp.mekodata.ai/mcp";
const USER_AGENT = "meko-mcp-installer/1.0";

function parseSse(text) {
  const events = [];
  for (const block of text.split(/\n\n+/)) {
    const dataLines = block.split(/\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    if (!dataLines.length) continue;
    const raw = dataLines.join("\n");
    try { events.push(JSON.parse(raw)); } catch { /* ignore keepalive */ }
  }
  return events;
}

export class MekoClient {
  constructor({ url = MCP_URL, apiKey, datapackId, conversationId } = {}) {
    this.url = url;
    this.apiKey = apiKey || process.env.MEKO_API_KEY;
    this.datapackId = datapackId || process.env.MEKO_DATAPACK_ID;
    this.conversationId = conversationId || process.env.MEKO_CONVERSATION_ID;
    this.nextId = 1;
    this.log = [];
  }
  async rpc(method, params) {
    if (!this.apiKey) throw new Error("MEKO_API_KEY is not set");
    const body = { jsonrpc: "2.0", id: this.nextId++, method, params };
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${this.apiKey}`,
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify(body),
    });
    const ct = res.headers.get("content-type") || "";
    const text = await res.text();
    let payload;
    if (ct.includes("text/event-stream")) {
      const ev = parseSse(text);
      payload = ev.find((e) => e && (e.result !== undefined || e.error !== undefined)) || ev[ev.length - 1];
    } else {
      try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    }
    if (!res.ok) throw new Error(`Meko HTTP ${res.status}: ${text.slice(0, 300)}`);
    if (payload?.error) throw new Error(`Meko RPC error: ${JSON.stringify(payload.error).slice(0, 300)}`);
    return payload?.result ?? payload;
  }
  async listTools() {
    const r = await this.rpc("tools/list", {});
    return r?.tools || [];
  }
  async callTool(name, args = {}) {
    const withDp = this.datapackId ? { datapack_id: this.datapackId, ...args } : { ...args };
    if (this.conversationId && withDp.conversation_id === undefined && !["conversation_create", "datapack_create", "datapack_list"].includes(name)) {
      withDp.conversation_id = this.conversationId;
    }
    const r = await this.rpc("tools/call", { name, arguments: withDp });
    this.log.push({ at: new Date().toISOString(), tool: name, args: redact(withDp) });
    const textPart = (r?.content || []).find((c) => c.type === "text")?.text;
    if (r?.structuredContent) return r.structuredContent;
    if (textPart) {
      try { return JSON.parse(textPart); } catch { return { text: textPart }; }
    }
    return r;
  }
}

function redact(o) {
  const s = JSON.stringify(o);
  return JSON.parse(s.replace(/("content_base64":")([^"]{20})[^"]*/g, "$1<redacted>"));
}

/* ------------------------------------------------------------------ *
 * MockMeko — offline stand-in with the same callTool() surface.
 * Mimics Meko's buckets: memory, knowledge_base (incl. promoted
 * collective memories), conversation; plus promotion, artifacts,
 * conversations and token accounting.
 * ------------------------------------------------------------------ */
export class MockMeko {
  constructor({ stateFile } = {}) {
    this.stateFile = stateFile || null;
    this.state = { docs: [], memories: [], conversations: [], messages: [], artifacts: {}, tokens: [] };
    this.log = [];
    this.seq = 1;
  }
  load() {
    if (this.stateFile && fs.existsSync(this.stateFile)) {
      this.state = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
    }
  }
  save() {
    if (this.stateFile) fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 1));
  }
  async listTools() { return ["context_search", "memory_add", "memory_search", "memory_promote", "knowledgebase_search", "knowledgebase_upload_document", "conversation_create", "conversation_add_message", "track_token_usage", "artifact_put", "datapack_list"]; }
  async callTool(name, args = {}) {
    this.log.push({ at: new Date().toISOString(), tool: name, args });
    const S = this.state;
    switch (name) {
      case "datapack_list":
        return { datapacks: [{ id: "mock-recall-desk", name: "recall-desk", description: "RecallDesk demo datapack" }] };
      case "knowledgebase_upload_document": {
        const id = `doc_${S.docs.length + 1}`;
        const content = args._content || "";
        S.docs.push({ document_id: id, filename: args.filename, content });
        return { document_id: id, document_key: `key_${id}`, state: "completed" };
      }
      case "knowledgebase_document_status":
        return { state: "completed" };
      case "knowledgebase_search": {
        const hits = this._searchKb(args.query, args.limit || 5);
        return { results: hits, total: hits.length };
      }
      case "context_search": {
        const q = args.query || "";
        const limit = args.limit || 5;
        const mem = this._searchMemories(q, limit, false);
        const kb = this._searchKb(q, limit);
        const conv = this._searchConversations(q, limit);
        const best = Math.max(0, ...mem.map((x) => x.score), ...kb.map((x) => x.score), ...conv.map((x) => x.score));
        const quality = best >= 0.62 ? "high" : best >= 0.32 ? "medium" : best > 0 ? "low" : "none";
        const hint = quality === "high" ? "Strong match — answer from the top results and cite them." : quality === "medium" ? "Partial match — use what is relevant and state what is missing." : "No strong match — say what is missing and escalate if P1.";
        return {
          query: q,
          match_quality: quality,
          agent_hint: hint,
          memory: { results: mem, status: "ok" },
          knowledge_base: { results: kb, status: "ok" },
          conversation: { results: conv, status: "ok" },
        };
      }
      case "memory_add": {
        const id = `mem_${S.memories.length + 1}`;
        S.memories.push({ memory_id: id, text: args.text, metadata: args.metadata || {}, created_at: new Date().toISOString(), promoted: false, agent_id: args.agent_id || "curator-agent" });
        this.save();
        return { memory_id: id, status: "stored" };
      }
      case "memory_search": {
        const hits = this._searchMemories(args.query || "", args.limit || 5, false);
        return { results: hits };
      }
      case "memory_get_all": {
        const items = S.memories.filter((m) => (args.promoted ? m.promoted : true));
        return { memories: items, total: items.length };
      }
      case "memory_promote": {
        let n = 0;
        for (const id of args.memory_ids || []) {
          const m = S.memories.find((x) => x.memory_id === id);
          if (m && !m.promoted) { m.promoted = true; m.promoted_at = new Date().toISOString(); n++; }
        }
        this.save();
        return { promoted_count: n, status: "promoted" };
      }
      case "conversation_create": {
        const existing = S.conversations.find((c) => c.session_id === args.session_id);
        if (existing) return { conversation_id: existing.conversation_id };
        const id = `conv_${S.conversations.length + 1}`;
        S.conversations.push({ conversation_id: id, session_id: args.session_id, title: args.title || "", agent_id: args.agent_id, created_at: new Date().toISOString() });
        this.save();
        return { conversation_id: id };
      }
      case "conversation_add_message": {
        const id = `msg_${S.messages.length + 1}`;
        S.messages.push({ message_id: id, conversation_id: args.conversation_id, input: args.input, output: args.output, reasoning: args.reasoning || "", agent_id: args.agent_id, at: new Date().toISOString() });
        this.save();
        return { message_id: id, status: "saved" };
      }
      case "track_token_usage": {
        S.tokens.push({ ...args, at: new Date().toISOString() });
        this.save();
        return { status: "recorded" };
      }
      case "artifact_put": {
        const buf = Buffer.from(args.content_base64 || "", "base64");
        const hash = crypto.createHash("sha256").update(buf).digest("hex");
        S.artifacts[hash] = { filename: args.filename, content_type: args.content_type, bytes: buf.length, content_base64: args.content_base64 };
        this.save();
        return { content_hash: hash, filename: args.filename, bytes: buf.length };
      }
      case "artifact_get":
        return S.artifacts[args.content_hash] || { error: "ARTIFACT_NOT_FOUND" };
      default:
        return { error: `unknown tool ${name}` };
    }
  }
  _tokens(s) {
    return (s || "").toLowerCase().replace(/[^a-z0-9\s₹]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
  }
  _score(query, text) {
    const q = new Set(this._tokens(query));
    const t = this._tokens(text);
    if (!q.size || !t.length) return 0;
    let overlap = 0;
    const seen = new Set();
    for (const w of t) {
      if (q.has(w) && !seen.has(w)) { overlap++; seen.add(w); }
    }
    const coverage = overlap / q.size;
    return Math.min(0.98, +(0.8 * coverage + 0.2 * Math.min(1, overlap / 5)).toFixed(2));
  }
  _searchKb(query, limit) {
    const out = [];
    for (const d of this.state.docs) {
      const score = this._score(query, `${d.filename} ${d.content}`);
      if (score >= 0.18) out.push({ source_type: "knowledge_base", document_id: d.document_id, title: d.filename, text: excerpt(d.content, query), score });
    }
    for (const m of this.state.memories.filter((x) => x.promoted)) {
      const score = this._score(query, m.text);
      if (score >= 0.18) out.push({ source_type: "collective_memory", memory_id: m.memory_id, title: "Collective Memory", text: m.text, score: Math.min(0.98, +(score + 0.04).toFixed(2)) });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
  _searchMemories(query, limit, includePromoted) {
    const out = [];
    for (const m of this.state.memories) {
      if (m.promoted && !includePromoted) continue;
      const score = this._score(query, m.text);
      if (score >= 0.18) out.push({ memory_id: m.memory_id, text: m.text, score, metadata: m.metadata });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
  _searchConversations(query, limit) {
    const out = [];
    for (const msg of this.state.messages) {
      const score = this._score(query, `${msg.input} ${msg.output}`);
      if (score >= 0.2) out.push({ conversation_id: msg.conversation_id, message_id: msg.message_id, agent_id: msg.agent_id, text: `Customer: ${msg.input}\nResolution: ${msg.output}`, score });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
  fullContextChars() {
    return this.state.docs.reduce((n, d) => n + d.filename.length + d.content.length, 0) + this.state.messages.reduce((n, m) => n + m.input.length + m.output.length + m.reasoning.length, 0) + this.state.memories.reduce((n, m) => n + m.text.length, 0);
  }
}

const STOP = new Set(["the", "and", "for", "with", "that", "this", "still", "have", "from", "was", "are", "but", "not", "you", "your", "has", "been", "keeps", "about", "after", "into", "they", "them", "will", "can", "our", "order", "please"]);

function excerpt(text, query, max = 520) {
  const words = new Set(query.toLowerCase().split(/\s+/));
  const paras = text.split(/\n+/).filter(Boolean);
  let best = paras[0] || text, bestScore = -1;
  for (const p of paras) {
    const s = p.toLowerCase().split(/\s+/).filter((w) => words.has(w)).length;
    if (s > bestScore) { bestScore = s; best = p; }
  }
  return best.slice(0, max);
}

export function createMeko() {
  if (process.env.MEKO_MODE === "live" || (process.env.MEKO_API_KEY && process.env.MEKO_MODE !== "mock")) {
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(path.resolve("data/live-config.json"), "utf8")); } catch { /* optional */ }
    return new MekoClient({
      apiKey: process.env.MEKO_API_KEY,
      datapackId: process.env.MEKO_DATAPACK_ID || cfg.datapackId,
      conversationId: process.env.MEKO_CONVERSATION_ID || cfg.conversationId,
    });
  }
  const mock = new MockMeko({ stateFile: path.resolve("data/mock-state.json") });
  return mock;
}
