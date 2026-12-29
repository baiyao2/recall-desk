# Architecture

```
┌────────────────────────────┐
│  Browser dashboard         │  public/index.html (vanilla JS, no build step)
│  inbox · pipeline · Meko   │
└──────────────┬─────────────┘
               │ JSON over HTTP
┌──────────────▼─────────────┐
│  server.mjs (node:http)    │  routes: /api/state, /api/tickets,
│                            │          /api/tickets/:id/resolve
└──────────────┬─────────────┘
               │
┌──────────────▼─────────────┐
│  RecallDesk (lib/agents)   │
│                            │
│  Triage ──► Resolver ──►   │   Resolver: 1 × context_search (memory + knowledge_base + conversation)
│             Policy/QA ──►  │   Policy:   knowledgebase_search + rule checks
│             Curator  ──►   │   Curator:  memory_add → artifact_put → conversation_create/add_message
│                            │             → track_token_usage → memory_promote
└──────────────┬─────────────┘
               │ MCP JSON-RPC 2.0 over HTTP (tools/call)
               │ Authorization: Bearer mko_tkn_…  · User-Agent: meko-mcp-installer/1.0
┌──────────────▼─────────────┐
│  Meko Cloud MCP endpoint   │  https://mcp.mekodata.ai/mcp
│  datapack: recall-desk     │
│  ├ conversations           │
│  ├ memories (private →    │
│  │   promoted collective)  │
│  ├ knowledge base (6 docs) │
│  ├ artifacts (diagnostics) │
│  └ decision traces         │
└──────────────┬─────────────┘
               │
        YugabyteDB (SQL + vector + full-text + graph)
```

## Ticket lifecycle

1. **New ticket** → `POST /api/tickets` → `RecallDesk.runTicket`.
2. **Triage** extracts `intent`, `priority`, `sentiment`, `order_id`, `utr` (deterministic rules; an LLM can replace it without changing the contract).
3. **Resolver** performs exactly one `context_search` (all three buckets at once). Results are normalised to `{ memory, knowledge_base, conversation }`.
   - `knownFix = collective_memory hit ≥ 0.5 OR past conversation hit ≥ 0.55`
   - If `knownFix` → draft a cited reply → `resolved_auto`.
   - Else → state the gap explicitly and escalate to a human (`P1` → senior agent) → `escalated_human`.
4. **Policy / QA** runs `knowledgebase_search` for the refund/tone rules and validates: no OTP/PIN/CVV request, acknowledges feeling, has a timeframe, no unbounded promise.
5. **Human resolution** (`POST /api/tickets/:id/resolve`) → **Curator**:
   - `memory_add` — structured lesson (symptom, root cause, verified fix, guardrails)
   - `artifact_put` — `diagnostic-<ticket>.json` (search hits, root cause, fix, resolver)
   - `conversation_create` + `conversation_add_message` — full turn with reasoning
   - `track_token_usage` — attributes the curator summary spend
   - `memory_promote` — moves the memory into Collective Memory (shared knowledge)
6. **Next ticket** with the same root cause → `context_search` returns the promoted Collective Memory (in the `knowledge_base` bucket, as Meko documents) plus the past conversation → auto-resolved, cited, no human.

## Token accounting

- **Baseline (no Meko):** every ticket would send all knowledge documents + all saved conversation turns + all memories + a system prompt. `baseline_tokens ≈ (kb_chars + conversation_chars + memory_chars) / 4 + ticket_tokens + 350`.
- **With Meko:** only the retrieved snippets + reply + ticket + a short instruction block: `meko_tokens ≈ retrieved_chars / 4 + reply_tokens + ticket_tokens + 120`.
- Both numbers are stored per ticket in `data/desk-state.json` and shown on the dashboard. The real Meko run is also attributed through `track_token_usage`.

## Offline mock vs live Meko

`lib/meko-client.mjs` exports two classes with the same `callTool(name, args)` surface:

- **`MekoClient`** — real MCP JSON-RPC over HTTP. Handles `application/json` and `text/event-stream` responses, unwraps `content[0].text` JSON or `structuredContent`, and always adds `datapack_id`, `Authorization` and `User-Agent`.
- **`MockMeko`** — deterministic in-memory stand-in with keyword-scored `context_search` buckets, promotion, artifacts, conversations and token records. Used for offline development and UI tests (`MEKO_MODE=mock`).

Switching modes is a single environment variable; no agent code changes.

## Design choices

- **Zero npm dependencies** — Node ≥ 20 built-ins only (`node:http`, `fetch`, `crypto`), so judges can run it with `node server.mjs`.
- **One `context_search` per ticket** — keeps the demo well inside Meko Cloud's free-tier search quota and is the point of the story ("one search, three buckets").
- **Honest gaps** — the Resolver never invents a fix: low evidence → explicit gap + escalation. This is also what makes the human-in-the-loop promotion meaningful.
- **Auditable by design** — every step is written to `state.traces` and mirrored in Meko traces/conversations, so "why did the agent answer that?" is answerable in under 2 minutes (Theme 07).
