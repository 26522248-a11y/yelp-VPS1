# AGENTS.md — vận hành Yelp Agent v2

> Đọc file này trước mọi thao tác. Sau đó đọc `REQUIREMENTS.md` (đặc tả yêu cầu),
> `README.md`, `ARCHITECTURE.md`, `systemdesign.txt` (walkthrough chi tiết),
> và chạy `node agent/bin/cli.js status --json`.
> Repo: `C:\Users\Administrator\yelp-VPS1-test`. Mọi lệnh chạy từ repo root.

## 0. Cấu trúc hiện tại

```
agent/bin/cli.js        # entrypoint duy nhất
agent/bin/daemon.js     # worker 24/7
agent/src/engines/execute.js   # engine duy nhất (auth + journey + submit)
agent/src/engines/runner.js    # vòng lặp tuần tự + lock + graceful shutdown
agent/src/engines/observer.js  # đọc bucket ẩn danh, enrich batch, cohort
agent/src/engines/daemonEngine.js # wrapper mỏng quanh Runner (serve loop + snapshot/health) — dùng chung pool/engagement/stopOrphans với CLI
agent/src/state/bridge.js      # SQLite 4 bảng + kv + review_history (v11)
agent/src/core/policy.js       # activeHours, cooldown, graph SQL, quarantine
agent/src/core/logger.js       # JSONL append-only (events/runs)
agent/src/ops/hygiene.js       # kill cây Chrome, dọn cache/lock/log
agent/src/ops/sheetSync.js     # Google Sheets: layout 13 cột A-M, sync/reconcile, status, offline geo backfill (JWT RS256)
agent/src/ops/fastEnrich.js    # enrich-fast: cookie offline + public user_details (không login), fallback validate
agent/src/core/yelpCookieGeo.js # parse cookie Yelp offline -> sessionLocation/recent/inferred/triage
agent/src/adapters/yelp.js     # YelpAdapter facade (GQL wire + auth + policy)
agent/src/adapters/yelp/       # browser.js (journey/form/submit) + gql.js + dom.js
agent/src/core/genReview.js    # sinh review qua LLM; 4 persona quick/standard/detailed/enthusiastic
agent/src/core/types.js        # JSDoc typedefs (tsc --noEmit, không runtime cost)
agent/src/content/timing.js    # sampleTimeVisited (nguồn duy nhất cho timeVisited)
agent/src/browser/             # Chrome/CDP/login farm; tunnel qua net/pool openTunnel
agent/test/helpers.js          # fixture dùng chung
agent/test/*.test.js           # bridge, observer, policy-seed, execute-runner, adapter-yelp, cli-ops, integration, gen-review, fast-enrich
config.yaml                    # cấu hình duy nhất (strict schema)
_local/                        # proxy pool + archive lịch sử (gitignored)
```

## 1. Hệ thống là gì

Một engine duy nhất: `Runner` nhận lock, chạy startup recovery, claim từng item `PENDING`,
gọi `ExecuteEngine.runJob()` (mở đúng 1 Chrome, auth in-place, reconcile guard, journey, submit),
rồi ghi `DONE` / `DEAD` / `PENDING`. Không còn Recon → Action, không handoff Chrome, không lease.

- CLI một lệnh = một JSON khi có `--json`; log ở `<dataDir>/logs/`.
- Worker 24/7: `agent/bin/daemon.js` → `DaemonEngine` (wrapper mỏng) → cùng `Runner` với CLI: pool `posting.concurrency`, stopOrphans + engagement tick mỗi vòng (offline/mock tuần tự 1).
- Kiến trúc chi tiết: `ARCHITECTURE.md`.

## 2. Luật cứng

1. Không chạy `--all` khi chưa `--dry-run`. Mặc định luôn là `--limit 10`.
2. Mọi lệnh phải có `--json`. stdout chỉ 1 object JSON.
3. Không sửa `agent/data/bridge.db` bằng tay. Chỉ dùng `retry-dead`, `reset`, `clean`, `backup`.
4. Không commit/in ra: `agent/data/`, `_local/`, cookie/token/proxy credential.
5. `PAUSED_NEEDS_HUMAN` là chốt an toàn: chỉ xoá sau khi đọc log + `status --json`.
6. Sửa code theo mục 6 (checkpoint → sửa → test → rollback nếu fail).
7. Chỉ có **một entrypoint** `agent/bin/cli.js`; không tạo lại `recon.js`, `action.js`,
   `orchestrator.js`, `identity.js`, `baseline.js`, `graph.js`, `session.js`.
8. Test/kiểm chứng phải dùng `--data <thư mục tạm>` hoặc DB `:memory:`. **Không mở DB thật**
   trong lúc kiểm thử.

## 2.1. SOP 1 job thật

```powershell
# 1) nạp việc (tự enrich target nếu thiếu)
node agent/bin/cli.js seed --accounts <file> --alias <A> --rating 5 --text "<B>" --json

# 2) chạy thật
node agent/bin/cli.js run --limit 1 --json
```

Một lệnh cho 1 bài:

```powershell
node agent/bin/cli.js post --alias <A> --rating 5 --text "<B>" --accounts <file> --json
node agent/bin/cli.js post --alias <A> --rating 5 --text "<B>" --accounts <file> --dry-run --json

# tự sinh nội dung bằng LLM (không cần dán text)
node agent/bin/cli.js gen --alias <A> --count 2 --json        # xem thử, không ghi DB
node agent/bin/cli.js gen --alias <A> --count 3 --out targets.txt --json   # sinh sẵn
gen --out targets.txt -> batch --targets targets.txt (không gọi LLM trong lô đăng bài)
node agent/bin/cli.js post --alias <A> --rating 5 --text auto --accounts <file> --json
```

Một lệnh cho batch:

```powershell
node agent/bin/cli.js batch --accounts <file> --targets <file> --limit 3 --json
# batch --text auto chỉ cho --limit <= 3; trên 3 phải pre-generate bằng gen --out
```

`--text auto` = mỗi target được LLM viết 1 bài trước khi seed (sau enrich, kèm category/city/
persona/visit moment), rút theo 4 persona
(quick 25% / standard 45% / detailed 20% / enthusiastic 10%; dải từ 25-400, style chi tiết
nằm trong `config.yaml` mục `gen.styles`). Cần `LLM_API_KEY` trong env. Dry-run **không**
gọi LLM (đánh dấu `gen: deferred` để giữ bất biến 0 mạng).

`--dry-run` là plan-only: 0 Chrome, 0 mạng, 0 ghi DB, 0 lockfile.

## 3. Bảng lệnh

| Lệnh | Việc | Ghi chú |
|---|---|---|
| `status --json` | hiện trạng + next | read-only |
| `doctor --json` | preflight môi trường | `--probe` test proxy; check `fusion` không in key |
| `backup [--out <path>] --json` | snapshot WAL bằng `VACUUM INTO` | mặc định `<db>.v1-backup-<ts>.db` |
| `seed ...` | nạp accounts/targets → item `PENDING` | idempotent, auto-enrich |
| `seed --alias A --text B` | job lẻ | không cần targets file |
| `post --alias A --rating 5 --text B [--accounts f] [--dry-run]` | seed + chạy 1 bài | 1 chạm; `--text auto` = LLM viết |
| `gen --alias A --count N [--out F] [--hint "..."]` | sinh N review theo 4 persona | không Chrome/DB; cần `LLM_API_KEY`; `--out` ghi `alias\|1\|rating\|text` |
| `precheck --accounts f [--skip-lines N] [--limit N] [--workers 1-16] [--chunk N≤1000] [--provider auto|socksnode|geonode] [--no-dedupe] [--dry-run] [--reveal]` | fast credential precheck: warm-Chrome workers, sticky session/chunk, ledger SQLite + cookie capture | `--skip-lines 249` để bắt đầu dòng 250; verdict `valid/invalid/closed/link/unable/error`; guard dừng link >15%; không đánh dấu invalid cho link/unable. Worker pool liên tục (burn/xong giải phóng slot ngay), session sạch tái sử dụng cho job kế tới ~220 POST/20 phút; bỏ qua exit `ip_hash` đã burn trong 3 ngày + backoff 2→30s khi burn liên tiếp; dedupe Sheet đọc toàn cột A. Mặc định SocksNode; chủ duyệt thử `--provider geonode` khi burn cao |
| `pipeline status --run id [--reveal]` | đọc ledger precheck (read-only) | `pipeline run` đã bỏ (sau precheck dùng `enrich-fast --precheck-run <id> --accounts <file> --json --timeout-ms 3600000`). `validate --precheck-run <id>` vẫn dùng cookie ledger; **KHÔNG sinh `geoProfile`/K/L** trên Sheet |
| `enrich-fast [--precheck-run id] [--accounts f] [--email e] [--limit N] [--no-fallback] [--no-sheet] [--dry-run] [--reveal]` | enrich nhanh ưu tiên **không login** (ưu tiên sau precheck): parse cookie ledger offline → geo + (nếu có userid) gọi `user_details?userid=` công khai lấy review/bạn bè/ảnh/name → lưu profile + `geoProfile` (`currentLocation`, `inferredAddress`, đổ cột K/L) | chạy ngay sau precheck: `--accounts <file>` tự upsert dòng valid từ ledger vào `accounts` (pass từ file, state=valid); chưa có `profileUrl` → geo-only `tier=fast, reason=no_user_id` (không fallback login); lỗi khác mới fallback `validate` (trừ `--no-fallback`); sync Sheet `append:true`; không gửi cookie account ra public fetch, không in cookie/token |
| `validate [--email e \| --accounts f] [--limit N≤1000] [--concurrency 1..10] [--validate-proxies f] [--dry-run] [--no-sheet] [--force-cold] [--sync-geo] [--recheck] [--no-promote] [--full-assets]` | chỉ credential validation: login/reuse + enrich profile + auto geo/pin (50 bang + DC) | 1 dòng = 1 browser = 1 proxy A; mặc định `--accounts` 500 dòng, concurrency 1 (single); `--skip-validated` mặc định bật, `--recheck` để chạy lại; nick mới promote `tmp/validate-<sha1>` (strip cache) → `profiles/<sha1>`, `--no-promote` xoá tmp; `City, ST` ngoài metro lưu tz bang, không fallback NY; sheet batch 25 + cache OAuth; mask email/address mặc định (`--reveal`); tôn trọng pause/lock/infra gate; daemon đang sống → tự POST `/shutdown`, chạy xong tự spawn lại (kể cả lỗi) |
| `batch --accounts f --targets f [--limit N] [--text auto] [--dry-run]` | seed + chạy batch | 1 chạm |
| `run --limit N [--dry-run]` | chạy item `PENDING` | engine duy nhất |
| `inspect --id <id>` / `--snapshot` | soi item / drift | có event JSONL |
| `retry-dead --state DEAD --limit 3` | mở khoá item `DEAD` | reset `link_attempts` cho account needs_email |
| `clean --auto --json` | recovery + prune file retention + backup + checkpoint | JSONL dọn theo `log.retainDays`; không VACUUM khi active |
| `proxies --action status/ensure/fetch` | SocksNode + pool | không lộ key |
| `observe --enrich/--verify/--report` | enrich batch / cohort; `--enrich` báo `source`/`citySource` | pool observer riêng; Fusion key: env hoặc `agent/data/fusion.json` |
| `pause --reason "..."` / `resume` | dừng/tiếp | kv `PAUSED` |
| `identity --action pin/import` | ghim geo/proxy trên bảng accounts | `--auto-pin`, `--repin` |
| `import-done --from-stage <dir>` | import lịch sử v4 | ghi `DONE` |
| `profiles [--sync-sheet] [--reconcile-sheet [--dry-run]]` | snapshot profile + geo; `--sync-sheet` đẩy lên tab `Tài khoản` layout 13 cột A-M (B=pass, C=profile URL, D=class, E/F/G=review/ảnh/bạn bè, H=trạng thái, I=Phiên, J=Home, K=Current, L=Inferred, M=Đã review map) | `--append` cho dòng mới; **engine tự append nick `state=valid` còn thiếu + đẩy sau mỗi lần enrich**; `--reconcile-sheet` backfill geo offline từ cookie session/ledger, chuẩn hoá status/class, bỏ cột `Đã đăng`, sort `vip → normal → Trắng` |
| `daemon.js` | worker 24/7 | 1 SQLite, 1 vòng tuần tự |
| `health --json` | health daemon | fallback SQLite |
| `npm test` | test offline | phải xanh trước commit |

Flags chung: `--json --offline --data DIR --proxies FILE --config FILE --timeout-ms N --force-lock --allow-concurrent`.
`--offline` dùng mock adapter, không mạng/Chrome.

## 4. Exit code

| Exit | Ý nghĩa | Agent làm gì |
|---:|---|---|
| `0` | xong / không còn việc | `status`; nếu còn `PENDING` thì chạy batch nhỏ |
| `1` | config/usage/code | đọc `error.hint`, sửa config/flag; **không** retry mù |
| `2` | rate-limit / timeout | chờ backoff, giảm `--limit`/`--rate`, đổi proxy |
| `3` | `SCHEMA_DRIFT` | `inspect --snapshot` → sửa adapter → test → `retry-dead` |
| `4` | cạn proxy / session/account | `doctor --probe`; thay pool; re-auth; `retry-dead` |

Ưu tiên khi nhiều mã: `1 > 3 > 4 > 2`.

## 5. Bản đồ file theo lỗi

| Muốn đổi | Sửa file |
|---|---|
| API/DOM Yelp (GQL resolve/profile/verify) | `agent/src/adapters/yelp.js` |
| Journey/form/submit DOM | `agent/src/adapters/yelp/browser.js` |
| Luồng auth/journey/submit/error | `agent/src/engines/execute.js` |
| Claim/recovery/backoff/dry-run | `agent/src/engines/runner.js` |
| Pacing/cooldown/graph SQL | `agent/src/core/policy.js` |
| Máy trạng thái, claim, migration, backup | `agent/src/state/bridge.js` |
| Enrich batch/keep-alive/cohort | `agent/src/engines/observer.js` |
| Chrome close/cache/lock/retention | `agent/src/ops/hygiene.js` |
| Parse cookie Yelp offline → geo/inferred/triage | `agent/src/core/yelpCookieGeo.js` |
| Enrich nhanh (cookie + public `userid`, fallback validate) | `agent/src/ops/fastEnrich.js` |
| Sheet layout/reconcile/status/format/style | `agent/src/ops/sheetSync.js` |
| JSONL event/run | `agent/src/core/logger.js` |
| Proxy parse/health | `agent/src/state/proxies.js` |
| Seed/pairing | `agent/src/state/seed.js` |
| Sinh review (prompt theo persona, chống trùng) | `agent/src/core/genReview.js` |
| Login farm / Chrome / CDP | `agent/src/browser/loginfarm.js` |
| Debug 1 exit precheck (soft-block/route noise/tokfail) | `tools/precheck-diag.js` + `PRECHECK_DEBUG.md` |
| CLI/flags/exit code | `agent/src/cli/{args,commands,context,output}.js` |
| Config strict schema | `agent/src/core/config.js` + `config.yaml` |

Sau MỌI thay đổi: `npm test` và `node agent/bin/cli.js run --offline --limit 2 --dry-run --json --data <tạm>`.

## 6. Quy trình tự sửa lỗi

```powershell
git add -A
git commit -m "checkpoint before auto-fix"
# sửa tối thiểu
npm test
node agent/bin/cli.js run --offline --limit 2 --dry-run --json --data <tạm>
# nếu exit != 0 -> rollback
git reset --hard HEAD
```

Loop breaker: tối đa 2 lần tự sửa cùng một mã lỗi trong 1 giờ. Lần 3 → `pause --reason "loop breaker"`.

## 7. `SCHEMA_DRIFT`

```powershell
node agent/bin/cli.js inspect --snapshot --json
# data.meta.missing + data.head (đã strip script/style/svg/base64, che cookie/token)
# sửa adapter, KHÔNG sửa snapshot
npm test
node agent/bin/cli.js retry-dead --code SCHEMA_DRIFT --limit 3 --json
```

Snapshot: `agent/data/debug_snapshots/latest_drift.{html,json}`.

## 8. Trạng thái & bất biến

- 4 trạng thái: `PENDING`, `RUNNING`, `DONE`, `DEAD`.
- `claim()` chuyển `PENDING → RUNNING` trong 1 transaction; startup recovery đổi `RUNNING → PENDING`.
- `mutated = 1` trước khi bấm Post; lần chạy lại bắt buộc `listMyReviews` trước khi mở form (bỏ qua khi tắt guard).
- Magic link: `link_attempts` tối đa 10. Chạm trần hoặc không xoay được exit cùng vùng →
  `accounts.state = 'needs_email'` + item `DEAD (NEEDS_EMAIL)`. Chỉ `retry-dead` mở khoá.
- Graph: `policy.checkGraph` chặn overlap small-page >2, lockstep 72h, near-biclique;
  target `review_count >= 100` được bỏ qua.
- Guard reconcile: mặc định bật (`action.guard: true` / `--guard`). Tắt bằng `--no-guard`
  (hoặc `--guard=false`) để đi thẳng login -> review -> observe, không gọi `listMyReviews`
  trước khi submit; chỉ dùng khi chấp nhận rủi ro trùng bài.
- Nội dung review (`--text auto` / `gen`): sinh **trước** khi seed nên lỗi LLM = 0 Chrome, 0 request Yelp.
  4 persona theo weight: quick 25% (25-75 từ), standard 45% (75-160), detailed 20% (160-320),
  enthusiastic 10% (40-130, tối đa 2 dấu `!`). Validate theo style + chốt chống trùng
  (mở đầu cấm, cliché, 6 từ đầu, Jaccard ≥ 0.40). `batch --text auto` giới hạn `--limit <= 3`.
- Schema: `user_version = 14` (v13 ledger `precheck_runs`/`precheck_results`/`enrich_queue`; v14 thêm `precheck_sessions`, probe exit IPv4/US/tz + body-aware link gate/requeue). `items` KHÔNG có `session_json`/`recon_json`; có bảng bất tử
  `review_history` (verdict created/already, latest_bucket, style/account_tier/geo_rank/auth_mode) + `accounts.persona_json`/
  `quarantined_at` + `targets.category`. Migration luôn tạo đúng 1 backup (tag `v<current>`).
  Auth nằm ở `accounts.session_json`.
- `adapters.actionTransport` chỉ nhận `browser`; GQL create không page load bị chặn.
- `npm run typecheck` (`tsc -p tsconfig.json`, checkJs) phải 0 lỗi cùng với `npm test`.
- `retry-dead` mặc định GIỮ `mutated=1`, không gỡ needs_email; chỉ `--force-unmutate` /
  `--unlock-email` mới đổi. WorkerLock chỉ áp cho run/post/batch/daemon/clean --vacuum.
- `quarantined` là trạng thái bất biến qua `seed`; mở khoá bằng
  `identity --action unquarantine --email <e>`. `clean --auto` bỏ qua recovery/kill/cache
  khi WorkerLock còn sống (`skippedActiveWorker`).
- `--text auto` chạy 4 pha: enrich → chọn cặp → LLM (ngoài transaction) → commit atomic.
  Trần quán: small 2 / medium 4 / large 7 bài/7 ngày (burst), trần 30 ngày 5/10/20; quán `<20` review cấm cross-metro
  trừ `allowCrossMetroOnSmall: true`; jitter mở cửa 0–75 phút. Chrome đóng chờ process
  exit để flush cookie. Báo cáo `observe --report` có `byDimension` (authMode/geoRank/tier/style).
- v12.1 infra: `ipCollisionWait` chặn exact-IP 14 ngày / `/24` 72 giờ **chỉ trên cùng
  target**; `preflightInfraGate` kiểm pin/health, state-cluster (DC/MD/VA, NY/NJ, OR/WA,
  MO/KS, IL/IN, PA/NJ), observer gateway và IP trước khi mở Chrome — không gọi mạng,
  `exitIp` rỗng thì cho qua, không phạt health proxy. Đổi metro sau pin cần `--force-geo`.
- v12.1 target: quán `<20` review chỉ nhận nick dày (`review_count >=5`) cùng metro, trừ
  `--allow-small-target`; `targetNrrSpikeCheck` đếm `DISTINCT encid` filtered 7 ngày,
  `>2` → `TARGET_NRR_SPIKE`; nick mỏng cap 2 bài/tuần. 1 bài NR → nghỉ 14 ngày (mỏng) /
  5 ngày (dày); ≥2 `encid` NR → quarantine.
- v12.1 content: `concreteAnchorsForCategory` (neo ngành), `sampleLongTailWordTarget`
  50–220 từ (25% 50–70, 55% 75–125, 20% 130–220), chặn 6 cụm sáo + tên nhân viên bịa.
  `--rating auto` = 60% 4★ / 40% 5★; `--rating 3/4/5` tường minh luôn thắng auto;
  prompt 4★ buộc một nitpick.
- `policy.activeHours` (8.5-22 theo tz account) + `--ignore-active-hours`; magic-link vẫn
  tối đa 10 lần xoay exit cùng geo. Backup mặc định `<db>.backup-<ts>.db`.
- Observer cohort: `runDueChecks` group due rows theo `business_alias`, gom unique `encid`,
  gọi `verifyEncids(alias, encids)` **một lần/quán** (không phải một lần/review); kết quả
  ghi cho mọi cohort row, feedback/notify một lần/encid. Worker tối đa `min(exit,4)`.
- Sheet: tab `Tài khoản` dùng layout 13 cột **A–M**:
  `A=Tài khoản, B=Mật khẩu, C=Tên profile/URL, D=Phân loại, E=Review, F=Ảnh, G=Bạn bè,
  H=Trạng thái, I=Phiên(cookie), J=Home address, K=Current location, L=Inferred address,
  M=Đã review map`. Cột legacy `Đã đăng` đã bỏ. `H` chỉ gồm 3 giá trị:
  `Sai pass` (dead/banned/closed/removed/needs_email/invalid hoặc precheck invalid/closed/link),
  `Valid` (đúng pass, chưa dùng review) và `Used` (đã dùng review / có map review).
  D tự phân loại `vip` (reviews ≥4 hoặc friends ≥50) / `normal` (reviews ≥1 hoặc bạn ≥1,
  gộp legacy `Thường`) / `Trắng`; M lấy tên quán đã map từ `review_history`/`targets`.
  Dòng được sắp xếp `vip → normal → Trắng`. `profiles --reconcile-sheet [--dry-run]`
  backfill geo offline từ cookie session/precheck ledger (không login), chuẩn hoá status/class,
  migrate layout cũ và sort; `enrich-fast` điền geo + stats công khai cho account có cookie/userId.
- **Sau precheck ưu tiên `enrich-fast` (không login); `pipeline run` đã bỏ, không dùng `validate` mặc định.**
  Nhánh `validate` chỉ lưu stats + `session` + `home_address`, KHÔNG sinh
  `geoProfile`/`currentLocation`/`inferredAddress` → cột K/L trên Sheet trống nếu chỉ đi validate.
  Precheck lấy thêm `userId` từ HTML `/profile` (request đã có sẵn) rồi upsert account valid
  đầy đủ (`pass`, `state=valid`, `profile.profileUrl`, `session={cookies}`) → có sẵn Phiên +
  userid. `enrich-fast` ghi cookie ledger vào `session` (cột Phiên), lưu geo offline (K/L), và
  nếu có `userid` thì gọi public lấy stats (C/E/F/G/D); thiếu 1 trong 2 vẫn `tier=fast` với
  `reason=no_user_id`/`geo_*`; chỉ fallback `validate` khi cả hai đều thiếu hoặc public fetch
  lỗi. Sync Sheet `append:true`. Nick còn thiếu K/L → `profiles --reconcile-sheet [--dry-run] --json` (offline).
- `enrich-fast` có hard timeout mặc định 120s (`commandMs`) khi không truyền `--timeout-ms`;
  fallback validate tốn ~18s/nick nên luôn truyền `--timeout-ms 3600000` cho batch lớn (nếu
  không sẽ bị kill trước bước sync Sheet dù nhiều nick đã lưu DB).
- Output CLI `--json` rút gọn mảng dài còn 20 phần tử + `"…+N"`: đừng đếm từ `data.missing`/
  `data.rows`, dùng `summary.*` hoặc kiểm tra read-only riêng.
  Tab `Bài đăng` tự tạo, 1 dòng/encid (alias/account/rating/encid/trạng thái/posted_at/
  bucket/checked_at/link), update tại chỗ mỗi cohort.
- Telegram: `review_done`, `review_already`, `review_nr`, `review_removed`; có link Yelp +
  text review; `alerting.reviewOnly: true` chặn alert hạ tầng.

## 9. Model routing

| Việc | Model |
|---|---|
| giám sát, `status`, chạy batch, đọc log | model nhanh/rẻ |
| `SCHEMA_DRIFT`, sửa parser, điều tra lạ | model suy luận sâu (đọc `missing` + `head`) |
| quyết định `--all`, xoá dữ liệu, đổi proxy | người vận hành |

## 10. Vị trí dữ liệu

| File | Nội dung |
|---|---|
| `agent/data/bridge.db` | 4 bảng lõi + `kv` (WAL) |
| `agent/data/logs/agent-YYYY-MM-DD.log` | log chẩn đoán |
| `agent/data/logs/events-YYYY-MM-DD.jsonl` | event + run append-only, đã redact |
| `agent/data/debug_snapshots/` | drift snapshot đã sanitize |
| `agent/data/profiles/<sha1>` | Chrome profile theo tài khoản (không xoá) |
| `agent/data/PAUSED`, `PAUSED_NEEDS_HUMAN` | chốt dừng |
| `_local/pools/proxies.txt` | pool đăng bài (gitignored) |
| `_local/pools/observers.txt` | pool observer, khác ASN (gitignored) |
| `_local/precheck-cache/f<N>` | Chrome disk cache precheck theo worker slot (giữ ấm, không xóa) |
| `_local/archive/` | dữ liệu lịch sử đóng băng |

`config.yaml` không chứa secret. Lịch sử code cũ: tag `archive/pre-cleanup-c1b0dec`.

## 11. KHÓA CỨNG — các phần đã fix magic-link (KHÔNG ĐƯỢC ĐỤNG)

Chi tiết đầy đủ: `DO_NOT_REGRESS.md`. Tuyệt đối không revert các mục sau:

- **Fingerprint parity** (`precheck/worker.js` + `browser/loginfarm.js`): giữ defaults
  `hc=2, dm=4, tp=0, outer=900x700, screen=1920x1080x884x549, uaVer=159, uaFull=159.0.8154.59,
  uaPlatformVer=12.0.0, blink=''`; giữ UA-CH brands Google Chrome/Not/A)Brand 8/Chromium;
  giữ `FP_LEGACY_ENV` bỏ qua env cũ 158/1024x768. Không spoof pointer/hover qua Blink, không set
  lại `FP_*` trong HKCU Environment user `remote`.
- **Precheck canary** (`precheck/run.js` + `precheck/worker.js`): canary phải là credential row thật
  (`byEmail` lọc `!r.event`); chỉ `invalid|valid|closed` là sạch; route-noise/link_device/
  link_delivery/unable/error đều reject session, giữ nguyên pending rows + attempts. Worker
  `CANARY_FIRST` phải abort sau 1 POST nếu canary không sạch.
- **Burn gate** phải dùng decision thật (`recentOutcomes`), không dùng `posted`; giữ các gate
  `no_comparison_link2`, `early_no_comparison`, `link_ratio`, `link_streak` và
  `reuseSession` chỉ khi `!blockedSummary && res.code===0 && canaryClean`.
- **Retry/timeout**: giữ `MAX_SESSION_BURNS=30`; timeout precheck trong `cli/context.js` tối thiểu
  `1200000ms` (không quay lại 291s).
- Sau mọi thay đổi precheck phải chạy canary 6 row và yêu cầu `link=0 error=0`, đủ 6 verdict thật.
### 11.1 Cập nhật bắt buộc — synthetic canary (2026-12-16)

- **Canary KHÔNG dùng tài khoản thật trong ledger.** `precheck/run.js` sinh mới mỗi run:
  `precheck-probe-<random>@example.invalid` + password random, prepend đầu chunk, worker nhận
  `CANARY_FIRST=1`. Lý do: tài khoản invalid thật bị Yelp gắn cờ device-link/2FA sau nhiều lần probe
  (`mony_sarmiento@msn.com` trả `link_device` trên 4/4 exit mới sạch → `canary_not_clean` 100%,
  timeout). Không đổi lại canary sang account thật.
- **Timeout precheck có sàn 20 phút kể cả khi truyền `--timeout-ms` nhỏ**: `--timeout-ms 60000` bị
  clamp thành `1200000ms` trong `agent/src/cli/context.js`. Không bỏ clamp này.
- Kiểm chứng synthetic canary: 6 row `valid=1 invalid=5 link=0 error=0` (70s, run
  `pre-20261216160336-197772`); 10 row stream thật `invalid=10 link=0 error=0`, `sessionBurns=2`
  (116s, run `pre-20261216160521-5b9434`).
### 11.2 Cập nhật bắt buộc — fallback canonical khi encoded path route noise (2026-12-16)

- Yelp đổi routing: encoded path `/login/%6E%65%77%61%6A%61%78` có thể trả route noise
  ("We're sending a login link") cho mọi POST. Worker **không được** reject session với
  `canary_route_noise`; phải ghi `path_fallback` sang `/login/newajax`, đặt `paceRate=14`,
  `budget<=30`, reset `att=-1`, `noiseReloaded=false` rồi retry lại đúng row (kể cả canary synthetic).
- Canonical chạm budget 30 phải `abandonReason='canonical_budget'` + `blocked=true` để rotate exit.
- Kiểm chứng: run 10 row `pre-20261216163229-e4fc7a`: `invalid=10 link=0 error=0`, 149s, job log có
  `event:"path_fallback"`; trước fallback run `pre-20261216161951-988337` dính 6/6 `canary_route_noise` 0 verdict.
### 11.3 Tối ưu tốc độ + proxy (2026-12-16)

- **Fast canary**: canary-first route-noise trên encoded chỉ probe canonical 1 lần (`canary_path_probe`),
  không retry/reload/fallback loop; canonical cũng noise/link → reject ngay sau tối đa 2 POST, không reload.
- **Mint fail-fast**: widget có `error-callback`/`expired-callback`/`timeout-callback`; `execute()` bắt
  promise `.then/.catch`; poll cap `n>60` (12s ở 200ms), thoát ngay khi `window.__hcErr`. Không bỏ các callback này
  (tokFail treo 12s/lần là nguồn chậm chính).
- **KHÔNG dùng global `__fcErr`** (2026-12-21): Yelp/DataDome soft-block mọi POST ngay khi page có `window.__fcErr` (`We had some trouble sending a login link...`) dù hCaptcha token hợp lệ; đổi tên thành `__hcErr` và giữ nguyên error/expired/timeout callbacks + fail-fast. Không quay lại `__fcErr`.
- **Debug precheck**: `node tools/precheck-diag.js --fresh` (hoặc `--line-file <proxy> --keep`) chạy 1 exit, in JSON `diagnosis` (`CLEAN`/`SOFT_BLOCK_TROUBLE_LINK`/`ROUTE_NOISE`/`R403`/`TOKFAIL`/`INCOMPLETE`), `fpMismatch`, `routeNoiseBodies`, `summary`, `rows`. Playbook: `PRECHECK_DEBUG.md`. Job log worker có event `route_noise_body` (`kind=trouble_link_delivery` = Yelp không so password mà thử magic link, `magic_route` = route noise thật; `body` đã che email). `trouble_link_delivery` đơn lẻ có thể chỉ là exit xấu/burned → thử thêm exit mới; nếu nhiều exit mới đều dính hoặc cùng exit fast pipeline clean nhưng worker burn thì kiểm tra global `__fcErr`, fp parity/DPR/CDP metrics (mục 3.10).
- **Soft-block fail-fast**: `isTroubleLink` (`trouble sending a login link`) tách khỏi `isMagicNoise`: canary dính → `canary_trouble_link` block sau 1 POST; row dính → `trouble_link_delivery` block ngay, `run.js` xoay exit requeue rows (không retry/reload trên exit burned).
- **Tiết kiệm proxy** (2026-12-22): blocklist `bw-blocklist.js` chặn `*://*.yelpcdn.com/assets/*`, `*://*.yelp.com/bunsen/*`, `*://appleid.cdn-apple.com/*`, `*://*.w.hcaptcha.com/logo.png` (cold 1.69MB → 0.46MB); Chrome cache persistent `_local/precheck-cache/f<N>` (CACHE_DIR từ `run.js`, seed slot trống bằng `seedPrecheckCaches`, env `PRECHECK_CACHE_DIR` override; KHÔNG xóa cache này; warm ~86–92KB/page). Đo bytes theo URL: `tools/precheck-diag.js --bw-diag --cache-dir <dir>` / worker `BW_DIAG=1` → event `bw_top`. Chạy tiết kiệm nhất: `--workers 1 --chunk 250` (1 page load/exit cho nhiều row). SocksNode API 402 → auto fallback `agent/data/geonode.json` (`--provider geonode`); xem `DO_NOT_REGRESS.md` 3.11 + `PRECHECK_DEBUG.md` mục 8.
- **Poll nhanh**: `ddok` 500ms×100; `hydrate` 500ms.
- **Dọn run kẹt**: đầu `runPrecheck` mark các run `status='running'` cũ thành `'stopped'` (single-owner lock).
- Kiểm chứng: `pre-20261216172345-f69742` invalid=10 link=0 error=0 62s bytes=418722;
  `pre-20261216172508-6e9e76` invalid=9 closed=1 link=0 error=0 48s bytes=103076.
- Không revert các mục này; chạy lại 10 row yêu cầu link=0 error=0 và không chạm timeout.
## 11. Precheck pool SocksNode (KHOA)

- `precheck` mac dinh `--provider auto`: neu co `agent/data/socksnode.json` / `SOCKSNODE_API_KEY` thi dung SocksNode sticky HTTP US (`proxiesApi.generate`, xoay token `-session-<rnd>` moi exit); fallback GeoNode chi khi SocksNode khong kha dung. Override: `--provider socksnode|geonode|auto` hoac `PRECHECK_PROVIDER`.
- Khong doi lai hardcode GeoNode lam mac dinh; khong dua bi mat/API key vao stdout/log/report.
- `mint` poll cap phai >= 12s (`n>60`, 200ms) vi exit SocksNode sach co the mat ~7s; callbacks loi van fail-fast.
- Verify: `pre-20261216183409-f4579d` (`provider=socksnode`, 10 row, `invalid=9 closed=1 link=0 error=0`, 175s, burns=8); test `precheck.test.js` 6/6.

## 12. Precheck screen/availHeight parity (KHOA)

- **Khong dung CDP `Emulation.setDeviceMetricsOverride` trong precheck worker**: no lam `screen.availHeight === screen.height` (mat taskbar), Yelp/DataDome tra route-noise/403 100% canary (30 burn, 0 verdict). Da test metrics-on burn 3/3, metrics-off clean 5/5.
- Giu parity screen 1920x1080x884x549 outer 900x700 hc=2 dm=4 tp=0/UA-CH bang JS `Screen.prototype` width/height/availWidth/availHeight (`availHeight = screenHeight - 40 = 1040`), khong dung device metrics override.
- Verify B: 5 row that dong 452-456 `pre-20261216194746-62f589` invalid=4 closed=1 error=0 link=0 (97s, 2 burn); 10 row dong 452-461 `pre-20261216194938-e29323` invalid=9 closed=1 error=0 link=0 sessionBurns=0 (63s). Test precheck 7/7.
- Khong revert fix nay; neu sau nay muon tinh chinh screen geometry phai test lai `fp` event co `aw=1920, ah=1040` va canary clean truoc khi commit.

## 13. Precheck DPR-1 layout (KHOA)

- Luon giu Chrome flag `--force-device-scale-factor=1` trong precheck worker: session interactive Windows scale 125% (DPR 1.25, logical screen 819x614) lam window 900x700 bi clamp inner 804x469 -> Yelp route-noise 30/30; flag nay ep DPR=1, inner 884x549 khop parity 1920x1080/1040.
- `fp` event phai log `dpr`; ky vong `dpr=1, sw=1920, sh=1080, aw=1920, ah=1040, iw=884, ih=549, ow=900, oh=700`.
- Khong dung CDP `Emulation.setDeviceMetricsOverride`; giu JS Screen.prototype override va `--force-device-scale-factor=1`. Test lock trong `precheck.test.js` (7/7).
- Verify B data that: run `pre-20261216200839-e59882` 5 row dong 463-467 `invalid=5, error=0, link=0, sessionBurns=0, 36.7s`, fp `dpr=1, iw=884, ih=549` (truoc fix 30 burn).

## 14. GPMLogin posting driver (2026-12-20)

- Luong dang review (`run`/`post`/`batch`/daemon) dung GPMLogin thay local Chrome khi `posting.driver: gpmlogin` (config.yaml). Precheck/validate/`loginfarm.js` KHONG doi.
- Driver: `agent/src/browser/gpmlogin.js` (MCP HTTP JSON-RPC `gpmlogin.url`, token env `GPMLOGIN_TOKEN` -> `agent/data/gpmlogin.json`, CDP handle rieng, `setupLane` khong ap FP override, check session). Mapping: `agent/data/gpmlogin-profiles.json` (gitignored; `gpmloginProfiles.js`). Cookie seed: `agent/src/browser/sessionSeed.js`.
- Session-only: thu tu DB `accounts.session_json` -> Sheet cot I (chi doc khi DB thieu/het han, qua `sheetSync.readAccountCookie`) -> `precheck_results.cookie_json` (valid moi nhat). Khong bao gio login password trong luong dang. Thieu/het phien -> item giu `PENDING`, error_code `GPM_SESSION_FAILED`, dung cau `dang nhap qua gpm login bang session khong thanh cong` (config `gpmlogin.sessionFailureMessage`), log `gpm_session_failed`.
- GPMLogin unreachable/crash/ProxyCheckFailed -> `GPM_INFRA`, item PENDING (khong thay profile). Timezone browser lech timezone IP proxy -> `update_profile timezone=<tz IP>` + restart 1 lan, van lech -> `GPM_TZ_MISMATCH`.
- Profile: tao lazy khi job dau tien cua account `state=valid`; ten = email; group = Default group hien co (doc dong qua `list_groups`); raw_proxy = `host:port:user:pass` (colon form; URL form bi ProxyCheckFailed); `start_profile` loi 3 lan (khong tinh ProfileInUse/ProxyCheckFailed) -> tao profile moi ten `email-YYYYMMDD-HHmmss`, GIU profile cu, khong bao gio goi delete_profile. Sau moi job `stop_profile` (close handle). `gpmlogin --action status|probe|stop-all` + `doctor [--probe]`.
- Sau khi dang `created`/`already` co encid: len lich engagement +1/+3/+5/+7 ngay trong mapping (`engagements[encid]`); daemon/runner tick chay `gpmloginEngagement.runDueEngagements` (toi da 1 task/lan, truoc pool dang bai): mo profile bang session seed, vao yelp.com scroll nhe, mo /profile, khong click/submit, ghi nguoc cookie neu doi; phien chet -> bao `gpm_session_failed`, doi +1 ngay, toi da 2 lan roi mark gave_up.
- Worker pool: `posting.concurrency` (config.yaml = 2) trong runner/daemon; offline/mock van tuan tu. Moi worker 1 ExecuteEngine/adapter rieng; claim SQLite chan 2 item cung account chay song song. Khong mo 2 profile cung account. Daemon (`DaemonEngine`) là wrapper mỏng gọi cùng `Runner` (pool + stopOrphans + engagement tick mỗi vòng; idle theo `runner.idleMs`/`runner.runLimit`) nên CLI và daemon hành xử như nhau.
- **Thu tu runJob + proxy:** `policy.preflight` tĩnh (activeHours, account/target cooldown, metro, NRR, text) chạy TRƯỚC `_resolveGpmProxy` (verify pin → chọn pool → auto-fetch GeoNode/SocksNode) → `preflightInfraGate` → mở profile; item bị defer không tốn geo lookup/quota. Resolver nằm ở `agent/src/net/gpmProxyResolve.js`, dùng chung cho posting và engagement (engagement không dùng lại pin đã hết hạn). `requireProxies` ở CLI được bỏ qua khi `posting.driver=gpmlogin` + `autoFetchProxy` bật (pool rỗng vẫn auto-fetch được); `run --dry-run` chạy được khi daemon đang sống/paused.
- **Exit code GPM (CLI boundary):** `GPM_SESSION_FAILED`/`PROXY_GEO_MISMATCH` → exit 4; `GPM_INFRA`/`GPM_TZ_MISMATCH` → exit 2; các mã khác giữ `decideExit` gốc.
- **Chon account theo metro (strict, 2026-12-20):** `seed.requireSameMetro: true` (config.yaml) + `allowCrossMetro: false`; seeder chi ghep account co cung metro voi target (`sameArea`/placeKey), target thieu city bi skip (`noCity`); policy.preflight chan `METRO_MISMATCH` neu lech metro. Opt-out legacy: `requireSameMetro: false` + `allowCrossMetro: true`.
- **Chon proxy theo address/metro account:** `agent/src/net/proxyMatch.js` (`matchStatic`, `matchGeo`, `proxyMatchesAccountLive`, `selectMatchingProxy`). `execute._resolveGpmProxy` (chi driver gpmlogin) kiem tra proxy pinned bang exit geo live qua chinh proxy (ipinfo `region,city,timezone,ip`), phai cung state + cung metro/alias (`sameArea`) + cung timezone voi `acc.city/metro/tz`; sai/khong co pin -> chon proxy alive it dung nhat khop metro trong pool, tu pin `sticky_proxy_id` + `last_ip`; khong co proxy khop -> `PROXY_GEO_MISMATCH`, item PENDING (khong dung proxy sai, khong DEAD). `identity --action import --auto-pin` va `identity --action pin` cung verify: metadata state/city tinh neu co, pool country-only (GeoNode) thi check live qua exit. Account chi can `city/tz`; `sticky_proxy_id` duoc auto-pin khi dang bai (khong bat buoc pin truoc).
- **Tu dong lay proxy (uu tien GeoNode, fallback SocksNode API key):** `posting.autoFetchProxy: true`. Khi pool khong co exit khop metro account: (1) `_fetchMatchingGeoNodeProxy` doc `agent/data/geonode.json`, tao session moi voi token geo `username-country-us-state-<bang>-city-<metro-khong-dau>-session-<hex>-lifetime-30`, verify live qua exit (`exitGeo.geoFor` ipinfo `region,city,loc,timezone`), khop state + metro (sameArea/slug hoac ban kinh metro 80 km) moi append vao `proxiesFile` + reload pool + pin (`geonode:live`), toi da 12 session; khong khop -> `gpm_proxy_geonode_no_match`; (2) fallback `proxiesApi.generate` SocksNode voi `state` + `city` (sticky 60 phut), append/reload/pin. API key doc tu `SOCKSNODE_API_KEY` hoac `agent/data/socksnode.json` (khong in). Khong fetch duoc -> `PROXY_GEO_MISMATCH`, item PENDING. Lenh kiem tra: `proxies --action status|ensure|fetch --json`.
- **Hanh vi giong nguoi (2026-12-20):** `agent/src/browser/humanize.js` — go tung ky tu bang rawKeyDown -> Input.insertText -> keyUp voi delay lech, pause sau dau cau, typo + Backspace (toi da 2/bai), budget 50s (`browserCreateMs` config.yaml = 150000); chuot cong nhieu diem + overshoot + hover truoc khi pressed/released (chon sao, nut Post); scroll 3-5 buoc nho; idle jitter trong dwell; `liveRng` runtime (Date.now+Math.random+hrtime) thay seeded RNG cho journey/open/submit/star. Test: `agent/test/humanize.test.js`.
- **Seed + capacity cho đơn GPMLogin:** seeder cho phép account `state=valid` có city/tz mà chưa có `sticky_proxy_id` khi `posting.driver=gpmlogin` (proxy được auto-pin lúc chạy); account không `valid` vẫn cần pin như cũ. Thêm lệnh read-only `identity --action capacity [--city "<city>"] --json` trả `summary.validGeoWithSession` (đếm account valid có city/tz + cookie zss/ys trong DB, chưa trừ cooldown; không tính fallback Sheet) và `data.topCities`. Runbook nhận đơn đầy đủ ở skill `yelp-operator` mục 17.
- Ghi nguoc cookie: khi `source != db` hoac fingerprint cookie doi -> `accounts.session_json` (schema cu 6 key) + sync Sheet cot I (syncAccounts). Khong log cookie/token.
- Test: `agent/test/gpmlogin.test.js` (fake MCP + fake engine; khong goi GPMLogin that). Baseline 7 test fail (moi truong: env Fusion/Sheet + duong dan repo co dau cach) + 2 typecheck error (JSDoc `canaryFirst` trong `precheck/run.js`, vung khoa khong sua).

## 15. Nexium posting driver (2026-12-24) — thay GPMLogin

- `posting.driver: nexium` (config.yaml + default config.js). Section `nexium`: `url: http://127.0.0.1:19996/mcp`, `tokenHeader: X-Nexium-Token`, token env `NEXIUM_TOKEN` hoặc `agent/data/nexium.json`, mapping `agent/data/nexium-profiles.json`. Legacy GPMLogin vẫn chọn được bằng `posting.driver: gpmlogin`.
- Module: `agent/src/browser/nexium.js` (client MCP + CDP handle), `nexiumProfiles.js` (mapping store), `posting.js` (facade chọn driver cho execute/runner/engagement/commands/seed).
- Client gọi MCP tools `nexium_profile_list`, `nexium_profile_create`, `nexium_profile_start`, `nexium_profile_stop`. `start` truyền `enable_cdp:true`, `transport:'pipe'` (config `nexium.transport`/`enableCdp`/`preferTcpCdp`) + `allow_network_sniffer:true` (bắt buộc để `Network.enable` không bị chặn — luồng submit cần `Network.responseReceived`), rồi đọc `ws_url`/`ws_endpoint`/`pipe_ws_url` trả về để nối CDP thô; handle giữ nguyên contract với Yelp adapter.
- MCP Nexium không có tool update profile: đổi proxy sau khi tạo đi qua REST nội bộ `PATCH /api/v1/profiles/{id}` (`{proxy_raw}`) cùng token. `nexium_proxy_check` không bắt buộc; lỗi proxy trong start → `GPM_INFRA` (không thay profile).
- **Không dùng global `WebSocket` (undici) cho pipe Nexium**: handshake của nó gửi thêm header/extension làm pipe từ chối (`cdp open error`). `agent/src/browser/rawWs.js` là WebSocket RFC6455 tối giản qua `net/tls` (không Origin/extension, frame masking đúng) dùng trong `nexium.connectHandle`; không thay lại bằng `new WebSocket(...)`.
- **Không gửi `Sec-Fetch-*`** tới MCP Nexium (server trả 403); client dùng `node:http(s)` với header `content-type`, `accept`, token. Token bị redact khỏi mọi message/log.
- Smoke thật 2026-12-24 (profile tạm, đã xoá): `nexium_profile_start` trả `ws_url` → `rawWs` mở pipe 101 → `Target.getTargets`/`attachToTarget`/`Page.enable`/`Network.enable`/`Network.setCookie`/`Network.getAllCookies`/`Runtime.evaluate`/`Page.navigate` đều OK (cần `allow_network_sniffer: true` để `Network.enable` không lỗi).
- Kết quả kiểm tra đủ 18 MCP tools Nexium (2026-12-24): 17/18 ổn; lưu ý: `nexium_cookies_export` lỗi khi profile đang running (Cookies DB bị lock) — chỉ dùng lúc stopped; driver lấy cookie khi running bằng CDP `Network.getAllCookies`. `nexium_eval_readonly` thực tế vẫn mutate được DOM (không dùng nó như ranh giới an toàn); `nexium_profile_bulk_create` trả ids trong `r.ids`; `nexium_email_read_otp` cần credential thật mới thành công (creds sai trả lỗi IMAPS gọn).
- Session-only như cũ (DB → Sheet cột I → `precheck_results`), message `đăng nhập qua nexium bằng session không thành công` (`nexium.sessionFailureMessage`); thiếu/hết phiên → item `PENDING`, `GPM_SESSION_FAILED`, log `gpm_session_failed`. Timezone browser lệch timezone IP proxy → `GPM_TZ_MISMATCH` (item PENDING ~30 phút).
- Mã lỗi nội bộ `GPM_SESSION_FAILED`/`GPM_INFRA`/`GPM_TZ_MISMATCH`/`PROXY_GEO_MISMATCH`, exit mapping và tên event `gpm_*` giữ nguyên để tương thích CLI/runbook; chỉ driver/config/lệnh đổi sang Nexium.
- CLI: `node agent/bin/cli.js nexium --action status|probe|stop-all --json`; `doctor [--probe] --json` check tên `nexium` (legacy `gpmlogin` vẫn còn). `nexium --action status` read-only: không tạo/không start profile.
- Profile lazy theo email (tên = email), adopt profile cùng tên nếu có trong Nexium; `stop_profile` sau mỗi job; engagement +1/+3/+5/+7 lưu trong mapping `nexium-profiles.json`.
- Test: `node --test agent/test/nexium.test.js agent/test/gpmlogin.test.js` (fake MCP/REST server, không gọi Nexium thật). Lưu ý vận hành: profile start cần Nexium kernel sống; nếu log activity Nexium báo kernel `exit_code=1` / lỗi `Upstream launch did not establish an active Zero-Port Pipe CDP session` thì kiểm license/hosts (`nexium.korqix.com`) trước khi đổ lỗi policy.
- **DataDome journey ổn định (2026-12-25):** `_browseJourney` không dùng `a.click()` hoặc `Page.navigate` kèm `referrer` từ `/search` sang `/biz` — cặp này bị DataDome trả 403 shell 1552B (`CHALLENGE_BLOCKED`) trên exit sạch/profile mới; đi tới `/biz` bằng top-level navigation **không referrer** (đã đo 200 OK ~1.9MB) + tối đa 1 lần thử lại khi dính shell. `CHALLENGE_BLOCKED`/`PAGE_LOAD_INCOMPLETE` là retryable (chỉ `SCHEMA_DRIFT` DEAD khi có snapshot); retry chờ `action.challengeRetryBaseMs` (30 phút) exponential tới `challengeRetryMaxMs` (6h) kèm target cooldown kv `target:challenge:<alias>` sau ≥3 lần chặn — không tự tạo profile mới/xoay proxy hàng loạt trên lỗi này. `matchGeo` nhận `Fort Lauderdale` trong metro Miami (bán kính 80 km) để GeoNode auto-fetch FL không bị false mismatch; exit chết (`geoFor` fail) bị báo health `GEO` để pool bỏ qua.
- **Observer browser GQL ẩn danh (2026-12-25):** observer đọc GQL qua profile Nexium ẩn danh `yelp-observer-anon` (`agent/src/browser/observerGql.js`, `fetch('/gql/batch')` trong page context `https://www.yelp.com`, không cookie account, không mapping account); HTTP pool Node bị Yelp Varnish trả 403 rỗng nên KHÔNG revert về HTTP pool; `close()` phải stop profile ngay và các caller `await obs.close()` để không rò profile `running`.
