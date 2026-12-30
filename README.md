# RecallDesk — Support agents that never solve the same problem twice

**ContextCon: Remember Everything — Theme 02 (Agentic support: Never Solve It Twice)**

RecallDesk is a multi-agent customer-support desk built on [Meko](https://mekodata.ai). Four agents share one Meko datapack through one MCP endpoint:

| Agent | Role |
|---|---|
| **Triage** | Classifies intent, priority, sentiment and extracts order ID / UTR. |
| **Resolver** | Runs one `context_search` across Meko memory, knowledge base and past conversations; drafts a cited reply when a verified fix exists, or names the gap and escalates to a human when it does not. |
| **Policy / QA** | Checks the draft against policy (no OTP/PIN requests, empathy, timeframe, no unbounded promises) using `knowledgebase_search`. |
| **Curator** | After a human resolves a novel issue: `memory_add` → `artifact_put` → `conversation_create` / `conversation_add_message` → `track_token_usage` → `memory_promote` (Collective Memory). |

**The loop:** Ticket #1 (new UPI failure) → Resolver finds only the general runbook → gap flagged → human resolves → Curator saves + promotes the lesson to Collective Memory. Ticket #2 (same root cause, new session / Agent B) → one `context_search` returns the promoted Collective Memory, the past conversation and the runbook → resolved automatically with citations.

## Demo video, pitch deck & submission

- **Demo video (3:14, 1080p, English narration + burned-in subtitles):** [`demo/RecallDesk_ContextCon_demo.mp4`](demo/RecallDesk_ContextCon_demo.mp4) · [`demo/RecallDesk_ContextCon_demo.srt`](demo/RecallDesk_ContextCon_demo.srt)
- **Pitch deck (PDF, 12 slides):** [`docs/RecallDesk_ContextCon_pitch_deck.pdf`](docs/RecallDesk_ContextCon_pitch_deck.pdf)
- **Screenshots from the live Meko Cloud run:** [`docs/screenshot-ticket1.png`](docs/screenshot-ticket1.png) · [`docs/screenshot-ticket2.png`](docs/screenshot-ticket2.png) · [`docs/screenshot-metrics.png`](docs/screenshot-metrics.png)
- **ContextCon 2027 · Theme 02 — Never Solve It Twice.** Judging criteria: Use of Meko 30% · Impact & usefulness 25% · Technical execution 20% · Innovation 15% · Presentation 10%.

## Quick start (offline mock — zero setup)

Requires Node.js ≥ 20. No npm dependencies.

```bash
node server.mjs          # http://127.0.0.1:8787  (MOCK Meko mode)
# or headless end-to-end demo:
node scripts/demo-cli.mjs
```

Open http://127.0.0.1:8787, click **Sample 1 → Run agents → Save learning & promote to Collective Memory → Sample 2 → Run agents**.

## Run against Meko Cloud (live mode)

1. Create a free account at https://cloud.mekodata.ai and generate an API key in **Settings → API Keys** (`mko_tkn_…`).
2. Create a datapack named `recall-desk` in the Meko portal (or let the script list it).
3. Configure `.env` (see `.env.example`):

```bash
MEKO_MODE=live
MEKO_API_KEY=mko_tkn_xxx
MEKO_DATAPACK_ID=<datapack id>
MEKO_MCP_URL=https://mcp.mekodata.ai/mcp
```

4. Start the server:

```bash
MEKO_MODE=live node server.mjs
```

On first run, RecallDesk uploads the six runbooks in `seed/knowledge/` to the datapack's knowledge base (`knowledgebase_upload_document` → presigned S3 POST → `knowledgebase_document_status`, handling `already_uploaded` on re-runs), then resolves each runbook's `document_id` with `knowledgebase_search` so citations show real file names. Every step after that uses the real MCP tools.

### Measured live run (2026-12-30, Meko Cloud Free, datapack `recall-desk`)

| Step | Result |
|---|---|
| Ticket SW-1042 (UPI debited, payment pending) | `escalated_human` to Meera. `context_search` 1.5s (total 2.8s) → memory 0 / knowledge_base 2 / conversation 0; top hit `02-upi-payment-runbook.md` @ 0.656; gap named honestly. Meko `token_savings.tokens_saved` = **7,000**. Prompt estimate: 515 tokens vs 1,588 baseline (−68%). |
| Human resolution → Curator | 6/6 Meko tools succeeded: `memory_add` → `memory_promote` (Collective Memory `6966d30a-…`), `artifact_put` (sha256 `ae85621b…`), `conversation_create` + `conversation_add_message` (accepted), `track_token_usage` (recorded). |
| Ticket SW-1088 (same root cause, new session, 25s later) | `resolved_auto`. `context_search` 2.7s (total 4.6s) → memory 1 / knowledge_base 6 / conversation 1. Citations: **Collective Memory 0.9996**, **past conversation 0.9964**, **02-upi-payment-runbook.md 0.9974**. Meko `token_savings.tokens_saved` = **7,800**. Prompt estimate: 1,366 tokens vs 1,909 baseline (−28%). |

Notes from the live integration:
- Promoted Collective Memories are returned by `knowledgebase_search` (with `metadata_filters.source = "memory"`), not by `context_search`'s knowledge-base bucket — so Resolver enriches its `context_search` with one `knowledgebase_search` and merges the hits.
- Meko also auto-extracts a plain memory from the saved conversation; it shows up in the `memory` bucket of `context_search` for later tickets.
- The saved conversation becomes searchable in the `conversation` bucket a few seconds after `conversation_add_message` (the demo script waits 25s in live mode; `DEMO_INDEX_WAIT_MS` overrides it).
- Token numbers: `meko_tokens_saved` comes straight from Meko's `token_savings` field. `meko_tokens` / `baseline_tokens` are RecallDesk's own prompt-side estimate (retrieved chars ÷ 4 + reply + ticket vs. whole knowledge base ÷ 4 + history + ticket).

> Every request sends `Authorization: Bearer <key>` **and** `User-Agent: meko-mcp-installer/1.0`, as Meko Cloud requires.

## Demo data

All customers, orders and agents are synthetic: **Shopwave**, a fictional Indian D2C store.
- Ticket #1: order SW-88231, UPI debited, payment pending — novel issue → escalated → human fix → learned.
- Ticket #2: same root cause, new session — auto-resolved from Collective Memory.

## Project layout

```
server.mjs                 zero-dependency HTTP server + JSON API
lib/meko-client.mjs        Meko MCP client (JSON-RPC over HTTP) + offline MockMeko
lib/agents.mjs             Triage / Resolver / Policy-QA / Curator + metrics
public/index.html          dashboard UI
seed/knowledge/*.md        six support runbooks uploaded to the knowledge base
scripts/demo-cli.mjs       headless end-to-end demo (mock or live)
scripts/verify-meko.mjs    live Meko connectivity + tool check
data/live-config.json      datapack + main conversation ids for live mode (gitignored)
data/                      local state (gitignored)
```

## Environment variables

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8787` | server port |
| `MEKO_MODE` | `mock` unless `MEKO_API_KEY` is set | `live` or `mock` |
| `MEKO_API_KEY` | — | `mko_tkn_…` from Meko Cloud |
| `MEKO_DATAPACK_ID` | — | datapack id or name |
| `MEKO_MCP_URL` | `https://mcp.mekodata.ai/mcp` | MCP endpoint |

## License

MIT
