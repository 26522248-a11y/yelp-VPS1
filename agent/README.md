# agent/ — một engine duy nhất (v2)

Đọc `../AGENTS.md` (luật vận hành), `../ARCHITECTURE.md` (state table + trace) và
`../systemdesign.txt` (walkthrough từng section) trước.

## Cây module

```
agent/
  bin/
    cli.js                 entrypoint duy nhất (parse → context → command → exit)
    daemon.js              worker 24/7, concurrency = 1
    scheduled-post.js      chạy batch theo lịch
    soak.js                soak test nhiều giờ
    alert.js               hook thông báo (webhook/telegram)
  src/
    cli/
      args.js              parser strict, spec từng command, không prompt
      commands.js          status/seed/gen/run/post/batch/clean/doctor/profiles/pause…
      planCommands.js      identity (pin/import) + observe (enrich/verify/report)
      context.js           bootstrap, lock, hard timeout, error → exit code
      output.js            envelope JSON 1 dòng, human view, next[]
    core/
      config.js            config.yaml → object + validate + paths (strict schema)
      errors.js            taxonomy + semantic exit + decideExit
      policy.js            pacing, activeHours, IP/subnet guard, cooldown, graph SQL, NR rest, quarantine
      genReview.js         sinh review qua LLM: 4 persona + anchor ngành + long-tail 50-220 + lint chống trùng
      sample.js            lấy mẫu phân bố (dùng chung cho gen/timing)
      types.js             JSDoc typedefs (chỉ phục vụ tsc --noEmit)
      geo.js               METROS, stateName/stateAbbr, deriveProfile, travelCheck
      schema.js            contract create/verify
      util.js              timeout, semaphore, rate limit, atomic write, ids
      redact.js            deep redaction + HTML outline + shape
      log.js / logger.js   JSONL logger + event/run append-only
      forensics.js         latest_drift.html/json (sanitize + retention)
      lock.js              single-writer lock, stale detection
    content/
      timing.js            sampleTimeVisited (nguồn duy nhất cho timeVisited)
    state/
      bridge.js            SQLite WAL: accounts/targets/items/observer_checks + kv
                           + review_history (v12, append-only, T+30 dimensions)
      proxies.js           parse/geo/health/pick/pickSameGeo (multi-provider)
      proxiesApi.js        SocksNode API: balance + generate proxy khi pool thấp
      seed.js              nạp account/target → item idempotent, plan, pairing
      importDone.js        import lịch sử v4 (ghi DONE)
      legacy.js            đọc read-only state.db/YelpAutoReview
    net/
      pool.js              HTTP/2 → fallback HTTP/1.1 keep-alive, CONNECT/SOCKS5
      fingerprint.js       Chrome TLS cipher/curve + H2 settings + header order
      proxyUrl.js          proxy ⇄ URL, authContext
      exitGeo.js           verify exit geo khi xoay magic-link
    adapters/
      yelp.js              YelpAdapter facade (auth + wire + policy)
      yelp/browser.js      journey/form/submit qua CDP
      yelp/gql.js          wire format GQL (batch, cookie header, parse)
      yelp/dom.js          DOM primitives (CTA, editor length, encid, classify)
      mock.js              offline + fault injection (chỉ dùng trong test)
    engines/
      runner.js            claim tuần tự, startup recovery, backoff, graceful shutdown
      execute.js           runJob: auth in-place → guard → journey → submit → cleanup
      observer.js          enrich batch + cohort verification (pool riêng)
      daemonEngine.js      vòng lặp daemon (telemetry, maintenance, control)
    ops/
      hygiene.js           kill cây Chrome, prune cache/lock, ProfilePolicy
      chrome.js            spawn/attach Chrome, dọn Chrome mồ côi
      control.js           HTTP control plane 127.0.0.1:4789 + token
      daemon.js            lifecycle, telemetry, maintenance, disk guard
      maintenance.js       log gzip/cap, backup prune
      sheetSync.js         đẩy profile snapshot lên Google Sheets (JWT RS256)
      preview.js           xem trước dữ liệu sẽ ghi
      notify.js            webhook/Telegram alert (dedupe)
      util.js              spawn/capture/kill tree/JSONL
  test/                    bridge/observer/policy-seed/circadian/execute-runner/
                           adapter-yelp/cli-ops/profiles/proxy-formats/state-v11/
                           os-net/antidetect/gen-review + integration (offline)
```

## Lệnh nhanh

```powershell
node agent/bin/cli.js status --json
node agent/bin/cli.js doctor --probe --json

# 1 job / batch
node agent/bin/cli.js post --alias <A> --rating 5 --text auto --accounts inbox.txt --json
node agent/bin/cli.js batch --accounts inbox.txt --targets maps.txt --limit 3 --json

# nội dung
node agent/bin/cli.js gen --alias <A> --count 3 --out targets.txt --json

# validation only: login/reuse + enrich profile + auto geo/pin (không đăng bài)
node agent/bin/cli.js validate --email <e> --json
node agent/bin/cli.js validate --accounts inbox.txt --limit 5 --dry-run --json
node agent/bin/cli.js validate --email <e> --force-cold --json   # lỗi password mới, không đụng profile cũ
node agent/bin/cli.js validate --email <e> --sync-geo --json      # ghi đè city/tz theo home_address và repin

# geo pin + observer
node agent/bin/cli.js identity --action pin --auto-pin --json
node agent/bin/cli.js observe --enrich --alias <A> --json
node agent/bin/cli.js observe --report --json

# vận hành
node agent/bin/cli.js profiles --sync-sheet --json
node agent/bin/cli.js clean --auto --json
node agent/bin/cli.js proxies --action status --json
node agent/bin/cli.js run --offline --limit 3 --dry-run --json
```

`--dry-run` = plan-only: 0 Chrome, 0 mạng, 0 ghi DB, 0 lockfile. `--offline` dùng adapter
giả lập. Test/kiểm chứng luôn dùng `--data <tạm>` hoặc DB `:memory:`.

## Daemon (24/7)

```powershell
node agent/bin/daemon.js
node agent/bin/cli.js health --json
node agent/bin/cli.js status --json
node agent/bin/cli.js pause --reason "maintenance" --json
node agent/bin/cli.js resume --json
```

- Control port `127.0.0.1:4789` (`daemon.port`): health/status/pause/resume/stop/reload.
- 1 SQLite WAL, 1 vòng tuần tự, telemetry 5 phút, disk guard (`daemon.minFreeGb`), log
  maintenance, backup định kỳ.

## Fault injection (test-only, `src/adapters/mock.js`)

| Env | Kết quả |
|---|---|
| `AGENT_MOCK_DRIFT=1` | exit 3 + snapshot drift |
| `AGENT_MOCK_RATE=1` | exit 2 |
| `AGENT_MOCK_PROXY_DEAD=1` | exit 4 |
| `AGENT_MOCK_SESSION_EXPIRED=1` | session hết hạn → item retryable |
| `AGENT_MOCK_LOGIN_REQUIRED=1` | `openProfile` trả `loginRequired` (validate cold login) |
| `AGENT_MOCK_HOME_ADDRESS="Katy, TX"` | profile/login trả `home_address` giả lập |
| `AGENT_MOCK_NEEDS_EMAIL=1` | quarantine code `NEEDS_EMAIL` |
| `AGENT_MOCK_DELAY_MS=5000` | test hard timeout |
| `AGENT_OFFLINE=1` | ép nhánh offline cho mọi lệnh |

## Ghi chú thiết kế

- `--limit` mặc định 10; `--all` phải chỉ định rõ.
- Mọi lệnh ghi đều đi qua lock; `status/inspect/snapshot/health` là read-only.
- `status` không cần lock; `clean --vacuum` cần lock, `clean --dry-run` chỉ checkpoint WAL.
- Không có `console.log` trong command: stdout chỉ dành cho envelope JSON.
- `mutated=1` đặt ngay trước khi Post; lần chạy lại bắt buộc `listMyReviews` (guard). Tắt
  bằng `--no-guard` / `action.guard: false` — chỉ dùng khi chấp nhận rủi ro trùng bài.
- Nội dung sinh **trước** khi seed, nên lỗi LLM = 0 Chrome, 0 request Yelp.
- Observer `cookies = []` là bất biến và không dùng chung gateway hostname với pool đăng bài.
- `validate`: profile `profiles/<sha1>` có sẵn → `openProfile` reuse (`authMode: reused`), hết hạn mới
  login lại tại chỗ; profile chưa có → login trong `tmp/validate-<sha1>` rồi promote sang
  `profiles/<sha1>` sau khi `closeBrowser()` xong (`cold_promoted`); `--force-cold` luôn dùng tmp
  và xoá sạch (`cold_temp`). Nick chưa pin được mượn 1 proxy sống (khác gateway observer) rồi
  tự pin theo `home_address` (metro > state > cluster; không có proxy khớp → `no_matching_proxy`;
  địa chỉ ngoài 30 metro → `unmapped_geo`, giữ nguyên chuỗi gốc). `--sync-geo` mới ghi đè city/tz.
- Sheet sync ghi **pass (cột B)** và **cookie string (cột K)** nguyên văn cùng profile + home address gốc.
