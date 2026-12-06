# Facebook E2E — 2026-12-03, bounded production pilot

## Scope and outcomes

Production image `homeasy-api:25714de-groq-20261124` remained running. Mac Camoufox browser `152.0.4-beta.30` was restored after a missing cache caused startup failure; pinned device/session hashes were unchanged during preflight. Node-to-Camoufox local navigation passed. Use `.venv-camoufox/bin/python -m camoufox` because the console script has a stale shebang. Cause of missing cache is unknown.

Local CLI now exits nonzero when the scrape/freshness result reports errors. Two subprocess regression cases failed before the fix; five related suites passed 51/51 afterwards (log `/tmp/homeasy-facebook-cli-tests-20261203.log`). The safety-lock semantics were left intact. Full suite/build and independent review are outstanding.

Authorized `npm run scrape:fb:smoke -- --group=6 --media-pilot` completed successfully (log `/tmp/homeasy-goal-fb-pilot-20261203-retry.log`). One group, one scroll, five posts processed, one spam skip, four new sources acknowledged, zero errors/duplicates, source/media outboxes empty. No new pilot is needed to prove successful automatic multi-photo delivery.

| Source | Classification | Canonical | Moderation | Gallery |
| --- | --- | --- | --- | --- |
| 6693 | HOUSING_SUPPLY | 16878 | pending | 4, 10 photos |
| 6694 | HOUSING_SUPPLY | 16879 | approved | 5, 6 photos |
| 6695 | IRRELEVANT | — | — | 6, 10 photos |
| 6696 | HOUSING_SUPPLY | 16880 | pending | not attempted (pilot limit) |

Four source records retained original text, payload, hash and version. Three gallery uploads acknowledged 26 photos, 2,055,554 bytes. All 52 full/thumbnail WebP files matched recorded lengths, SHA-256 and format signatures; gallery ordinals contiguous and full hashes distinct. Retry table shows all four sources terminal after one scheduled attempt; November 24 sources 6683–6692 terminal after 1–3 attempts. Source 6695's daily marker is consistent with vacation-rental rejection. Full semantic accuracy is not yet verified. Pending holds remain intact.

## Public API and Web

Approved reference `lst_11164df685c705b87b77126309a6460b` returned 200 with `priceUsd=400`, apartment for rent, 2 bedrooms, 3 bathrooms, Siem Reap, six photos; pending 16878/16880 returned 404. All six full-image URLs returned HTTP 200 image/webp (29,186–39,476 bytes). The Web direct listing URL opened a detail dialog, displayed $400, loaded all six ordered images and thumbnails, and advanced the counter from 1/6 to 2/6. Browser snapshot `.playwright-mcp/page-2026-12-03T11-32-21-460Z.yml`.

Browser log `.playwright-mcp/console-2026-12-03T11-31-47-832Z.log` contains 49 resource HTTP 403 errors. On inspection all 49 are on Facebook CDN hosts, not Homeasy API/media. The errors are a remaining legacy image availability issue elsewhere on the feed; the six hosted photos in this detail dialog loaded. Historical recovery scope remains separately authorized. On the TMA domain, local Chrome at 390×844 touch viewport returned HTTP 200, displayed $400, loaded all six hosted images and advanced the gallery counter from 1/6 to 2/6 via a thumbnail. Screenshot: `reports/homeasy-facebook-e2e-20261203-tma-browser.png`. A read-only SQLite comparison confirmed all six hashes match active gallery 5/source 6694 in ordinal order (6596e049d6b9, b8ca5da406eb, 53e71af73966, 26785833989c, 7a3c22dabc50, c7953da8ebc0). This exercised public-browser fallback without Telegram initData; native Android/iOS Telegram WebView acceptance remains open.

## AI evidence and remaining checks

`ai_processing_results` contains 6740 rows, latest 2026-11-12T05:53:22Z; no entries for the fresh cohort. Source inspection shows the live adapter does not populate `NormalizedSourceItem.aiResults`; retry processing extracts before ingestion and retry reparse has unchanged content/media, so the existing conditional write cannot be assumed to cover retry attempts. Verify routing/logs and add source-scoped telemetry within the approved AI gate, including failures and durable retry, without extra live model requests. Historical 503/fallback was recorded Nov 24; today's exact provider chain has not yet been verified.

DB stores price in cents, public DTO reports major units. Source amounts confirm 550/400 for 6693/6694, but 6696's 250 USD and exact geography are unverified. Auto-review refused exporting raw production Facebook text; do not bypass. Use approved minimized server-side evidence and seek specific authorization if semantic review requires raw originals.

### Follow-up production metadata and source evidence (December 3)

Read-only sessions 10658, 88544, 32453, 85632 and 23710 all exited 0. API image remains `homeasy-api:25714de-groq-20261124`. Source versions were saved before processing, each with matching current content/media hashes. All four REPARSE runs completed with one input, one success, zero failures and no error summary. Retry records are terminal with one attempt each.

| Source | Version observed UTC | REPARSE run / interval UTC | Occurrence / observed USD | Dedupe method / score |
| --- | --- | --- | --- | --- |
| 6693 | 11:21:40.758 | 296 / 11:22:10–14 | 16878 / 550 | DIFFERENT_PROPERTY / 0.58 |
| 6694 | 11:21:45.155 | 297 / 11:22:40–44 | 16879 / 400 | DIFFERENT_PROPERTY / 0.47 |
| 6695 | 11:21:46.826 | 298 / 11:23:10 | none | — |
| 6696 | 11:21:48.146 | 299 / 11:23:39–43 | 16880 / 250 | DIFFERENT_PROPERTY / 0.28 |

The shared quota DB retained six reconciled attempts during 11:21–11:24 UTC: Qwen 3.8 27B at 11:22:04.008 (2566/378 tokens) and 11:23:04.013 (3780/289); Gemini 3.5 Flash Lite at 11:22:05.450 (2588/421), 11:22:33.985 (2611/454), 11:23:05.082 (3226/376), and 11:23:34.028 (2692/442). No retained attempts on the other allowlisted routes in that window. The 24 API log lines in the same interval contained two Qwen invalid-output events. This verifies actual route use and fallback evidence for the pilot interval; the shared quota records and aggregate log events lack source IDs, and individual successful-provider attribution remains unproven. No new inference was performed.

Server-side fixed-pattern checks, without exporting raw source text, found source 6696's numeric 250 and a monthly marker on the same line and within 24 characters, plus a rental marker elsewhere. No explicit USD/currency marker was found on the amount line; the canonical city, sangkat and explicit-location strings all occur in the original text. This strengthens rent/geo evidence but does not resolve currency or the semantic role of every location mention. Preserve pending moderation. The corresponding Khmer24 source checks also confirmed 6683's plural washing machines, 6685's AC and both 1266/234 m² amounts, and 6684's market/1.5 km markers together on a line after Khmer-digit and alias normalization. These are source-derived bounded predicates, not a fresh full semantic review. Native Android/iOS Telegram remains unverified. Serena tool discovery returned no tools; browser tool search exposed browser tools but no native mobile device evidence.

Local failure/recovery and deduplication evidence: a fresh isolated Jest run of `facebook-outbox`, `facebook-remote-ingest`, `ingestion.dedup` and `ai-router-limits` passed 65/65 tests across four suites (exit 0, 3.587s, `/tmp/homeasy-gate1-recovery-20261203.log`). Covers durable offline outbox and replay after reconnection, partial failure retention, exclusion of replay/duplicates from new acknowledgments, idempotent repeated Facebook imports, weighted property dedup and separate-property retention, route-specific 429/503 cooldown, and quota reservations (including unreconciled outcomes) surviving SQLite reopen. Production replay/failure injection was not performed. The full local verification after retry fixes also passed (108 suites, 1275 tests; typecheck/build/lint/diff check). Production semantic comparison, exact provider chain, and native WebView remain open; see project progress for the completed review of the two local retry fixes and remaining gates. Browser MCP discovery returned no tools during continuation; prior Web evidence remains valid. Serena rediscovery also returned no tools earlier. No production code release, paid AI or moderation override occurred.
