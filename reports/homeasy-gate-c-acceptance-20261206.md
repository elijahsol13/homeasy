# Gate C — эксплуатационная приёмка, 06.12.2026

## Зафиксированный объём до выполнения

Основание: Goal владельца от 06.12, agent_docs/goal_mvp_acceptance.md (C), decisions.md. Dirty develop, HEAD 7b89bfc. Существующие результаты переиспользуются. Итоговые статусы: подтверждён / подтверждён локально / заблокирован с причиной.

| ID | Критерий |
|---|---|
| K1 | Полнота трёх категорий Khmer24 |
| K2 | Фактическая пагинация |
| K3 | Порядок и соответствие фотографий |
| K4 | Реальное расписание 09:00/13:00/18:00 Cambodia |
| K5 | Восстановление пропущенного окна |
| K6 | Mac → VPS, authenticated HTTPS / ACK |
| K7 | Отсутствие повторной обработки и потери |
| K8 | Потребление ресурсов |
| K9 | Ограничение очередей и журналов |
| B1 | Ограничение записей на запрос |
| B2 | Фактическая семантика кредитов |
| B3 | Dashboard / snapshots / ledger |
| B4 | Безопасность 5000 бесплатных кредитов |
| W1 | Расчёт показателей двух источников v66 |
| W2 | Временные границы и воскресенье 20:00 Cambodia |
| W3 | Фактическая доставка Telegram |
| F1 | Один итоговый backend, frontend, typecheck, lint, build |
| F2 | Одно независимое ревью и канонический статус |

Новые побочные находки — в BACKLOG.md; исправления только для непосредственно блокирующего воспроизводимого дефекта в этой матрице. Без Gate D, платных запросов, смены ключа, публикации или несогласованной production-активации.

## Доказательства, актуальность и границы

- 06.12: HEAD 7b89bfc, исходный dirty develop сохранён. Доступный исторический backend log `/tmp/homeasy-20261205-repost-type-all.log` подтверждает 123/1701; дополнительный прогон 4/95 указан владельцем. Новый полный прогон ниже заменяет эти числовые результаты для текущего дерева.
- 06.12: native launchctl `gui/501/cc.rustycat.homeasy.khmer24` — service not found, установленного Khmer24 plist нет, репозиторный plist валиден и Disabled=true. Отдельный backup LaunchAgent есть. Mac: runtime 2.6 GiB, файловая система 149 GiB доступно (84% занято).
- 06.12: read-only SSH ovh (9470, exit 0 после разрешённой эскалации) подтвердил vps-184e5427, checkout 07bf9eb, API/bot/worker/backup образ homeasy-api:25714de-groq-20261124, uptime 11 дней. RAM available 2065/3814 MiB, swap used 625/4095 MiB, диск 82% / 6.9 GiB free. Read-only SQL (99133, 95238 exit 0): schema_migrations max=60, таблицы Gate C отсутствуют, Bright Data control DB содержит только brightdata_jobs (2 completed), новых quota tables нет. Это прямое свидетельство отсутствия v66 и эксплуатационного quota ledger на VPS.
- 04–05.12: переиспользованы проверки из [канонического статуса](../agent_docs/project_progress.md) и [предыдущего handoff](../agent_docs/history/latest_session_work_2026-12-05_before_gate_c_acceptance_2026-12-06.md): 14-day feeds 112/56/4, один identity/date-validated detail на категорию (4/5/7 фото); ограниченный тест offset 0/limit 1 → total=108, six rows, один eligible, current_result=6; offset 1 → HTTP 200 без ожидаемой структуры, SSR pagination links не обнаружены. Два gallery samples 83787/20137: Nuxt post и Product sku совпали по трём HTTPS image URLs и порядку. Локальные strict parser/gallery, lifecycle, schedule/restart, receipt, loopback HTTPS и ACK fixtures выполнены ранее. Живой сайт не опрашивался повторно в этом проходе.
- 04.12: Bright Data dashboard 5000/5000 free credits, renewal 01.01.2027, zero monetary balance, no payment method; GET status and snapshot list 200 (32 snapshots, latest 12.11), quota GET 403 (User key, billing.read). Действующая роль и ключ сохранены. Документация free-tier говорит о кредите за доставленную запись, но предупреждение negative balance/suspension не подтверждает hard cap. Нет реального окончательного request-level billing и проверенного лимита запроса; данных для нового сверочного расчёта нет. Учитывая действующую v60, свежая production ledger reconciliation невозможна. Никаких trigger, account/credential changes, paid calls.
- 06.12 final checks, session 57287 exit 0; логи `/tmp/homeasy-gate-c-20261206.CCkZv7/` (status.txt). Один полный backend: 123 suites, 1706/1706 PASS, 59.323s. Frontend: 15 files, 196/196 PASS. Backend typecheck/lint/build, Bright Data typecheck, frontend lint, Web/TMA builds, git diff --check — exit 0. Frontend lint emitted 8 warnings in App/MapView; both builds emitted chunk-size warning. No test rerun.

## Результаты по неизменному перечню

| ID | Итог | Обоснование и оставшееся условие |
|---|---|---|
| K1 | Заблокирован | Три категории доступны, 112/56/4 ID обнаружены; strict full-coverage parser и collector проверены fixtures. Полный регулярный source-backed сбор всех деталей не подтверждён; неизвестная пагинация и 250/category, 500 total caps блокируют при переполнении. |
| K2 | Заблокирован (P1) | Независимое ревью воспроизвело отказ при total=47/limit=30 и total=251/limit=250: один feed без обхода, см. khmer24.scraper.ts:75,137,224; tests/khmer24.scraper.test.ts:562. Реальный offset=1 не вернул ожидаемую структуру; нет установленного перехода к следующей странице или доказательства empty-feed. Нужен подтверждённый публичный способ получить все страницы либо источник с доказуемо полным ответом. |
| K3 | Подтверждён локально | Реальные выборки Nuxt/Product согласованы, 3 ordered photo URLs; identity-bound fallback, запрет conflicting/malformed galleries и ordered canonical persistence покрыты регрессиями. Полный live cohort не принят. |
| K4 | Заблокирован | 09/13/18 Cambodia, minute tick, overnight policy проверены локально; реальный LaunchAgent отсутствует. Нужен согласованный запуск после устранения K1–K2 и production release. |
| K5 | Подтверждён локально | Persistent slot/coalescing, native SIGTERM/SIGKILL/restart, temporary GUI LaunchAgent и synthetic transport; реальный sleep/wake с доставкой остаётся после активации. |
| K6 | Заблокирован | Реальный loopback TLS/Fastify и ACK loss/replay, но VPS v60 не имеет новых receipts и weekly acquisitions. Нужны согласованный выпуск и контролируемый authenticated Mac→VPS цикл. |
| K7 | Подтверждён локально | Lost committed ACK, exact payload/identity replay, 2 receipts / 6 observations, no recollection, partial/restart, bounded ACK; live delivery не проверена. |
| K8 | Заблокирован | Текущий idle baseline и runtime size измерены; peak RAM/CPU/disk на полном сборе с обработкой и delivery отсутствует. Не переносить isolated startup показатели на полноценный цикл. |
| K9 | Подтверждён локально | Durable queue cap 32, 500 listings/16 MiB, 1 MiB request, 5/chunk, 8 KiB ACK, 90d retention, retries/backoff, rotated diagnostics и hard deadlines. Real lifecycle after activation остаётся. |
| B1 | Заблокирован | Нет проверенного dataset/request limit и provider-side bounds. Offline ledger fails closed without proof. |
| B2 | Заблокирован | Free-tier record semantics документированы, но final charge по запросу и hard cap/negative balance не подтверждены. Не производить платные probes. |
| B3 | Заблокирован | Dashboard/32 snapshots за 04.12 доступны; billing GET 403, prod control DB не содержит quota ledger. Нет доказательной dashboard/snapshot/request settlement reconciliation. |
| B4 | Заблокирован | Локальные консервативные reservations, prior-month exposure/interlock, explicit proof/settlement, no duplicate POST и fail-closed покрыты тестами. Эксплуатационная безопасность 5000 требует B1–B3; расписание Bright Data остаётся выключенным. |
| W1 | Подтверждён локально | v66 в исходниках, weekly tests включают exact acquisition, housing-adjacent/demand, immutable acceptance/classification/binding/revisions at cutoff, credit/yield/carryover, partial/unknown. Production v60. |
| W2 | Подтверждён локально | Sunday 20:00 Asia/Phnom_Penh and exact cutoff, single delivery owner, restart/dedup, no preactivation backfill, ambiguity handling в fixtures. Реальное окно при v60 невозможно. |
| W3 | Заблокирован | v66 и её weekly scheduler отсутствуют на VPS; actual scheduled report/Telegram receipt невозможны без утверждённого release. Stub delivery не заменяет реальную доставку. |
| F1 | Подтверждён локально | 123/1706 backend, 15/196 frontend, 10 command exit 0; предупреждения frontend описаны выше. |
| F2 | Подтверждён | Одно независимое ревью Jason 01a24994-c47b-7ea2-b177-56d0a502f0f2 завершено, verdict FAIL по K2; остальные критерии без подтверждённых локальных блокирующих дефектов. Канонический статус обновлён. |

## Независимое ревью и решение

Jason `01a24994-c47b-7ea2-b177-56d0a502f0f2`, завершено 06.12, FAIL по K2. Все четыре прежних дефекта v66 закрыты в проверенном коде (acceptance time, cutoff classification/bindings, revision history); подтверждены demand coverage indication, Sunday boundary, persistent retry/ambiguous-send protection. Остальные локальные критерии без новых воспроизводимых блокирующих дефектов. Reviewer переиспользовал итоговый прогон, не менял код и не обращался к production.

P1 K2 — фактическая пагинация отсутствует, при неполном feed сохраняется безопасный отказ вместо частичной доставки. Неизвестен публичный механизм продолжения; исправление без новых source-backed доказательств означало бы угадывание протокола и существенную переработку collector. Зафиксировать как эксплуатационный блокер K1/K2 и вынести на рассмотрение владельца. Потребуется ограниченная проверка поддерживаемого source pagination (или доказуемо полной выдачи) и только затем изменение, если необходимо. Не отключать строгую полноту и лимиты ради прохождения теста.

Два побочных замечания (P2 demand bindings и P3 frontend lint/chunks) записаны в [BACKLOG.md](../BACKLOG.md). Они не блокируют текущий локальный v66. Реализация не начата.

**Итог: 18/18 критериев получили статус: 1 подтверждён, 7 подтверждены локально, 10 заблокированы. Gate C — NO-GO для эксплуатационного запуска и Gate D.** Приёмка как ограниченная задача завершена, готовность функционала к следующему этапу не подтверждена. Требуется решение владельца по K1/K2 и отдельно согласованный выпуск v66/активация для live schedule/receipt/resource/Telegram acceptance. Bright Data остаётся заблокирован до доказательной проверки лимита/settlement и reconciliation с существующим User key. Необходимые сведения о billing нельзя подтвердить из доступного источника без расширения разрешений; новый аккаунт и покупка кредитов исключены.

Код, live database, приватные файлы и production не менялись; новых provider requests и Telegram sends не выполнялось. Сохранён dirty tree; финальные проверки выполнены один раз. Не переходить к Gate D.
