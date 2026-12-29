# How RecallDesk uses Meko

Datapack: `recall-desk` (live id in `data/live-config.json`) · Endpoint: `https://mcp.mekodata.ai/mcp` · Auth: `Authorization: Bearer mko_tkn_…` + `User-Agent: meko-mcp-installer/1.0`

Verified against live Meko Cloud on 2026-12-30: 6 runbooks indexed, Ticket SW-1042 escalated → human resolution → 6/6 curator tools ok → Ticket SW-1088 auto-resolved with Collective Memory (0.9996), past conversation (0.9964) and runbook (0.9974) citations.

## Tools called

| Meko tool | When | Agent | Why it matters |
|---|---|---|---|
| `knowledgebase_upload_document` + `knowledgebase_document_status` | First run (seed) | system | Indexes the 6 support runbooks (refund, UPI runbook, shipping, warranty, escalation, tone) into the datapack knowledge base: the tool returns a presigned S3 POST `url` + `fields` (+ `key`), the client uploads the markdown as multipart form-data, then polls status until `state: "completed"`. Returns `already_uploaded: true` for identical files on re-runs. |
| `knowledgebase_search` (seed mapping) | First run (seed) | system | Resolves each runbook's `document_id` from its heading so citations display file names instead of UUIDs. |
| `knowledgebase_search` (enrichment) | Every ticket (live) | Resolver | Promoted Collective Memories live in the shared knowledge base and are returned here with `metadata_filters.source = "memory"` (`rerank_score` ≈ 0.9996 in the measured run), so Resolver merges these hits into the `context_search` knowledge-base bucket. |
| `context_search` | Every ticket | Resolver | One call returns three separate buckets — `memory`, `knowledge_base`, `conversation` — plus `match_quality` and `agent_hint`. This is the core of the "Agent B reuses Agent A's learning" loop. |
| `knowledgebase_search` | Every ticket | Policy / QA | Checks draft replies against refund policy and tone rules (no OTP/PIN request, timeframes, approval limits). |
| `memory_add` | After human resolution | Curator | Stores the structured lesson (symptom, root cause, verified fix, guardrails) with metadata (`intent`, `order_id`, `source_ticket`). |
| `artifact_put` | After human resolution | Curator | Saves `diagnostic-<ticket>.json` (search hits, root cause, fix, resolver) so any agent can fetch the full evidence by content hash. |
| `conversation_create` + `conversation_add_message` | After human resolution | Curator | Persists the full turn (customer message, resolution, reasoning) so the conversation bucket is searchable by later agents. |
| `track_token_usage` | After human resolution | Curator | Attributes the curator summary spend to the conversation trace for free-tier accounting and dashboards. |
| `memory_promote` | After human resolution | Curator | Moves the private memory into the datapack's shared knowledge layer (Collective Memory), making it retrievable by every agent and teammate. |
| `datapack_list` | Verify script | system | Confirms connectivity and resolves the datapack id. |

## Datapack contents after the demo

- **Knowledge base:** 6 runbooks + the promoted Collective Memory (`Resolution lesson — UPI debited but order not confirmed…`).
- **Memories:** 1 promoted memory (`memory_id` returned by `memory_add`; metadata is sent as a JSON string, e.g. `{"type":"resolution","intent":"billing_upi","order_id":"SW-88231","source_ticket":"SW-1042"}`), plus the plain memory Meko auto-extracts from the saved conversation.
- **Conversations:** `Ticket SW-1042 — billing_upi` with the saved turn and reasoning (`conversation_add_message` must use the same `agent_id` that created the conversation, otherwise Meko returns `agent_id_mismatch`).
- **Artifacts:** `diagnostic-SW-1042.json` (`content_hash` = sha256).
- **Token savings:** `context_search` returns `token_savings.tokens_saved` (7,000 on Ticket 1, 7,800 on Ticket 2 in the measured run); the dashboard shows it on the ticket detail.
- **Traces:** Meko records every retrieval, memory add, promotion and tool call; RecallDesk also keeps its own `data/desk-state.json` trace for the dashboard.

## Quota notes (Meko Cloud Free, one-time allowances)

- 1 `context_search` + 1 `knowledgebase_search` per ticket (plus a few for seeding).
- 1 `memory_add`, 1 `memory_promote`, 1 `conversation_create`, 1 `conversation_add_message`, 1 `track_token_usage`, 1 `artifact_put` per human-resolved ticket.
- A full demo run (seed + 2 tickets + 1 human resolution) costs: 6 KB uploads, 6 KB searches for document-id mapping (fresh seed only), 2 `context_search`, 4 `knowledgebase_search`, 1 memory add, 1 promotion, 1 conversation, 1 message, 1 token record, 1 artifact — well within Free limits (1,000 turns / 10,000 memory adds / 1,000 searches each).
- Promoted memories cannot be deleted through MCP (`memory_delete_by_id` returns `memory_is_promoted`); start a fresh datapack for a clean demo run.

## Error handling

- `free_tier_limit_reached` (or any tool error) is surfaced as an error object; the server returns HTTP 500 with the message and the dashboard shows the failing step — no silent fallbacks.
- For `knowledgebase_upload_document`, `already_uploaded: true` is treated as success.
- MCP responses may be JSON or SSE; both are parsed.
