# Yelp Agent v2 — single engine

Một engine duy nhất đăng review Yelp có kiểm soát: `ExecuteEngine` mở đúng một Chrome,
kiểm đăng nhập tại chỗ, guard reconcile, chạy journey thật rồi submit. `Runner` giữ lock,
recover item `RUNNING` sau crash và claim tuần tự. Observer đọc bucket ẩn danh theo cohort
1/3/7/30 ngày bằng pool proxy riêng.

- SQLite WAL 4 bảng lõi (`accounts`, `targets`, `items`, `observer_checks`) + `kv` +
  `review_history` — sổ cái vĩnh viễn của cặp (account,target), `clean` không bao giờ xoá.
- Log event/run là JSONL append-only, đã redact; không ghi log vào SQLite.
- CLI trả đúng 1 JSON/lệnh khi có `--json`; exit code 0/1/2/3/4.

## Yêu cầu

- Node.js >= 22.5 < 26
- Chrome cài sẵn (agent tự spawn, profile riêng từng tài khoản)
- `config.yaml` ở root; secret/proxy nằm ngoài cây git

## Cấu trúc

```
agent/
  bin/            cli.js (entrypoint duy nhất), daemon.js, scheduled-post.js, soak.js, alert.js
  src/cli/        args, commands, planCommands, context, output
  src/engines/    execute.js, runner.js, observer.js, daemonEngine.js
  src/state/      bridge.js (SQLite 4 bảng + kv + review_history), proxies.js, proxiesApi.js,
                  seed.js, importDone.js, legacy.js
  src/adapters/   yelp.js (facade), yelp/{browser,gql,dom}.js, mock.js (offline)
  src/browser/    loginfarm.js, http.js, cookies.js, bw-blocklist.js (CDP + login qua net/pool)
  src/core/       config, errors, forensics, geo, lock, log, logger, policy, redact,
                  schema, util, genReview, sample, types
  src/content/    timing.js (sampleTimeVisited)
  src/ops/        hygiene.js (killTree + ProfilePolicy + cache), chrome, control, daemon,
                  maintenance, notify, preview, sheetSync, util
  src/net/        pool.js (keep-alive H2/TLS + openTunnel), fingerprint, exitGeo, proxyUrl
  test/           helpers.js + bridge/observer/policy-seed/circadian/execute-runner/
                  adapter-yelp/cli-ops/profiles/proxy-formats/state-v11/os-net/
                  antidetect/gen-review .test.js + integration.test.js (offline; loopback 127.0.0.1)
tools/            bridge-archive.js, staging-smoke.js (chạy tay sau staging, KHÔNG trong npm test)
config.yaml       cấu hình duy nhất (strict schema)
_local/           dữ liệu/proxy/archive (gitignored, không commit)
```

## Lệnh chính

```powershell
node agent/bin/cli.js status --json
node agent/bin/cli.js backup --json
node agent/bin/cli.js doctor --probe --json

# 1 job
node agent/bin/cli.js post --alias <A> --rating 5 --text "<B>" --accounts inbox.txt --json
node agent/bin/cli.js post --alias <A> --rating 5 --text "<B>" --accounts inbox.txt --dry-run --json

# batch
node agent/bin/cli.js batch --accounts inbox.txt --targets maps.txt --limit 3 --json
node agent/bin/cli.js batch --accounts inbox.txt --targets maps.txt --limit 3 --dry-run --json

# content: pre-generate offline (4 persona, length 50-220 từ), review it, then post from the file
node agent/bin/cli.js gen --alias <A> --count 3 --out targets.txt --json
node agent/bin/cli.js batch --accounts inbox.txt --targets targets.txt --limit 3 --json

# validation only: login/reuse profile + enrich account (không tạo item, không đăng bài)
# daemon đang chạy -> validate tự stop daemon, chạy xong tự bật lại (kể cả khi lỗi)
# 1 account = 1 browser = 1 proxy A suốt phiên; geo 50 bang + DC (City, ST + tz mặc định bang)
# tự enrich home_address -> city/metro/tz + auto-pin proxy khớp vùng (metro > state > cluster)
# profile mới login trong tmp/validate-<sha1> (bỏ checkProfileSession) rồi promote sang profiles/<sha1>
node agent/bin/cli.js validate --email <e> --json
node agent/bin/cli.js validate --accounts inbox.txt --dry-run --json           # mặc định 500 dòng, tối đa --limit 1000
node agent/bin/cli.js validate --accounts inbox.txt --concurrency 2 --json    # 1 = single worker, 2+ = multiple tuỳ ý (cap 10)
node agent/bin/cli.js validate --accounts inbox.txt --validate-proxies vp.txt --no-sheet --json
node agent/bin/cli.js validate --accounts inbox.txt --recheck --json           # bỏ qua skip-validated, kiểm lại nick đã xong
node agent/bin/cli.js validate --email <e> --force-cold --json                  # kiểm tra mật khẩu mới, không đụng profile cũ
node agent/bin/cli.js validate --email <e> --sync-geo --no-promote --json
node agent/bin/cli.js validate --email <e> --full-assets --json                # tắt chặn ảnh/font/media cho debug
# địa chỉ ngoài 50 bang/không parse được: pinStatus=unmapped_geo (không fallback New York, không auto-pin; sheet giữ nguyên địa chỉ gốc)
# sheet auto-sync gom lô 25 nick (1 token OAuth cache, 1 batchUpdate + 1 append), ghi B=pass, C=profile URL, D=class auto, I/J=map target, K=cookie, L=location|hometown gốc
# --skip-validated mặc định khi --accounts: bỏ qua nick state valid/dead/banned/closed đã có profile_json/home_address

# geo: ghim city/tz/proxy cho account (--repin ghi đè, --auto-pin tự chọn)
# đã pin rồi thì đổi metro cần --force-geo
node agent/bin/cli.js identity --action pin --alias <A> --auto-pin --json
node agent/bin/cli.js identity --action pin --email <e> --city Seattle --force-geo --json

# quality gate
tsc -p tsconfig.json        # = npm run typecheck, 0 errors

# schema 12: review_history is permanent (T+30 dimensions); clean never archives it
node agent/bin/cli.js backup --json            # -> bridge.db.backup-<ts>.db
node agent/bin/cli.js retry-dead --id <id> --unlock-email --force-unmutate --json

# v12.1 policy: exact-IP 14d + /24 72h CHỈ trên cùng target; pre-launch infra gate
# (pin/health, state-cluster, observer gateway) chạy trước Chrome, không gọi mạng
# target: 7d burst 2/4/7 + 30d sustained 5/10/20 theo bậc quán
# quán <20 review chỉ nhận nick dày cùng metro; --allow-small-target để override
node agent/bin/cli.js seed --alias <A> --rating auto --text auto --accounts inbox.txt --json
node agent/bin/cli.js batch --accounts inbox.txt --targets maps.txt --limit 3 --allow-small-target --json

# queue thủ công
node agent/bin/cli.js seed --accounts inbox.txt --targets maps.txt --limit 10 --json
node agent/bin/cli.js run --limit 3 --json
node agent/bin/cli.js run --limit 3 --ignore-active-hours --json   # bỏ cửa sổ 8.5-22

# observer
node agent/bin/cli.js observe --enrich --alias <alias> --json
node agent/bin/cli.js observe --verify --limit 50 --json
node agent/bin/cli.js observe --report --json

# fast precheck 2 tầng (warm Chrome + 1 sticky GeoNode session/chunk 250)
node agent/bin/cli.js precheck --accounts inbox.txt --skip-lines 249 --limit 6 --workers 1 --chunk 6 --reveal --json
node agent/bin/cli.js pipeline run --accounts inbox.txt --skip-lines 249 --limit 250 --workers 2 --chunk 250 --concurrency 5 --json
node agent/bin/cli.js pipeline status --run <runId> --json
# precheck lưu cookie local trong ledger v13; validate --precheck-run <runId> thử cookie_reuse trước khi login

# profile snapshot
node agent/bin/cli.js profiles --json
node agent/bin/cli.js profiles --sync-sheet --json

node agent/bin/cli.js retry-dead --state DEAD --limit 3 --json
node agent/bin/cli.js pause --reason "..." --json
node agent/bin/cli.js resume --json
node agent/bin/daemon.js
```

`batch --text auto` chỉ cho `--limit <= 3`; lô lớn hơn phải đi qua `gen --out` trước để
duyệt nội dung và không treo lô vì một lần gọi LLM 10-50s.

`--dry-run` là plan-only: 0 Chrome, 0 mạng, 0 ghi DB, 0 lockfile. Mặc định mọi batch là
`--limit 10`; `--all` phải chỉ định rõ.

## Profile snapshot & Sheet

Mỗi lần login, engine lưu tên/bạn bè/review/ảnh + URL profile Yelp + home address (nguyên
văn cả location và hometown) vào `accounts` (`profile_json`, `home_address`). Sau khi job xong
(Chrome đã đóng), `sheet.autoSync` đẩy các cột B (mật khẩu), C/D/E/F/G/H, I/J, K (cookie
string) + `Home address` lên Google Sheet. Sync thành công + `sheet.clearSessionAfterSync`
→ xoá `accounts.session_json` (giữ profile_dir).

**Tài khoản valid mới:** `validate` (và lần enrich đầu tiên của job) tự append một dòng mới
vào tab `Tài khoản` nếu email chưa có, đúng format A-L hiện tại: A=email, B=password,
C=URL profile Yelp dạng text thuần (lấy từ `/profile` + `/user_details`, fallback link DOM),
D=phân loại tự động (`vip` nếu reviews ≥4 hoặc friends ≥50; `normal` nếu reviews ≥1 hoặc
friends ≥1; còn lại `Trắng`), E=reviews, F=photos, G=friends, H=state, I=tổng số bài đã review
các map target, J=tên quán đã map (từ `review_history`/`targets`; để trống nếu chưa map gì),
K=cookie string, L=home address nguyên văn gồm location và hometown (nối bằng ` | ` nếu khác
nhau). Chỉ `state=valid` mới được append; email đã có thì update tại chỗ, không tạo dòng trùng.
C, D, I, J được auto-update mỗi lần account được sync.

**Tab `Bài đăng`:** tự tạo lần đầu, một dòng/review (key = `encid`), update tại chỗ mỗi lần
observer check. Cột: `alias, account, rating, encid, trạng thái, posted_at, bucket,
checked_at, link`. `trạng thái` = `created`/`already` hoặc bucket xấu (`notRecommended`,
`removed`) khi observer phát hiện. Link là permalink Yelp dạng
`https://www.yelp.com/biz/<alias>?hrid=<encid>`.

## Telegram báo bài

Bot gửi 4 sự kiện review: `review_done` (bài vừa tạo xong), `review_already` (bài đã có
từ trước), `review_nr` (lần đầu bài vào `notRecommended`) và `review_removed` (lần đầu bài
bị xoá). Các cohort +3/+7/+30 không lặp lại tin NR/removed. Mỗi tin có link Yelp + nội dung
review (nếu item còn trong DB). Cấu hình token/chat trong `agent/data/notify.json`
(gitignored) hoặc env:

```json
{"token":"<bot-token>","chatId":"<chat-id>"}
```

```powershell
$env:AGENT_TELEGRAM_BOT_TOKEN = "<token>"
$env:AGENT_TELEGRAM_CHAT_ID   = "<chat-id>"
```

`alerting.reviewOnly: true` trong `config.yaml` sẽ chặn mọi alert hạ tầng
(`daemon_started`, `disk_low`, `cli_error`) và chỉ để các sự kiện `review_*` đi qua bot.

Đây là **mặc định**: mỗi lần enrich xong là một lần đẩy sheet, không cần gọi tay. Nếu lần
đẩy trước fail (mất mạng, timeout) thì job sau của cùng account sẽ thử lại; `profiles
--sync-sheet` chỉ còn là công cụ chạy tay/backfill. Tab thiếu cột `L` sẽ được tự nới rộng
(11 → 12 cột) trước khi ghi. Counter không đọc được (0) sẽ **không** ghi đè giá trị đang có
trên sheet.
Secret sheet nằm ở `agent/data/sheet.json` (gitignored) hoặc env `SPREADSHEET_ID` /
`GOOGLE_APPLICATION_CREDENTIALS`; `config.yaml` chỉ có `sheet.tab/autoSync/clearSessionAfterSync/configFile`.
Lỗi auth là `CONFIG_ERROR` kèm `hint`: key bị thu hồi (`invalid_grant` / "Invalid JWT
Signature") thì tải key mới cho đúng `client_email`; 403 khi ghi nghĩa là spreadsheet chưa
share cho service account (cần quyền Editor).

```powershell
node agent/bin/cli.js profiles --json                     # xem snapshot
node agent/bin/cli.js profiles --sync-sheet --json        # đẩy lên sheet
node agent/bin/cli.js profiles --sync-sheet --append --json
```

## Guard reconcile

Mặc định bật: trước khi retry/mở lại form, `listMyReviews` phải chứng minh bài chưa lên.
Tắt bằng `--no-guard` (hoặc `--guard=false`, cấu hình `action.guard: false`) để chạy thẳng
login -> review -> observe; đổi lại là mất lớp chống trùng bài.

## Proxy pool

Pool đăng bài và pool observer là hai file riêng (`_local/pools/proxies.txt`,
`_local/pools/observers.txt`), không commit. Mỗi dòng nhận:

```
host:port
host:port:user:pass
socks5://user:pass@host:port
user:pass@host:port
http://user:pass@1.2.3.4:8080#state=virginia&city=norfolk&session=isp1
```

Metadata `#...` / `?...` (`state, country, city, session`) bị cắt trước khi dựng URL
nhưng vẫn dùng để chứng minh geo. `parseProxyGeo` đọc được username của SocksNode,
BrightData (`st-va`), Oxylabs (`cc-us-st-...`, `sessid-`), Decodo (`region-`, `sid-`)
và static ISP (qua metadata). Engine chỉ nối suffix `-sessid-...-sesstime-...` cho dòng
Oxylabs-style chưa pin session — nối vào credential static/đã pin session gây 407.

## Challenge

`_waitLoad` không fail ngay ở HTTP 403: DataDome interstitial (~1.5KB, có `#cmsg`) được
Chrome tự giải trong ~5s rồi reload `?dd_referrer=`; engine poll tới hết budget của bước
mới kết luận `CHALLENGE_BLOCKED`. Bị chặn thật thì giữ sticky exit + cooldown, không xoay IP.

## Dữ liệu & secret

- `agent/data/bridge.db` — nguồn sự thật (4 bảng lõi + `kv`).
- `agent/data/logs/agent-YYYY-MM-DD.log` — log chẩn đoán.
- `agent/data/logs/events-YYYY-MM-DD.jsonl` — event/run append-only, đã redact.
- `agent/data/debug_snapshots/` — outline drift.
- `_local/pools/proxies.txt`, `_local/pools/observers.txt` — pool đăng bài và pool observer
  (phải khác ASN/gateway; trùng gateway hostname bị chặn trừ khi bật `observer.allowSharedGateway`).
- `_local/archive/` — dữ liệu lịch sử đã đóng băng.

Không commit `agent/data/`, `_local/`, cookie/token hoặc bất kỳ file proxy nào.

## Test

```powershell
npm test          # offline suites + loopback/WAL/signal integration, DB tạm
node tools/staging-smoke.js --confirm-live --data <tempDir> --accounts <file> --proxy-file <file> --alias <A>
```

`staging-smoke.js` chỉ chạy tay sau T+3 trên môi trường staging thật: nó mở 1 Chrome qua
exit observer để kiểm tra đăng nhập + đọc trang `/biz/<alias>` rồi đóng sạch, **tuyệt đối
không bấm Post** và không ghi vào DB thật.

## Lịch sử

Bản thế hệ cũ (`runner/`, `pipeline/`, `stage/`, `autoreview/`) đã được xoá khỏi cây làm việc.
Toàn bộ lịch sử còn trong Git:

```
git show archive/pre-cleanup-c1b0dec:<path>
```
