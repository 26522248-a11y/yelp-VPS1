# Kiến trúc — Yelp Agent v2

Một SQLite WAL là nguồn sự thật; CLI và daemon chỉ là hai cách chạy cùng một engine.
Không còn Recon → Action, không handoff Chrome, không lease hai đồng hồ.

## 1. Thực thể

| Thực thể | Nơi lưu | Vai trò |
|---|---|---|
| `items` | `bridge.db` | Một việc = (account, target). `state`, `attempts`, `mutated`, `payload_json`, `result_json`, `drift_json`, `next_run_at` |
| `accounts` | `bridge.db` | Tài khoản + `city/tz/locale/metro`, `sticky_proxy_id/proxy_session`, `profile_dir`, `profile_json/home_address`, `persona_json`, `review_count`, `link_attempts`, `strikes`, `quarantined_at` |
| `targets` | `bridge.db` | Quán: `biz`, `city`, `category`, `hours_json`, `review_count` (từ `observe --enrich`) |
| `observer_checks` | `bridge.db` | Cohort 1/3/7/30 ngày cho mỗi `review_encid`, `config_tag` không chứa email |
| `review_history` | `bridge.db` | Sự thật vĩnh viễn cho cặp (account,target): `verdict` created/already, `encid`, `rating`, `text_hash`, `posted_at`, `latest_bucket` + 4 cột T+30 phi-PII `style/account_tier/geo_rank/auth_mode`. `clean`/archive không bao giờ chạm bảng này |
| `kv` | `bridge.db` | `PAUSED`, `sheet:synced:<email>`, pacing proxy |
| Chrome profile | `agent/data/profiles/<sha1(email)>` | Cookie/session thật; không xoá |
| Event/run | `agent/data/logs/events-YYYY-MM-DD.jsonl` | Append-only, đã redact |

## 2. Trạng thái item

| Từ | Sang | Điều kiện |
|---|---|---|
| `PENDING` | `RUNNING` | `claim()` trong 1 transaction `BEGIN IMMEDIATE`; không có item `RUNNING` khác cùng account |
| `RUNNING` | `DONE` | Có `encid` (body hoặc redirect `review_share`) / reconcile thấy bài đã có |
| `RUNNING` | `DEAD` | Drift, permanent error, `needs_email`, hết `action.maxAttempts` |
| `RUNNING` | `PENDING` | Lỗi retryable (backoff) hoặc cooldown (refund `attempts`) |
| `RUNNING` | `PENDING` | Startup recovery khi process trước chết (`recoverRunning()`) |
| `DEAD` | `PENDING` | Chỉ khi `retry-dead` có chủ đích |

Bất biến: `UNIQUE(account,target)` + `idem_key` chống trùng; `DONE` là terminal; `mutated = 1`
được đặt ngay trước khi bấm Post, và lần chạy lại bắt buộc gọi `listMyReviews`.
`bridge.complete()/bridge.dead()` tự ghi `review_history` (kể cả verdict `already`) nên
lịch sử cặp đã đăng sống độc lập với vòng đời item.

## 3. Một đường trace end-to-end

```
agent/bin/cli.js run --limit 1
  → src/cli/context.js            load config, mở bridge.db (WAL), dọn pid stale
  → src/engines/runner.js         lấy agent.lock, startup recovery, prune log/snapshot
      → src/state/bridge.js       claim() PENDING → RUNNING (attempts+1)
      → src/engines/execute.js    validate → account/proxy → policy.preflight
                                  (activeHours, account/target cooldown, IP-subnet, graph, quarantine)
                                  → policy.preflightInfraGate (pin/health, state-cluster, observer gateway,
                                    exact-IP//24 trên cùng target) TRƯỚC khi mở Chrome
          → src/adapters/yelp.js  openProfile (login in-place nếu cần)
                                  → reconcile guard (nếu attempts>1 hoặc mutated=1)
                                  → _browseJourney: search → /biz → form
                                  → _selectStar (CDP mouse) → gõ text → Post
                                  → _networkTap bắt CreateReview / redirect
          → src/ops/hygiene.js    close 3s → taskkill /T /F, prune cache profile
          → src/ops/notify.js     (sau khi Chrome đóng) review_done/review_already + link/text
          → src/ops/sheetSync.js  profile snapshot + tab `Bài đăng` (1 dòng/encid)
      → src/state/bridge.js       DONE + review_history + scheduleObserverChecks(1/3/7/30)
  → src/engines/observer.js       (sau cohort) đọc bucket ẩn danh, cookies = []
```

## 4. Auth & magic link

- Mỗi job mở đúng một Chrome persistent profile. Nếu profile đã đăng nhập → dùng luôn;
  nếu `/login` → cold login **trong cùng Chrome**; nếu probe không kết luận → retryable.
- Magic link = exit bẩn. `accounts.link_attempts` tăng theo tài khoản. Nếu còn lượt và xoay
  được exit cùng vùng (state/`-city-`, có `exitGeo.verify`) → pin exit mới, `LINK_ROTATE_RETRY`
  backoff 30–36 giây (+ jitter). Chạm trần `linkMaxAttempts = 10` hoặc không xoay được →
  `accounts.state = 'needs_email'`, item `DEAD (NEEDS_EMAIL)`. Không tự reset budget.

## 5. Pacing & graph

- Circadian: chỉ chạy trong `policy.activeHours` (mặc định 8.5–22 theo tz account), ngoài
  cửa sổ -> defer `OUTSIDE_ACTIVE_HOURS`; `--ignore-active-hours` bỏ qua (vẫn giữ trần
  magic-link 10 lần cùng geo).
- Account: 18–36h giữa 2 bài; 3 `DONE`/7 ngày cho nick dày, 2/7 ngày cho nick mỏng
  (`review_count <5` hoặc `age_days 1–179`; `age_days=0/null` không miễn).
- Target: `<30` review → 48–96h; `30–150` → 12–24h; `>150` → 6–12h. Trần 7 ngày
  (burst) 2/4/7 và trần 30 ngày (sustained) 5/10/20 theo bậc quán, khử trùng cặp.
  Quán `<20` review chỉ nhận nick dày cùng metro, trừ `--allow-small-target`.
- Infra: `ipCollisionWait` chặn 2 nick khác nhau dùng exact-IP trong 14 ngày hoặc cùng
  `/24` trong 72h — **chỉ khi cùng target** (khác quán không tính). `exitIp` rỗng =
  cho qua; gate không gọi mạng và không phạt health proxy.
- Quarantine (observer): **≥2 `encid` khác nhau** rơi bucket xấu ->
  `accounts.state = 'quarantined'` kèm `quarantined_at` (đồng thời cập nhật
  `hidden_rate`/`strikes`). Một bài NR đơn lẻ -> nghỉ 14 ngày (nick mỏng) / 5 ngày
  (nick dày) với `ACCOUNT_NR_COOLDOWN`. `targetNrrSpikeCheck` đếm `DISTINCT encid`
  filtered trong 7 ngày, `>2` -> `TARGET_NRR_SPIKE`. `infraStreak >= 5` ở runner là mạch
  ngắt mềm khác: dừng vòng hiện tại, không quarantine account. `policy.checkGraph` vẫn là
  chốt cuối trước khi mở form.
- `policy.checkGraph(db, account, target, legacyData)` — một truy vấn SQL:
  1. quán nhỏ `<50` review: tối đa 2 target dùng chung với một peer;
  2. lockstep 72h: peer đã/đang làm target và cùng đăng quán khác với account trong 72h;
  3. near-biclique: `deg >= 3 && onAlias >= 3 && density > 0.5`.
  Target `review_count >= 100` được bỏ qua (`skipped: large_target`).

## 6. Observer

- Pool riêng, cùng gateway hostname với pool đăng bài bị `CONFIG_ERROR` trừ khi
  `observer.allowSharedGateway: true` (khi đó trả `warnings: ['shared_gateway']`).
- `enrichMany`: cache-hit 0 request; miss thì 1 batch resolve + 1 batch feed cho mỗi chunk
  5–8 alias (`observer.batchSize`, mặc định 6), keep-alive theo exit; 429/lỗi cục bộ hạ
  chunk về 1 trên exit khác.
- `runDueChecks`: group due row theo `business_alias`, gom unique `encid`, gọi
  `verifyEncids(alias, encids)` một lần/quán; tối đa `min(số exit, 4)` worker. Kết quả
  ghi cho mọi cohort row, feedback/notify một lần/encid; bucket `unknown` không ghi
  `checked_at`; báo cáo kèm `coveragePct` thay vì im lặng coi là sống.
- Chuyển lần đầu sang `notRecommended`/`removed` -> Telegram `review_nr`/`review_removed`.
- `cookies = []` là bất biến.

## 7. Log, backup, phục hồi

- `VACUUM INTO` tạo backup nguyên tử; tự chạy trước migration phá huỷ (bỏ qua `:memory:`).
- Log event/run append-only JSONL; `redactDeep` che password/cookie/session/proxy auth.
- `Runner` prune JSONL + drift snapshot cũ hơn `log.retainDays` (mặc định 14) mỗi lần khởi động.
- SIGINT/SIGTERM: ngừng claim, đóng Chrome (graceful 3s → kill tree), job dở về `PENDING`,
  giữ `mutated = 1`, xoá `agent.lock`.

## 8. Ưu tiên cấu hình

`DEFAULTS (src/core/config.js) < config.yaml < biến môi trường < CLI flags`

Config sai kiểu/khoá lạ bị từ chối ngay khi boot (`strict schema`). Env:
`AGENT_DATA`, `AGENT_PROXIES`, `AGENT_CONFIG`, `AGENT_HOOK_COMMAND`, `AGENT_OFFLINE`.

## 9. Nguyên tắc vận hành

- **Một entrypoint**: `agent/bin/cli.js`; daemon chỉ là vòng lặp gọi cùng engine.
- **Fail loud**: lỗi phân loại thành mã rõ (`SCHEMA_DRIFT`, `CHALLENGE_BLOCKED`, `NEEDS_EMAIL`…),
  kèm snapshot đã sanitize.
- **Không xoay IP khi bị thách thức**: giữ sticky exit, đặt cooldown.
- **Home cố định**: `accounts.metro` là neo; đổi metro bị chặn (`ACCOUNT_GEO_UNPINNED`).
- **Đo hậu kiểm**: mỗi review thành công sinh 4 cohort; báo cáo sống sót loại `unknown`.
- **Dừng an toàn**: `pause`, `PAUSED_NEEDS_HUMAN`, kv `PAUSED`; không có breaker/lease.

## 10. Sinh nội dung (gen)

`src/core/genReview.js` gọi LLM (OpenAI-compatible, `LLM_API_KEY`) và rút theo 4 persona
weighted: quick 25% / standard 45% / detailed 20% / enthusiastic 10%. Độ dài lấy từ
`sampleLongTailWordTarget`: 50–220 từ (25% 50–70, 55% 75–125, 20% 130–220; trung vị
~85–105), 1–2 đoạn. Prompt chèn 1–2 `concreteAnchorsForCategory` theo ngành. Lint theo
style + chống trùng (mở đầu cấm, cliché, 6 từ đầu, Jaccard ≥ 0.40), chặn 6 cụm sáo và
tên nhân viên bịa. `--rating auto` rút 60% 4★ / 40% 5★; `--rating 4/5/3` tường minh luôn
thắng auto; prompt 4★ bắt buộc một nitpick. Nội dung sinh **trước** khi seed:
`gen --out` ghi `alias|1|rating|text`, `--text auto` chỉ cho batch ≤ 3.

## 11. Sheet export

`src/ops/sheetSync.js` ký JWT RS256 từ service-account key (giữ Buffer thô trước `b64url`)
→ OAuth token. Tab `Tài khoản` dùng layout **13 cột A–M**: A=email, B=password,
C=Tên profile/URL profile Yelp, D=class auto `vip`/`normal`/`Trắng`, E=reviews, F=photos,
G=friends, H=`Trạng thái` (`Sai pass`/`Valid`/`Used`), I=`Phiên` (cookie string),
J=`Home address`, K=`Current location`, L=`Inferred address`, M=`Đã review map`
(tên quán đã map hoặc trống). Cột legacy `Đã đăng` đã bỏ. Trạng thái: `Sai pass` cho
dead/banned/closed/removed/needs_email/invalid hoặc precheck invalid/closed/link; `Used` khi
có review map/đã dùng review; còn lại `Valid`. Row được sort `vip → normal → Trắng`.
Sau mỗi enrich, engine đẩy snapshot một lần sau khi Chrome đóng; lỗi auth trả `CONFIG_ERROR`
kèm `hint` (key thu hồi / spreadsheet chưa share cho `client_email`). Nick `state=valid`
chưa có dòng được tự append; tab `Bài đăng` tự tạo, 1 dòng/review (encid) và update
bucket/link sau observer. Telegram review events (`review_done`/`review_already`/`review_nr`/
`review_removed`) được gửi sau khi Chrome đóng.

## 11.1 Fast precheck 2 tầng (schema v13)

- `src/precheck/worker.js` + `bw-blocklist.js`: warm Chrome worker port từ repo
  `yelp-credential-validation` — mint hCaptcha token + encoded login POST, 1 sticky
  GeoNode session/chunk 250 dòng, capture cookie jar chỉ khi `valid` (`success:true` +
  `zss>=20` + `GET /profile` 200); public output redacted, cookie đi qua secret file tạm
  rồi import vào ledger và xoá.
- `src/precheck/run.js`: orchestrate worker pool liên tục (`--workers` tối đa 16; chunk burn/xong
  giải phóng slot ngay, không chờ cả wave; session sạch tái sử dụng cho job kế trong pool tới
  `MAX_SESSION_POSTS=220`/`MAX_SESSION_AGE_MS=20m`, mỗi job vẫn chạy canary lại; `probeExit` bỏ
  qua `exit_ip_hash` đã burn trong 3 ngày + thử tối đa 16 session, backoff 2→30s khi burn liên
  tiếp; dedupe Sheet đọc toàn cột A `!A1:A`), proxy health probe,
  dedupe Sheet/DB/ledger/file, ghi `precheck_runs`/`precheck_results`/`enrich_queue`, guard
  `link > 15%`; verdict `link/unable/error` không bao giờ map thành invalid.
- `validate --precheck-run <runId>` inject cookie precheck vào CDP trước `/profile`; nếu
  session hợp lệ đánh dấu `authMode=cookie_reuse`, nếu không fallback login thường.
- CLI `pipeline run` = precheck → **validate** (cookie_reuse/fallback login) chỉ queue valid →
  sync Sheet; chỉ dùng khi chủ đích muốn nhánh validate, KHÔNG phải bước enrich mặc định sau
  precheck (mặc định là `enrich-fast`, mục 11.2). `validate` chỉ lưu stats + session +
  `home_address`, không sinh `geoProfile`/`currentLocation`/`inferredAddress` → cột K/L Sheet
  trống nếu chỉ đi validate. `pipeline status` đọc ledger. Schema `user_version=13` (backup tự
  động v12 trước migration).

## 11.2 Fast enrich không login (offline-first + public userid)

- `src/core/yelpCookieGeo.js` thuần offline: parse cookie Yelp (string hoặc cookie jar CDP)
  → `sessionLocation` (cookie `location` + ZIP nếu có), `browserClock` (`OptanonConsent`:
  GMT offset/tên vùng/landingPath + kiểm tra `tzMatchesState`), `recentLocations`
  (`recentlocations` split `;;`), cluster inferred metro + confidence (`HIGH/MEDIUM/COLD`),
  `device` (`wdi` hex-float + `bsi` page count/age), `triage` (`PASS/FAIL_TZ/WARN_STATELESS/
  WARN_DISPERSED/COLD`). Không network, không trả cookie/token thô.
- `src/ops/fastEnrich.js` (`enrich-fast`): đọc cookie valid từ ledger precheck → geo offline
  → gọi `GET /user_details?userid=<USER_ID>` qua pool observer (không gửi cookie account) để
  lấy review/friend/photo/name/avatar/elite/class → lưu `profile_json` (`currentLocation`,
  `inferredAddress`, `geoProfile`) + cập nhật account geo còn thiếu. Nếu bất kỳ bước nhanh
  nào fail (không có cookie/userId/public fetch/parse lỗi) → fallback `validate` cũ
  (`--recheck --no-sheet --precheck-run`), có thể tắt bằng `--no-fallback`.
  Precheck worker lấy `userId` từ link `user_details?userid=` trong HTML `/profile` (request đã
  có sẵn để check status 200) → `run.js` upsert account valid đầy đủ (`pass`, `state=valid`,
  `profile.profileUrl`, `session={cookies}`). `enrich-fast` (kèm `--accounts <file>` để bù ledger
  cũ) ghi cookie ledger vào `session` (cột Phiên), lưu geo offline (`geoProfile`,
  `currentLocation`, `inferredAddress`) và nếu có `userid` thì gọi public lấy stats/name/class.
  Thiếu 1 trong 2 vẫn `tier=fast, ok=true` (`reason=no_user_id`/`geo_*`); chỉ fallback
  `validate` khi cả geo lẫn userid đều thiếu hoặc public fetch lỗi (trừ `--no-fallback`).
  Sync Sheet `append:true` (tự thêm dòng mới); nick thiếu K/L bù bằng `profiles --reconcile-sheet`.
- `profiles --reconcile-sheet [--dry-run]` backfill geo offline cho account đã có cookie
  session/ledger (fill `Home address` best-effort nếu trống, `Current location`,
  `Inferred address`), migrate layout Sheet cũ (bỏ `Đã đăng`, đưa `Đã review map` ra M),
  chuẩn hoá class/status, sort `vip → normal → Trắng`, giữ legacy row không mất dữ liệu.

## 11.3 Style & vận hành Sheet `Tài khoản`

- Header navy chữ trắng in đậm, freeze hàng 1 + cột A, độ rộng cột riêng, viền ngoài 2px +
  viền trong 1px, zebra hàng chẵn; `Phân loại` và `Trạng thái` có màu pastel tương phản.
- Password/cookie dùng `CLIP`; email/tên/địa chỉ/map dùng `WRAP`.
- Khi cần làm sạch lại dữ liệu Sheet: `profiles --reconcile-sheet --dry-run --json` trước,
  rồi `profiles --reconcile-sheet --json` (DB backup trước nếu có thay đổi lớn).

## GPMLogin posting driver (2026-12-20)

- Posting flow (run/post/batch/daemon) opens the account's GPMLogin profile instead of local Chrome when `posting.driver: gpmlogin`. Precheck/validate keep local Chrome and `browser/loginfarm.js` is unchanged.
- `browser/gpmlogin.js`: MCP Streamable HTTP client (`127.0.0.1:9495/mcp`, bearer token from `GPMLOGIN_TOKEN` or `agent/data/gpmlogin.json`), private CDP handle (send/sendS/ev/on/close over `websocket_debugging_url`), `setupLane` with no fingerprint overrides (GPMLogin owns the fingerprint), `checkSessionWithSeed` (inject cookies -> /profile -> /user_details -> capture), `openProfileForPosting` (session-only, no password login).
- `browser/sessionSeed.js`: DB `accounts.session_json` -> Sheet column I (only when DB lacks a live session) -> `precheck_results.cookie_json`; ms->s expiry conversion; fingerprint compare.
- `browser/gpmloginProfiles.js`: `agent/data/gpmlogin-profiles.json` mapping email -> profileId/status/ownerPid/last_proxy_hash/engagements; atomic writes; orphan cleanup by dead ownerPid only.
- `browser/gpmloginEngagement.js`: +1/+3/+5/+7 day light interaction (home + scroll + /profile, no clicks), retried next day once on failure.
- `runner.js`: worker pool of `posting.concurrency` engines/adapters (offline/mock stays sequential); SQLite claim already blocks two RUNNING items for the same account.
- Failure codes: `GPM_SESSION_FAILED` (exact message in `gpmlogin.sessionFailureMessage`, item PENDING), `GPM_INFRA` (unreachable/crash/ProxyCheckFailed), `GPM_TZ_MISMATCH`. All keep the item PENDING; no delete_profile call is ever made.

### Strict geo matching (2026-12-20)

- Account selection: `seed.requireSameMetro: true` (config.yaml) restricts seeding to accounts in the same metro as the target (`sameArea`/`placeKey`); targets without a city are skipped; `policy.preflight` blocks `METRO_MISMATCH` at run time. Legacy cross-metro requires `requireSameMetro: false` + `allowCrossMetro: true`.
- Proxy selection: `agent/src/net/proxyMatch.js` matches the exit geo (live through the exit: ipinfo region/city/timezone/ip) against the account city/metro/tz. `execute._resolveGpmProxy` runs before preflight on the GPMLogin path: keeps a pinned proxy only if it still verifies, otherwise picks the least-used matching proxy from the pool, auto-pins `sticky_proxy_id` and `last_ip`. No matching exit -> `PROXY_GEO_MISMATCH` (item PENDING, never uses a wrong proxy). `identity --action import --auto-pin` / `identity --action pin` use static state/city tokens first and live verification for country-only pools.
