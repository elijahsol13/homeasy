# AI cascade and quota setup — 2026-11-24

## Implementation and production status

Homeasy uses a single inference host. Mac Facebook and manual Khmer24 collectors send authenticated raw batches to the VPS; they do not call the listing AI in remote collector mode. VPS API, bot, Bright Data and benchmark processes must share the same `DATABASE_PATH` directory and `ai-quota.sqlite` file. SQLite WAL and immediate transactions reserve quota before each provider request and persist cooldowns across restarts. The listing database retains pending source versions; its retry worker claims one item at a time, runs every 30 seconds, and defers failed items from 5 minutes up to 24 hours. A valid ambiguous result is retained for review.

The local integration implementation passed typecheck, build and 1227/1227 backend tests. The isolated production release passed 1194/1194 tests (Facebook gallery changes were excluded). On November 24 the owner authorized, and the operator deployed, AI release commit `25714dea1e94e1dca5d973237f2605a8cdd9f3e5` to the VPS. All four API/bot/backup/Bright Data worker containers now run the Groq-enabled image `homeasy-api:25714de-groq-20261124` (`sha256:05101eb0fdf2cc5456ea9f436ee53f399602f533da78f0019692bd5c69dab4d9`), retaining the 120-second Gemini timeout hotfix and mount the same persistent `/home/ubuntu/homeasy/data` directory at `/app/data`. Migration v60, the shared `ai-quota.sqlite` ledger, one completed saved-listing recovery attempt, source preservation, hosted WebP integrity, public API availability and backup-worker health were confirmed via read-only checks after deployment. The live retry backoff and concurrent-version safeguards were covered in local tests; their failure paths were not forcibly exercised against production data. Keep inference on this single VPS host, and do not let old binaries bypass the ledger. Operational rollback rehearsal remains outstanding; see `agent_docs/latest_session_work.md` for the recovery point and verification details.

## Free route order and limits

Production cascade (owner-approved, deployed November 24 at approximately 18:00 ICT): Qwen 3.8 27B → Gemini 3.5 Flash Lite → GPT-OSS 120B (low reasoning, reasoning output disabled) → Gemini 3.1 Flash Lite → Gemini 3.8 Flash → Gemini 3.6 Flash. Natural-language search remains Gemini-only. With the Groq Free gate disabled, the four original Gemini routes remain. Gemma, Hydrogen and GPT-OSS 20B remain benchmark-only. Cloudflare is absent from the default cascade. No paid fallback. Keep Google project billing disabled. The actual Groq organization Free ($0) plan was verified and the production gate is now enabled. A free-tier model listing alone does not confirm zero cost.

Google ceilings are the owner-provided AI Studio project snapshot of November 24; Google [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) vary by project. Effective caps below reserve 20% headroom. Google RPD resets at Pacific midnight. TPM is input-only for Google.

| Model | Published/dashboard RPM / TPM / RPD | Effective RPM / TPM / RPD | Role |
| --- | --- | --- | --- |
| Gemini 3.5 Flash Lite | 15 / 250000 / 500 | 12 / 200000 / 400 | first Gemini fallback |
| Gemini 3.1 Flash Lite | 15 / 250000 / 500 | 12 / 200000 / 400 | fallback |
| Gemini 3.8 Flash | 5 / 250000 / 20 | 4 / 200000 / 16 | fallback |
| Gemini 3.6 Flash | 5 / 250000 / 20 | 4 / 200000 / 16 | fallback |
| Gemini 4 Hydrogen | 5 / 250000 / 20 | 4 / 200000 / 16 | benchmark |
| Gemma 4 26B | 30 / 16000 / 14400 | 24 / 12800 / 11520 | benchmark |
| Gemma 4 31B | 30 / 16000 / 14400 | 24 / 12800 / 11520 | benchmark |

[Groq Free plan documentation](https://console.groq.com/docs/rate-limits), checked November 24, lists identical quotas for `qwen/qwen3.8-27b`, `openai/gpt-oss-20b`, `openai/gpt-oss-120b`: 30 RPM, 1000 RPD, 8000 TPM, 200000 TPD. Effective limits are 24 RPM, 800 RPD, 6400 combined TPM, 160000 TPD, plus an internal 800 output TPM and 1000 maximum output tokens. The authenticated organization console showed Free ($0), Current Plan, and the same four quotas per model on November 24. The production gate is enabled. Effective requested completion is capped at 800 by the internal output TPM limit.

`AI_MODEL_LIMITS_JSON` can lower built-in ceilings per `provider:model`; it cannot raise them. Quotas are per provider/model, within the single project/organization used by Homeasy. Calls outside this ledger (AI Studio, old releases, external tools) are not counted. The router reserves before each call, reconciles actual usage when known, retains conservative reservations for unknown failures, respects 429 retry timing, and uses persistent 503 cooldowns of 65/120/300/900 seconds plus jitter. Short waits are bounded to about one minute. SDK retries are disabled for explicit accounting.

## Comparison evidence

Gold fixture: `reports/homeasy-ai-extraction-stage4-gold-20261023.json`, 37 SHA-bound source records and 71 verified facts. Null labels are unverified. The bounded Google pilot yielded 3 typed-valid responses from 14 generation attempts, 11 HTTP 503 and zero 429. Gemini 3.5 Flash Lite produced two matching valid Facebook responses, while Gemma 4 31B produced one valid Facebook response. No successful Khmer24 extraction or Groq generation in this pilot. This evidence supports a provisional route order only; it does not support a comparative quality ranking. Complete evaluation with identical gold inputs on the shared inference host once availability and free account status permit.

Benchmarks default to offline preflight; network execution uses the same ledger, model caps, a maximum of 16 attempts per invocation and explicit bounded Gemma retries. Tests make no live generation calls. See `agent_docs/latest_session_work.md` for evidence and remaining gates.

### VPS shared-ledger benchmark — 2026-11-24

Offline release preflight matched all 37/37 source hashes. The initial generation approval rejection was superseded by explicit owner authorization to send these 37 saved source texts, including possible contacts, to Gemini and Groq on confirmed free plans. Subsequent Google runs used the production release and shared quota ledger.

| Model | Attempts | Typed-valid | HTTP 503 | Schema-invalid | Gold facts correct/checked (valid only) | Median valid latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Gemini 3.5 Flash Lite | 18 | 15 | 2 | 1 | 32/32 | 1.814 s |
| Gemini 3.1 Flash Lite | 3 | 1 | 1 | 1 | 1/1 | 25.870 s |
| Gemini 3.8 Flash | 1 | 0 | 1 | 0 | — | — |
| Gemini 3.6 Flash | 5 | 4 | 1 | 0 | 6/6 | 69.783 s |
| Gemini 4 Hydrogen | 5 | 4 | 1 | 0 | 6/6 | 6.368 s |
| Gemma 4 26B | 1 | 0 | 1 | 0 | — | — |
| Gemma 4 31B | 1 | 0 | 1 | 0 | — | — |
| Total | 34 | 24 | 8 | 2 | 45/45 | — |

Zero HTTP 429. Seventeen distinct gold records attempted; sixteen yielded at least one valid result. Gold accuracy counts only annotated facts in typed-valid responses, including repeated evaluations. Models received unequal subsets; comparative quality is unresolved. Gemini 3.5 Flash Lite remains the provisional primary because of its observed availability, latency and checked facts. Its invalid Khmer24 ID 70 returned an unexpected `rejection_name` field; Gemini 3.1 Flash Lite ID 2067 failed with `items is not an array`. Hydrogen remains benchmark-only with 16 effective requests/day. No route changes.

Production ledger verification recorded 35 reservations (34 benchmark attempts and one earlier saved-listing recovery), with persisted overload cooldowns. Gemini 3.5 recovered from a 503 on ID 20 after cooldown; another 503 on ID 9889 interrupted the expansion. Gemini 3.6 still had an active cooldown at inspection. No new natural saved-item failure/recovery was observed: one terminal retry, zero eligible. Groq console profile was in use and alternate Chrome CDP returned connection refused; the actual Free tier remains unconfirmed and Groq generation disabled. No paid requests, listing mutations or additional deployment. Repeated systemic 503 ended this bounded run; 20 distinct gold records remain unattempted. Resume bounded same-input comparison when availability permits, respecting shared quotas and free account gates.

Sanitized report: [`reports/homeasy-ai-v60-benchmark-20261124.json`](reports/homeasy-ai-v60-benchmark-20261124.json). The earlier 14-attempt pilot is separate.

### Shared-ledger continuation — 2026-11-24

Google cumulative benchmark (excluding the earlier 14-attempt pilot): **73 reservations, 50 typed-valid, 19 HTTP 503, 3 schema-invalid, 1 interrupted/unresolved, 0 HTTP 429**. All 37 distinct records attempted and valid on at least one model. 88/88 annotated fact evaluations correct in scored valid responses, representing 68/71 distinct gold labels across 35/37 records; two valid responses have no recovered fact or latency scores. Batch m completed all seven missing IDs, n stopped on HTTP 503, o added five valid responses. Model subsets remain unequal.

| Model | Attempts | Typed-valid | HTTP 503 | Schema-invalid | Unresolved | Gold correct/checked | Median valid latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Gemini 3.5 Flash Lite | 43 | 35 | 7 | 1 | 0 | 68/68 | 1.814 s |
| Gemini 3.1 Flash Lite | 13 | 7 | 3 | 2 | 1 | 8/8 | 7.644 s |
| Gemini 3.8 Flash | 2 | 0 | 2 | 0 | 0 | — | — |
| Gemini 3.6 Flash | 5 | 4 | 1 | 0 | 0 | 6/6 | 69.783 s |
| Gemini 4 Hydrogen | 7 | 4 | 3 | 0 | 0 | 6/6 | 6.368 s |
| Gemma 4 26B | 1 | 0 | 1 | 0 | 0 | — | — |
| Gemma 4 31B | 2 | 0 | 2 | 0 | 0 | — | — |

Matched valid inputs: 3.5 vs 3.1 share five IDs (8/8 facts each; median 1.629 vs 7.644 s). 3.5 vs 3.6 vs Hydrogen share four IDs (6/6 facts each; median 1.679 vs 69.783 vs 6.368 s). This supports retaining 3.5 provisionally; the comparison remains success-conditioned and does not establish quality for every extracted field. [Sanitized continuation report](reports/homeasy-ai-v60-benchmark-continuation-20261124.json).

Gemini HTTP deadline: 120 seconds, SDK retries disabled, abort classified as timeout with a 60-second retry hint; unknown outcomes retain quota reservations. The timeout hotfix was deployed to all four VPS services at 16:42 ICT and confirmed by compiled provider SHA-256 `786ef7fd61c7ed6177bdb8ac946eee094b05b8908354652435498a444413c90d`. Isolated release 107 suites/1195 tests, typecheck, build and lint passed. Schema v60, database quick check, foreign keys, 2522 source rows, public/local health, and backup worker verified after rollout; retained prior image and pre-hotfix backup. No new eligible saved retries observed at that inspection.

### Groq Free organization and shared-ledger benchmark — 2026-11-24

Authenticated organization billing page confirmed Free ($0), Current Plan, and the Limits page confirmed 30 RPM, 1000 RPD, 8000 TPM and 200000 TPD for all three models. Effective combined TPM 6400; 800 internal output TPM and 800 requested completion tokens. Production `AI_GROQ_FREE_TIER_CONFIRMED` remains false. Only isolated benchmark processes used the confirmed Free gate.

| Model | Actual requests | Typed-valid | HTTP 400 | Gold correct/checked | Median valid latency | Median completion tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Qwen 3.8 27B | 6 | 6 | 0 | 10/10 | 1.282 s | 406.5 |
| GPT-OSS 20B | 5 | 3 | 2 | 4/4 | 1.315 s | 596 |
| GPT-OSS 120B | 7 | 6 | 1 | 10/10 | 1.851 s | 555.5 |
| Total | 18 | 15 | 3 | 24/24 | — | — |

No HTTP 429 or 503. Both GPT-OSS defaults returned HTTP 400 on ID 9; isolated provider copies with `reasoning_effort=low`, `include_reasoning=false` succeeded, with the same input prompt, completion cap and shared ledger. GPT-OSS 20B then returned provider JSON-validation HTTP 400 on ID 251 and stopped (3/4 valid at low effort); GPT-OSS 120B completed 6/6 at low effort. Qwen and GPT-OSS 120B each scored 10/10 labels on the same six Facebook IDs; Qwen and Gemini 3.5 shared five scored IDs, 8/8 each, median 1.195 vs 1.837 seconds. These are small matched subsets and measure only annotated rent/room facts and typed acceptance.

The existing bytes/2 estimator plus 800 output reserves 6158–6329 tokens even for the six eligible Facebook listings; it blocks 31/37 before generation, including all 21 Khmer24 inputs. Production Qwen would encounter the same constraint. Offline model-specific tokenization on all 37 SHA-verified local records using `@huggingface/tokenizers@0.2.0` and pinned official Qwen/GPT-OSS tokenizer assets counted 2410–3171 and 2335–2873 content tokens respectively. Real provider counts on captured valid responses exceeded local content counts by exactly 17 and 102 respectively. With an additional 512-token overhead allowance and 800 output, all 37 fit under 6400 offline. Next: validate a model-specific reservation calculation through the same ledger, then finish same-input evaluation including Khmer24 before enabling the production route. No quota cap, production route or production provider code was changed by this Groq benchmark.

Final read-only ledger: 92 reservations (74 Google, including one saved-listing recovery; 18 Groq: Qwen 6, OSS20 5, OSS120 7). One earlier locally deferred Qwen batch made zero generation requests and was retried after the minute reset. [Sanitized Groq report](reports/homeasy-ai-v60-groq-benchmark-20261124.json) includes per-request metadata, matched comparisons, preflight counts and tokenizer provenance. No paid calls or listing mutations.

### Model-aware Groq token reservation and complete matched comparison — 2026-11-24

The router and benchmark now share a model-specific estimator for Qwen and GPT-OSS using pinned, checksum-verified tokenizer assets and `@huggingface/tokenizers@0.2.0`. Reserve encoded system/user content plus 512 framing tokens and the 800-token benchmark completion budget. Missing/corrupt assets or tokenizer failures use UTF-8 byte count plus 512; higher caller-supplied estimates are preserved. Other providers retain their previous estimation. Install assets with `node scripts/install-ai-tokenizers.cjs` (or `--from=<local directory>`); the runtime loads from `data/ai-tokenizers` or `AI_TOKENIZER_DIR`. Production deployment requires verified assets; no implicit runtime downloads. Effective limits and disabled production Groq gate are unchanged.

Local preflight: 37/37 hashes and reservations for each model, no generation; maxima Qwen 4483, both OSS 4185, versus 6400 cap. Full local tests 107/107 suites, 1229/1229 tests, typecheck, lint, build and scoped diff check passed. Isolated VPS preflight passed three IDs per model. Sessions 91016, 33786 and 28029 finished all 37 IDs for Qwen and OSS120 and stopped OSS20 after recurrent HTTP 400. Final shared ledger session 18745 confirmed 159 reservations: 74 Google (including one production recovery), 85 Groq. Production gate false.

| Model | Valid / attempts | Gold correct / checked | Median valid latency | Median output tokens | Mean input + output tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Qwen 3.8 27B | 37/37 | 71/71 | 1.271 s | 410 | 3147.6 |
| GPT-OSS 120B | 37/38 | 71/71 | 1.827 s | 522 | 3224.7 |
| GPT-OSS 20B | 6/10 | 12/12 | 1.312 s | 638 | 3239.2 |
| Gemini 3.5 Flash Lite | 35/43 | 68/68 | 1.814 s | — | — |

Qwen and OSS120 each produced valid outputs for all 16 Facebook and 21 Khmer24 sources, with all 71 annotated facts correct. OSS120's one earlier default-effort HTTP 400 is included; low-effort runs were 37/37 valid. OSS20 returned three HTTP 400 (including one earlier default-effort failure) and one schema-invalid response. The latest low-effort HTTP 400 on ID 250 stopped its batch; the exact provider error subtype was not established, and remaining OSS20 inputs were not requested. Groq total 80/85 typed-valid, 154/154 annotated fact evaluations, four HTTP 400, one schema-invalid, zero HTTP 429/503.

On the same 35 valid IDs shared with Gemini 3.5, Qwen, OSS120 and Gemini each got 68/68 annotated facts correct, with median valid latency 1.271, 1.843 and 1.814 seconds respectively. Qwen was the fastest and most reliable candidate in this measured run; recommend prioritizing it for owner-approved production evaluation, with Gemini 3.5 and low-effort OSS120 as candidates for fallback. OSS20 has insufficient reliability in the current configuration. Checked facts are rent, bedrooms and bathrooms only; results do not establish accuracy of other fields or long-run availability. Valid-response latency comparisons are success-conditioned.

[Sanitized cumulative estimator report](reports/homeasy-ai-v60-groq-tokenizer-benchmark-20261124.json) contains only per-request metadata and aggregated metrics. No paid calls, listing mutations, production estimator deployment, or Groq activation. To release, prepare the clean estimator build and verified public tokenizer assets in the shared inference directory, validate the asset path and quota ledger, and keep production Groq disabled until explicit owner activation approval. GPT-OSS low reasoning was applied only to isolated benchmark copies and requires separate production provider configuration if selected.

### Groq production activation and verification — 2026-11-24

Owner-approved model-aware estimator and route order deployed to all four services at approximately 18:00 ICT. Exact image and checksum-verified tokenizer assets verified, shared quota ledger retained, and no new migration. Isolated release passed 107/107 Jest suites, 1198/1198 tests, typecheck, build, ESLint and Bright Data TypeScript build. The prior timeout image and verified 59,891,712-byte pre-release database backup are retained.

Two normal production-router smoke calls used the same SHA-verified gold source ID 9. Both selected Qwen without fallback and returned typed-valid results. The first smoke assertion compared raw bedrooms to the normalized label; the corrected smoke (session 43140, exit 0) applied the production sanitizer and matched bedrooms=0, with 2427 input tokens, 338 output tokens, 1.074 s latency, and exactly one additional Qwen ledger reservation. The two smoke calls did not modify listing inventory.

Final read-only checks (sessions 73228 and 4404f5): schema_migrations max=60, both SQLite quick checks OK, zero foreign-key violations, 2522 sources, one terminal retry, zero eligible retries, all four services running with zero restarts, backup healthy. Ledger total 161 reservations (74 Google including one earlier recovery, 87 Groq including two production smoke calls). Qwen 39 reservations / 121992 tokens, OSS120 38 / 125471, OSS20 10 / 39178. Public/local health passed immediately after rollout. Natural new-listing ingestion and live fallback/recovery under actual provider outage remain unobserved for this release. Earlier benchmark-only gate statements above describe historical checkpoints.

### Natural Khmer24 ingestion pilot — 2026-11-24

Five new real source records arrived through the bounded Mac remote collector at 18:20 ICT, all durably saved before inference. Four first-claim recoveries completed automatically by 18:22:47. Rent, room counts and platform-grounded districts were consistent with sources; optional field recall was incomplete (missing washing machine/AC badges, area figures and structured landmark). Two cards were served by the production API, two were appropriately held by existing moderation (geography and duplicate). One short-stay source remained in the saved retry queue at the initial checkpoint, due at 18:27:24. Actual Gemini 3.5/3.8 HTTP 503s and alternate route use were observed. The pilot added nine reservations as of 18:23 ICT (three Qwen, one OSS120, five Google). Groq rolling 24-hour totals: Qwen 42 requests/132470 tokens, OSS120 39/128476, OSS20 10/39178. All under effective ceilings; no paid routes or forced recovery. See [detailed evidence](agent_docs/latest_session_work.md). Natural Facebook ingestion remains unverified.

Final 18:28 ICT verification: the remaining source reached terminal IRRELEVANT on its scheduled second attempt at 18:27:51, correctly identifying a nightly vacation rental. All five sources were resolved automatically. Shared ledger totals 172 reservations, 11 during the pilot (four Qwen, one OSS120, six Google), with final Qwen rolling-day usage 43 requests/136412 tokens, below the 160000 TPD effective cap. Both SQLite quick checks OK. Natural delayed retry recovery is verified, and this pilot need not be repeated.
