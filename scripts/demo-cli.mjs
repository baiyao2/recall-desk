import fs from "node:fs";
import path from "node:path";
import { RecallDesk } from "../lib/agents.mjs";
import { MockMeko } from "../lib/meko-client.mjs";

// Clean state for a deterministic demo run (mock and live keep separate state files)
process.env.MEKO_MODE = process.env.MEKO_MODE || "mock";
const stateFiles = process.env.MEKO_MODE === "live" ? ["data/desk-state.json"] : ["data/mock-desk-state.json", "data/mock-state.json"];
for (const f of stateFiles) {
  try { fs.unlinkSync(path.resolve(f)); } catch { /* ignore */ }
}
const desk = new RecallDesk();
console.log("mode:", desk.meko instanceof MockMeko ? "mock" : "live");
await desk.ensureSeeded();

const t1 = { id: "SW-1042", customer: "Priya N.", channel: "Chat", text: "I paid ₹1,499 via UPI 30 minutes ago. Money left my account, but my order still shows 'Payment pending'. Support keeps telling me to wait. Order SW-88231." };
const r1 = await desk.runTicket(t1);
console.log("\n== Ticket 1 ==");
console.log({ id: r1.id, status: r1.status, triage: r1.triage, match_quality: r1.search.match_quality, buckets: r1.search.buckets, gap: r1.gap, escalate_to: r1.escalate_to, metrics: r1.metrics });
console.log("hits:", r1.search.hits.map(h => `${h.bucket}:${h.source_type}:${h.title}@${h.score}`));
console.log("reply:\n" + r1.reply);

const r1h = await desk.humanResolve("SW-1042", {
  root_cause: "UPI PSP settlement delay: payment was authorized but not captured; order stayed Payment pending.",
  fix: "Check UTR in Razorpay → status 'authorized' not captured → trigger capture → confirm order in OMS within 24h; if 'failed', share reversal ref (3–5 business days).",
});
console.log("\n== Human resolve + Curator ==");
console.log({ status: r1h.status, resolution: r1h.resolution });
const curTrace = desk.state.traces.at(-1);
console.log("curator actions:", curTrace.steps[0].actions.map(a => `${a.tool}:${a.ok ? "ok" : "FAIL"}`).join(", "));

const waitMs = Number(process.env.DEMO_INDEX_WAIT_MS ?? (desk.meko instanceof MockMeko ? 0 : 25000));
if (waitMs > 0) { console.log(`waiting ${Math.round(waitMs / 1000)}s for Meko to index the saved conversation…`); await new Promise((r) => setTimeout(r, waitMs)); }
const t2 = { id: "SW-1088", customer: "Rahul K.", channel: "WhatsApp", text: "UPI was debited but my order isn't confirmed. Order SW-88231. Please help." };
const r2 = await desk.runTicket(t2);
console.log("\n== Ticket 2 (new session, Agent B) ==");
console.log({ id: r2.id, status: r2.status, match_quality: r2.search.match_quality, buckets: r2.search.buckets, citations: r2.citations, metrics: r2.metrics });
console.log("hits:", r2.search.hits.map(h => `${h.bucket}:${h.source_type}:${h.title}@${h.score}`));
console.log("reply:\n" + r2.reply);
console.log("\n== Summary ==");
console.log({ tickets: desk.state.tickets.length, traces: desk.state.traces.length, usage: desk.state.usage.map(u => ({ id: u.ticket_id, meko: u.meko_tokens, base: u.baseline_tokens, saved: u.saved_pct + "%" })) });
