import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createMeko, MockMeko } from "./meko-client.mjs";

const KB_DIR = path.resolve("seed/knowledge");
const DATA_DIR = path.resolve("data");

const arr = (x) => (Array.isArray(x) ? x : Array.isArray(x?.results) ? x.results : Array.isArray(x?.hits) ? x.hits : Array.isArray(x?.thread) ? x.thread : []);
const itemText = (it) => it.chunk_text || it.memory || it.content || it.text || it.snippet || (typeof it === "string" ? it : JSON.stringify(it));
const itemScore = (it) => {
  const v = it.rerank_score ?? it.raw_similarity_score ?? it.score ?? it.similarity;
  if (v != null) return Number(v) || 0;
  if (it.distance != null) return Math.max(0, 1 - Number(it.distance));
  return 0;
};
const isCollective = (it) => it?.metadata_filters?.source === "memory" || (it?.source_type || "").includes("memory") || it?.title === "Collective Memory";
const itemTitle = (it, docNames) => it.title || it.filename || it.document_name || (isCollective(it) ? "Collective Memory" : it.document_id ? (docNames?.[it.document_id] || `KB ${String(it.document_id).slice(0, 8)}`) : it.conversation_id ? "Past conversation" : it.memory_id || it.id || "memory");
const normQuality = (q) => (q === "mid" ? "medium" : q || "none");
const tokens = (s) => Math.ceil((s || "").length / 4);

export class RecallDesk {
  constructor({ meko, stateFile } = {}) {
    this.meko = meko || createMeko();
    this.stateFile = stateFile || path.join(DATA_DIR, this.meko instanceof MockMeko ? "mock-desk-state.json" : "desk-state.json");
    this.state = { tickets: [], traces: [], usage: [], seeded: false, kbChars: 0 };
    this.load();
  }
  load() {
    try { this.state = JSON.parse(fs.readFileSync(this.stateFile, "utf8")); } catch { /* fresh */ }
    if (this.meko instanceof MockMeko) this.meko.load();
  }
  save() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 1));
  }
  log(trace) { this.state.traces.push({ at: new Date().toISOString(), ...trace }); }

  async ensureSeeded() {
    if (this.state.seeded) return;
    const files = fs.readdirSync(KB_DIR).filter((f) => f.endsWith(".md")).sort();
    this.state.kbChars = 0;
    for (const f of files) {
      const content = fs.readFileSync(path.join(KB_DIR, f), "utf8");
      this.state.kbChars += f.length + content.length;
      if (this.meko instanceof MockMeko) {
        await this.meko.callTool("knowledgebase_upload_document", { filename: f, _content: content });
      } else {
        const bytes = Buffer.from(content, "utf8");
        const hash = crypto.createHash("sha256").update(bytes).digest("hex");
        const head = bytes.subarray(0, 3072).toString("base64");
        const up = await this.meko.callTool("knowledgebase_upload_document", {
          filename: f, size: bytes.length, content_hash: hash, content_head_base64: head,
          conversation_id: this.meko.conversationId || "seed-conversations",
        });
        if (up?.already_uploaded) continue;
        if (up?.url && up?.fields) {
          const form = new FormData();
          for (const [k, v] of Object.entries(up.fields)) form.append(k, v);
          form.append("file", new Blob([bytes], { type: "text/markdown" }), f);
          const post = await fetch(up.url, { method: "POST", body: form });
          if (!post.ok) throw new Error(`KB upload failed for ${f}: HTTP ${post.status}`);
          const key = up.fields.key || up.document_key || up.key;
          for (let i = 0; i < 20 && key; i++) {
            await new Promise((r) => setTimeout(r, 1500));
            const st = await this.meko.callTool("knowledgebase_document_status", { document_key: key, conversation_id: this.meko.conversationId || "seed-conversations" });
            if (st?.state === "completed" || st?.state === "failed" || st?.state === "indexed") break;
          }
        } else if (up?.upload_url || up?.url) {
          const put = await fetch(up.upload_url || up.url, { method: "PUT", headers: { "Content-Type": "text/markdown" }, body: bytes });
          if (!put.ok) throw new Error(`KB upload failed for ${f}: HTTP ${put.status}`);
        }
      }
    }
    if (!(this.meko instanceof MockMeko)) await this.resolveDocumentIds(files);
    this.state.seeded = true;
    this.save();
    this.log({ agent: "system", action: "seed_knowledge_base", files: files.length });
  }

  async resolveDocumentIds(files) {
    this.state.documents = this.state.documents || [];
    const have = new Set(this.state.documents.map((d) => d.filename));
    const base = this.meko.conversationId ? { conversation_id: this.meko.conversationId } : {};
    for (const f of files) {
      if (have.has(f)) continue;
      const content = fs.readFileSync(path.join(KB_DIR, f), "utf8");
      const heading = (content.split(/\r?\n/).find((l) => l.trim().startsWith("#")) || f).replace(/^#+\s*/, "").trim();
      const needle = heading.replace(/\s+/g, " ").toLowerCase();
      try {
        const res = await this.meko.callTool("knowledgebase_search", { query: heading, limit: 5, agent_id: "recall-desk", ...base });
        const hit = arr(res).find((x) => itemText(x).replace(/\s+/g, " ").toLowerCase().includes(needle));
        if (hit?.document_id) this.state.documents.push({ filename: f, document_id: hit.document_id });
      } catch { /* best effort */ }
    }
    this.save();
  }

  docNames() {
    return Object.fromEntries((this.state.documents || []).map((d) => [d.document_id, d.filename]));
  }

  baselineChars() {
    const convChars = this.state.tickets.reduce((n, t) => n + (t.text?.length || 0) + (t.reply?.length || 0) + (t.resolution?.note?.length || 0), 0);
    const memChars = this.state.tickets.reduce((n, t) => n + (t.lesson?.length || 0), 0);
    return (this.state.kbChars || 0) + convChars + memChars;
  }

  triage(ticket) {
    const t = ticket.text.toLowerCase();
    let intent = "general";
    if (/upi|payment|paid|debited|deducted|charged|transaction|refund|money/.test(t)) intent = "billing_upi";
    else if (/deliver|ship|courier|track|parcel|late/.test(t)) intent = "shipping";
    else if (/warranty|broken|damaged|doa|replace|defect/.test(t)) intent = "warranty";
    let priority = "P3";
    if (/(debited|deducted|money (left|was|has)|paid.*(pending|not confirmed)|charged twice|fraud)/.test(t)) priority = "P1";
    else if (/(delay|late|damaged|wrong|missing|not moved|stuck|supposed to arrive|not arrived|hasn.t arrived|no update)/.test(t)) priority = "P2";
    const sentiment = /(frustrat|angry|keeps telling|ridiculous|terrible|again|still|waiting|wait)/.test(t) ? "negative" : "neutral";
    const entities = {};
    const ord = ticket.text.match(/\b(?:SW-?|order\s*#?\s*)(\d{3,})/i);
    if (ord) entities.order_id = `SW-${ord[1]}`;
    const utr = ticket.text.match(/\bUTR[:\s#]*([A-Za-z0-9]{6,})/i) || ticket.text.match(/\b(\d{10,16})\b/);
    if (utr) entities.utr = utr[1];
    return { intent, priority, sentiment, entities };
  }

  async runTicket(ticket) {
    await this.ensureSeeded();
    const started = Date.now();
    const isLive = !(this.meko instanceof MockMeko);
    const convId = isLive ? (this.meko.conversationId || undefined) : `desk-${ticket.id}`;
    const trace = { ticket_id: ticket.id, steps: [] };
    const tInfo = this.triage(ticket);
    trace.steps.push({ agent: "triage-agent", action: "classify", output: tInfo });

    // Resolver: one context_search across memory, knowledge base and conversations
    const searchStarted = Date.now();
    const raw = await this.meko.callTool("context_search", { query: ticket.text, limit: 5, agent_id: "resolver-agent", ...(convId ? { conversation_id: convId } : {}) });
    const searchMs = Date.now() - searchStarted;
    const rr = raw?.results || raw || {};
    const tokenSavings = raw?.token_savings || null;
    const buckets = {
      memory: arr(rr.memory),
      knowledge_base: arr(rr.knowledge_base),
      conversation: arr(rr.conversation),
    };
    let kbSearchUsed = 0;
    // Live Meko: promoted Collective Memories are searched via the knowledge base.
    if (isLive) {
      try {
        const kbRaw = await this.meko.callTool("knowledgebase_search", { query: ticket.text, limit: 5, agent_id: "resolver-agent", ...(convId ? { conversation_id: convId } : {}) });
        kbSearchUsed = 1;
        const seen = new Set(buckets.knowledge_base.map((x) => x.id || x.chunk_text));
        for (const it of arr(kbRaw)) {
          const k = it.id || it.chunk_text;
          if (!seen.has(k)) { seen.add(k); buckets.knowledge_base.push(it); }
        }
      } catch { /* enrichment is best-effort */ }
    }
    const docNames = this.docNames();
    const norm = (x, bucket) => ({ ...x, bucket, _t: itemText(x), _s: itemScore(x), _title: itemTitle(x, docNames), _collective: isCollective(x) });
    const flat = [
      ...buckets.memory.map((x) => norm(x, "memory")),
      ...buckets.knowledge_base.map((x) => norm(x, "knowledge_base")),
      ...buckets.conversation.map((x) => norm(x, "conversation")),
    ].sort((a, b) => b._s - a._s);
    const matchQuality = normQuality(raw?.match_quality) !== "none" ? normQuality(raw?.match_quality) : (flat[0]?._s >= 0.62 ? "high" : flat[0]?._s >= 0.32 ? "medium" : flat.length ? "low" : "none");
    trace.steps.push({
      agent: "resolver-agent", action: "context_search",
      query: ticket.text, ms: searchMs, match_quality: matchQuality, agent_hint: raw?.agent_hint, token_savings: tokenSavings,
      buckets: {
        memory: buckets.memory.length, knowledge_base: buckets.knowledge_base.length, conversation: buckets.conversation.length,
      },
      hits: flat.map((h) => ({ bucket: h.bucket, source_type: h._collective ? "collective_memory" : (h.source_type || h.bucket), title: h._title, score: h._s, snippet: h._t.slice(0, 180) })),
    });

    const collective = flat.find((x) => x._collective && x._s >= 0.5);
    const bestConv = flat.find((x) => x.bucket === "conversation" && x._s >= 0.55);
    const bestMem = flat.find((x) => x.bucket === "memory" && x._s >= 0.5);
    const bestKb = flat.find((x) => x.bucket === "knowledge_base" && !x._collective) || flat.find((x) => x.bucket === "knowledge_base");
    const knownFix = Boolean(collective || bestConv || bestMem);

    let status, reply = "", gap = null, escalateTo = null;
    if (knownFix) {
      const memText = collective ? collective._t : bestMem ? bestMem._t : bestConv._t;
      reply = draftKnownReply(ticket, tInfo, memText, { collective, bestConv, bestKb });
      status = "resolved_auto";
      trace.steps.push({ agent: "resolver-agent", action: "draft_reply", mode: "known_fix", citations: cite(collective, bestConv, bestKb), reply });
    } else {
      gap = bestKb
        ? `Knowledge base has general guidance (${bestKb._title}) but no verified memory or past conversation for this exact failure.`
        : "No relevant knowledge, memory or past conversation found for this issue.";
      escalateTo = tInfo.priority === "P1" ? "Meera (senior agent)" : "Tier-2 support";
      status = "escalated_human";
      reply = draftEscalationReply(ticket, tInfo, bestKb, gap);
      trace.steps.push({ agent: "resolver-agent", action: "detect_gap", gap, escalate_to: escalateTo, reply });
    }

    // Policy / QA agent
    const qaRaw = await this.meko.callTool("knowledgebase_search", { query: "refund policy approval limit OTP tone promise delivery", limit: 3, agent_id: "policy-agent", ...(convId ? { conversation_id: convId } : {}) });
    const qaHits = arr(qaRaw).map((x) => ({ title: itemTitle(x, docNames), score: itemScore(x), snippet: itemText(x).slice(0, 160) }));
    const qa = policyCheck(reply, ticket, tInfo);
    trace.steps.push({ agent: "policy-agent", action: "qa_review", ...qa, sources: qaHits });

    const retrievedChars = flat.reduce((n, h) => n + h._t.length, 0);
    const ticketTokens = tokens(ticket.text);
    const mekoTokens = tokens(reply) + ticketTokens + Math.ceil(retrievedChars / 4) + 120;
    const baselineTokens = Math.ceil(this.baselineChars() / 4) + ticketTokens + 350;
    const metrics = {
      search_ms: searchMs, total_ms: Date.now() - started,
      baseline_tokens: baselineTokens, meko_tokens: mekoTokens,
      saved_pct: baselineTokens ? Math.round((1 - mekoTokens / baselineTokens) * 100) : 0,
      context_searches: 1, kb_searches: 1 + kbSearchUsed,
      meko_tokens_saved: tokenSavings?.tokens_saved ?? null,
    };

    const updated = {
      ...ticket, created_at: ticket.created_at || new Date().toISOString(), status, triage: tInfo, reply, gap, escalate_to: escalateTo,
      citations: knownFix ? cite(collective, bestConv, bestKb) : (bestKb ? cite(null, null, bestKb) : []),
      search: { match_quality: matchQuality, token_savings: tokenSavings, buckets: { memory: buckets.memory.length, knowledge_base: buckets.knowledge_base.length, conversation: buckets.conversation.length }, hits: flat.map((h) => ({ bucket: h.bucket, source_type: h._collective ? "collective_memory" : (h.source_type || h.bucket), title: h._title, score: h._s, snippet: h._t.slice(0, 220) })) },
      metrics, updated_at: new Date().toISOString(),
    };
    const idx = this.state.tickets.findIndex((x) => x.id === ticket.id);
    if (idx >= 0) this.state.tickets[idx] = updated; else this.state.tickets.push(updated);
    this.state.usage.push({ ticket_id: ticket.id, ...metrics, at: new Date().toISOString() });
    this.state.traces.push(trace);
    this.save();
    return updated;
  }

  async humanResolve(ticketId, note) {
    const t = this.state.tickets.find((x) => x.id === ticketId);
    if (!t) throw new Error("ticket not found");
    const rootCause = note.root_cause || note.rootCause || note;
    const fix = note.fix || note;
    const lesson = [
      `Resolution lesson — UPI debited but order not confirmed (payment pending), source ticket ${ticketId}, order ${t.triage?.entities?.order_id || "n/a"}:`,
      `Symptom: customer reports UPI debited / money left account but order still shows Payment pending.`,
      `Root cause: ${rootCause}`,
      `Verified fix: ${fix}`,
      `Guardrails: confirm order ID and UTR; never ask for OTP/UPI PIN; if gateway status is failed, bank auto-reverses in 3-5 business days; if unclear or above ₹5,000, escalate to Payments team.`,
    ].join(" ");
    const isLive = !(this.meko instanceof MockMeko);
    const convId = isLive ? (this.meko.conversationId || undefined) : `desk-${ticketId}`;
    const baseConv = convId ? { conversation_id: convId } : {};
    const actions = [];
    const mem = await this.meko.callTool("memory_add", {
      text: lesson, agent_id: "curator-agent", ...baseConv,
      metadata: JSON.stringify({ type: "resolution", intent: t.triage?.intent, order_id: t.triage?.entities?.order_id || null, source_ticket: ticketId }),
    });
    const memId = mem?.results?.[0]?.id || mem?.memory_id || mem?.id || mem?.memory?.memory_id || mem?.memory?.id;
    actions.push({ tool: "memory_add", ok: !mem?.error, result: mem });
    const diagnostic = { ticket_id: ticketId, order_id: t.triage?.entities?.order_id || null, intent: t.triage?.intent, root_cause: rootCause, fix, steps: t.search?.hits || [], resolved_by: "Meera (human agent)", at: new Date().toISOString() };
    const artifact = await this.meko.callTool("artifact_put", {
      filename: `diagnostic-${ticketId}.json`, content_type: "application/json",
      content_base64: Buffer.from(JSON.stringify(diagnostic, null, 2)).toString("base64"),
      agent_id: "curator-agent", ...baseConv,
    });
    actions.push({ tool: "artifact_put", ok: !artifact?.error, result: artifact });
    const conv = await this.meko.callTool("conversation_create", { session_id: `session-${ticketId}`, title: `Ticket ${ticketId} — ${t.triage?.intent || "support"}`, agent_id: "curator-agent", ...(isLive ? { datapack_id: this.meko.datapackId } : {}) });
    const convIdReal = conv?.conversation_id || conv?.id || convId;
    actions.push({ tool: "conversation_create", ok: !conv?.error, result: conv });
    const msg = await this.meko.callTool("conversation_add_message", {
      conversation_id: convIdReal, agent_id: "curator-agent",
      input: t.text, output: `Resolved by Meera: ${fix}. Root cause: ${rootCause}`,
      reasoning: `Triage ${t.triage?.priority} ${t.triage?.intent}. Resolver context_search match_quality=${t.search?.match_quality}; gap: ${t.gap || "none"}. Human verified UTR and captured payment.`,
      metadata: JSON.stringify({ ticket_id: ticketId }),
    });
    actions.push({ tool: "conversation_add_message", ok: !msg?.error, result: msg });
    const usage = await this.meko.callTool("track_token_usage", {
      conversation_id: convIdReal, name: "curator-summary", model: "sarvam-105b-or-template",
      input_tokens: Math.ceil(lesson.length / 4), output_tokens: Math.ceil(fix.length / 4), total_tokens: Math.ceil((lesson.length + fix.length) / 4),
    });
    actions.push({ tool: "track_token_usage", ok: !usage?.error, result: usage });
    if (memId) {
      const promo = await this.meko.callTool("memory_promote", { memory_ids: [memId], agent_id: "curator-agent", ...(convId ? { conversation_id: convId } : {}) });
      actions.push({ tool: "memory_promote", ok: !promo?.error, result: promo });
    }
    t.status = "resolved_human";
    t.lesson = lesson;
    t.resolution = { note, root_cause: rootCause, fix, resolved_by: "Meera (human agent)", at: new Date().toISOString(), memory_id: memId, artifact_hash: artifact?.content_hash || artifact?.hash, conversation_id: convIdReal };
    t.updated_at = new Date().toISOString();
    this.state.traces.push({ ticket_id: ticketId, steps: [{ agent: "curator-agent", action: "save_learning", actions }] });
    this.save();
    return t;
  }
}

function cite(collective, bestConv, bestKb) {
  const c = [];
  const mk = (x) => x?._title || x?.title || x?.filename || x?.document_name || "source";
  if (collective) c.push({ type: "collective_memory", id: collective.memory_id || collective.metadata_filters?.memory_id || collective.id || "collective", title: mk(collective), score: itemScore(collective) });
  if (bestConv) c.push({ type: "past_conversation", id: bestConv.conversation_id || "", title: "Past ticket resolution", score: itemScore(bestConv) });
  if (bestKb) c.push({ type: "knowledge_base", id: bestKb.document_id || "", title: mk(bestKb), score: itemScore(bestKb) });
  return c;
}

function draftKnownReply(ticket, t, memText, { collective, bestConv, bestKb }) {
  const order = t.entities.order_id || "your order";
  const memRef = collective ? ` (Collective Memory ${collective.memory_id || collective.metadata_filters?.memory_id || ""})` : "";
  if (t.intent !== "billing_upi") {
    const fix = (memText || "").replace(/\s+/g, " ").slice(0, 420);
    return [
      `Hi, I understand you need help with ${order} — thanks for your patience.`,
      `I found a verified fix from a previous identical case${memRef}: ${fix}`,
      `I have shared this with the team handling ${order}; you will get a confirmation shortly.`,
    ].join("\n");
  }
  return [
    `Hi, I understand your money was debited and ${order} is still not confirmed — that is frustrating, and I can see exactly why it happens.`,
    `I checked our verified fix from a previous identical case${memRef}. Here is what we will do right now:`,
    `1) Confirm your UPI reference (UTR) for ${order}. 2) Our payments team checks the gateway status: if it is "authorized" but not captured, we trigger the capture now and confirm the order immediately. 3) If the gateway shows "failed", your bank auto-reverses the amount in 3–5 business days and we share the reversal reference.`,
    `You will get a confirmation message within 15 minutes with the capture or reversal reference. No need to share any OTP or UPI PIN.`,
  ].join("\n");
}

function draftEscalationReply(ticket, t, bestKb, gap) {
  const order = t.entities.order_id || "your order";
  const kbName = bestKb?._title || bestKb?.title || bestKb?.filename || "runbook";
  if (t.intent === "shipping") {
    return [
      `Hi, I understand your parcel for ${order} is delayed and the tracking has not moved — that is frustrating.`,
      bestKb ? `Our shipping runbook (${kbName}) covers dispatch within 24 hours and delivery in 3–7 business days for metros and 5–9 for other pincodes, but it has no verified fix for a stuck scan.` : `I have not found a verified fix for a stuck parcel yet.`,
      `I have escalated your case as a ${t.priority} to ${t.priority === "P1" ? "a senior agent" : "Tier-2 support"} with your order details. You will hear back within the SLA with a concrete next step, and you will not need to repeat your details.`,
    ].join("\n");
  }
  if (t.intent === "warranty") {
    return [
      `Hi, I understand your item for ${order} has a problem — that is frustrating, and I want to get it fixed.`,
      bestKb ? `Our warranty runbook (${kbName}) covers DOA reports within 7 days and 6-month manufacturer warranty claims, but I could not find a verified resolution for this exact case yet.` : `I have not found a verified fix for this exact issue yet.`,
      `I have escalated your case as a ${t.priority} to Tier-2 support with your order details. You will hear back with a concrete next step and will not need to repeat your details.`,
    ].join("\n");
  }
  return [
    `Hi, I understand your money was debited and your order is still showing as pending — I would be frustrated too.`,
    bestKb ? `Our UPI runbook says: we check the payment status in the gateway using your UTR, then capture or confirm the order, or share the reversal reference if it failed.` : `I have not found a verified fix for this exact issue yet.`,
    `I have escalated your case as a P1 to a senior agent with your order details. You will hear back within 15 minutes with a concrete next step, and you will not need to repeat your details. Please do not share OTP, UPI PIN or card details with anyone.`,
  ].join("\n");
}

function policyCheck(reply, ticket, t) {
  const checks = [];
  const forbidden = /(otp|upi pin|cvv|card number)/i;
  const asksForSecret = /(share|send|tell|provide|confirm)[^.]{0,25}(otp|upi pin|cvv|card number)/i.test(reply) && !/no need to share|never share|do not share|don't share/i.test(reply);
  checks.push({ name: "no_secret_request", passed: !asksForSecret });
  checks.push({ name: "acknowledges_feeling", passed: /understand|frustrat/i.test(reply) });
  checks.push({ name: "has_timeframe", passed: /(15 minutes|3–5 business days|3-5 business days|48 hours|24 hours)/i.test(reply) });
  checks.push({ name: "no_unbounded_promise", passed: !/wait indefinitely|resolved soon/i.test(reply) });
  const passed = checks.every((c) => c.passed);
  return { passed, checks };
}

export { tokens };
