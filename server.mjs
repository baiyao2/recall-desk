import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecallDesk } from "./lib/agents.mjs";
import { MockMeko } from "./lib/meko-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const desk = new RecallDesk();
const isLive = !(desk.meko instanceof MockMeko);
const liveCfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, "data/live-config.json"), "utf8")); } catch { return {}; } })();

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 2_000_000) req.destroy(); });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = fs.readFileSync(path.join(__dirname, "public/index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (req.method === "GET" && url.pathname.startsWith("/public/")) {
      const p = path.join(__dirname, "public", url.pathname.slice("/public/".length));
      if (!p.startsWith(path.join(__dirname, "public")) || !fs.existsSync(p)) return json(res, 404, { error: "not found" });
      res.writeHead(200, { "Content-Type": MIME[path.extname(p)] || "application/octet-stream" });
      return res.end(fs.readFileSync(p));
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return json(res, 200, { ok: true, mode: isLive ? "live" : "mock", seeded: desk.state.seeded, tickets: desk.state.tickets.length });
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      return json(res, 200, { mode: isLive ? "live" : "mock", tickets: desk.state.tickets, traces: desk.state.traces, usage: desk.state.usage, meko: mekoPanel(desk) });
    }
    if (req.method === "POST" && url.pathname === "/api/tickets") {
      const body = await readBody(req);
      const text = (body.text || "").trim();
      if (!text) return json(res, 400, { error: "text required" });
      const id = body.id || `SW-${1040 + desk.state.tickets.length + 1}`;
      const ticket = { id, customer: body.customer || "Aarav S.", channel: body.channel || "Chat", text, status: "new", created_at: new Date().toISOString() };
      const out = await desk.runTicket(ticket);
      return json(res, 200, { ticket: out, meko: mekoPanel(desk) });
    }
    const m = url.pathname.match(/^\/api\/tickets\/([^/]+)\/resolve$/);
    if (req.method === "POST" && m) {
      const body = await readBody(req);
      const out = await desk.humanResolve(decodeURIComponent(m[1]), { root_cause: body.root_cause, fix: body.fix });
      return json(res, 200, { ticket: out, meko: mekoPanel(desk) });
    }
    if (req.method === "POST" && url.pathname === "/api/reset") {
      for (const f of [path.join(__dirname, "data/desk-state.json"), path.join(__dirname, "data/mock-desk-state.json"), path.join(__dirname, "data/mock-state.json")]) {
        try { fs.unlinkSync(f); } catch { /* ignore */ }
      }
      return json(res, 200, { ok: true, note: "restart server to reset in-memory state" });
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    console.error("ERR", e);
    return json(res, 500, { error: String(e?.message || e) });
  }
});

function mekoPanel(desk) {
  const s = desk.meko.state;
  if (!s) {
    const tickets = desk.state.tickets || [];
    const learned = tickets.filter((t) => t.resolution?.memory_id);
    const toolCalls = (desk.state.traces || []).reduce((n, tr) => n + (tr.steps ? tr.steps.length + (tr.steps[0]?.actions?.length || 0) : 1), 0);
    return {
      live: true,
      datapack: liveCfg.datapackName || "recall-desk",
      tool_calls: toolCalls,
      token_usage: (desk.state.usage || []).length,
      knowledge: (desk.state.documents || []).map((d) => ({ id: d.document_id, title: d.filename })),
      memories: learned.map((t) => ({ id: t.resolution.memory_id, text: (t.lesson || "").slice(0, 180), promoted: true, metadata: {} })),
      conversations: learned.filter((t) => t.resolution.conversation_id).map((t) => ({ id: t.resolution.conversation_id, title: `Ticket ${t.id} — curator conversation`, messages: 1 })),
      artifacts: learned.filter((t) => t.resolution.artifact_hash).map((t) => ({ hash: t.resolution.artifact_hash.slice(0, 12), filename: `diagnostic-${t.id}.json`, bytes: 0 })),
    };
  }
  return {
    datapack: "recall-desk",
    knowledge: s.docs.map((d) => ({ id: d.document_id, title: d.filename })),
    memories: s.memories.map((m) => ({ id: m.memory_id, text: m.text.slice(0, 180), promoted: m.promoted, metadata: m.metadata })),
    conversations: s.conversations.map((c) => ({ id: c.conversation_id, title: c.title, messages: s.messages.filter((x) => x.conversation_id === c.conversation_id).length })),
    artifacts: Object.entries(s.artifacts).map(([hash, a]) => ({ hash: hash.slice(0, 12), filename: a.filename, bytes: a.bytes })),
    token_usage: s.tokens.length,
    tool_calls: desk.meko.log.length,
  };
}

server.listen(PORT, HOST, () => {
  console.log(`RecallDesk running at http://${HOST}:${PORT} (mode=${isLive ? "live Meko" : "mock Meko"})`);
});
