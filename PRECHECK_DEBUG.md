# PRECHECK DEBUG - Playbook khi precheck 0 verdict / burn canary

> Đọc `DO_NOT_REGRESS.md` (mục 3.6, 3.8, 3.9, 3.10) trước khi sửa `agent/src/precheck/worker.js`.
> Sự cố 2026-12-21: global page-context `__fcErr` bị Yelp/DataDome soft-block; fix đổi tên
> thành `__hcErr` (commit `a98c4d4`). Tài liệu này để lần sau chẩn đoán nhanh, không đoán mò.

## 1. Chẩn đoán 1 exit trong 1 lệnh

```powershell
# Exit SocksNode mới (tốn 1 exit, KHÔNG đụng bridge.db / account thật)
node tools/precheck-diag.js --fresh

# Hoặc test đúng 1 exit đã biết (proxy line host:port:user:pass)
node tools/precheck-diag.js --line-file C:\path\proxy-line.txt --keep

# Tắt fingerprint override để so sánh (chỉ khi debug)
node tools/precheck-diag.js --fresh --fp-parity 0

# Đo bytes theo URL (worker BW_DIAG=1 -> event bw_top) + cache dùng lại giữa các lần
node tools/precheck-diag.js --line-file C:\path\proxy-line.txt --bw-diag --cache-dir C:\path\bwcache
```

Tool chạy `agent/src/precheck/worker.js` với 1 canary synthetic + 1 row dummy qua đúng 1 proxy,
in JSON gồm: `diagnosis`, `hint`, `fp`, `fpMismatch`, `summary`, `routeNoiseBodies`, `rows`,
`events`, `worker`. `--keep` giữ temp dir chứa `out.jsonl`/`secret.jsonl` để soi raw.

## 2. Bảng `diagnosis`

| diagnosis | Dấu hiệu | Ý nghĩa / việc cần làm |
|---|---|---|
| `CLEAN` | `summary.validated >= 1`, `routeNoise=0` | Worker so sánh password bình thường (`incorrect`). Nếu batch vẫn burn, soi `run.js` (canary gate/reuse/blacklist). |
| `SOFT_BLOCK_TROUBLE_LINK` | `routeNoiseBodies[].kind=trouble_link_delivery`; body `{"errors":["We had some trouble sending a login link to ..."],"error_fields":[],"success":false}` | Yelp không so sánh password mà thử gửi magic link (gửi mail thất bại). Có thể do **(a) exit đã bị gắn cờ/burned** (fast pipeline cũng coi exit này là burned) hoặc **(b) client-side page flag** (`__fcErr`, fp parity/DPR/geometry lệch, CDP metrics override). Thử thêm 1–2 exit mới: clean → exit cũ xấu; nhiều exit mới đều trouble → soi client (mục 3). |
| `ROUTE_NOISE` | `routeNoiseBodies[].kind=magic_route`; body `We're sending a login link...` | Encoded path `/login/%6E%65%77%61%6A%61%78` rơi nhánh magic-link (routing noise) và canonical probe cũng fail. Thường do exit xấu; rotate exit. Có `canary_path_probe` là bình thường. |
| `R403` | `summary.r403 > 0` | HTTP 403/DataDome block. Đổi exit/provider; không phải verdict password. |
| `TOKFAIL` | `summary.tokFail > 0`, `posted=0` | hCaptcha không mint được token. Kiểm tra widget armed, callback `__hcErr`, exit chậm; worker tự rearm rồi rotate. |
| `INCOMPLETE` | Không có `summary` | Worker timeout/treo trước summary. Xem `events`; kill Chrome/node sót (`Get-CimInstance Win32_Process ... cdp-f`). |

Phân biệt verdict của row thật trong `rows[]`/job JSONL:
- `validated: true`, `verdict: invalid` = Yelp so sánh password và báo sai (clean).
- `verdict: closed` = account closed (verdict thật).
- `verdict: success` + profile/zss = login thành công (account valid).
- `linkKind: device` / `unable` = exit risk (burn session, rotate).
- `linkKind: delivery` = lỗi gửi magic-link phía account/email, **không** dùng để burn exit.

## 3. Khi gặp `SOFT_BLOCK_TROUBLE_LINK` / `canary_route_noise` hàng loạt

Trước tiên phân biệt **exit xấu** với **client-side soft-block**:
- Một exit đơn lẻ trả `trouble sending a login link` thường chỉ là exit xấu/burned — fast pipeline cũng coi
  probe như vậy và rotate. Chạy `precheck-diag --fresh` thêm 1–2 lần: nếu có lần `CLEAN` thì worker OK.
- Chỉ kết luận client-side khi **nhiều exit mới** đều `trouble_link_delivery`, hoặc **cùng exit/token**:
  fast pipeline probe trả `incorrect password` còn precheck worker trả `trouble sending a login link`
  (exit sạch giữ clean qua nhiều request liên tiếp).

Thứ tự kiểm tra (dừng ngay khi thấy sai):

1. **Page-context global bị đánh dấu** (root cause 2026-12-21):
   - `grep` toàn bộ `agent/src`: không được có `__fcErr` (kể cả `window.__fcErr=''`).
   - Worker phải dùng `__hcErr` cho init/callback/`ep.catch`/poll fail-fast:
     `else if(window.__hcErr){ clearInterval(iv); fin(''); }`.
   - Test khóa: `node --test agent/test/precheck.test.js` (có test scan `agent/src`).
   - Đã chứng minh trên cùng exit sạch: thêm đúng `window.__fcErr=''` làm POST trả
     `trouble sending a login link`; đổi tên `__hcErr` (hoặc dummy `__zzDummy=''`) → `incorrect`.
2. **Fingerprint parity**: `precheck-diag` phải có `fpMismatch: []` và `fp`:
   `hc=2 dm=4 tp=0 sw=1920 sh=1080 aw=1920 ah=1040 dpr=1 iw=884 ih=549 ow=900 oh=700`.
   Thiếu `--force-device-scale-factor=1` hoặc dùng CDP `Emulation.setDeviceMetricsOverride`
   sẽ làm `availHeight` bằng `height` hoặc inner bị clamp → soft-block.
3. **Không dùng CDP device metrics override**; `Screen.prototype` override bằng
   `Page.addScriptToEvaluateOnNewDocument`, `availHeight = height - 40` (1040).
4. **So sánh cùng exit với fast pipeline** (nếu có `yelp-fast-pipeline`/`batch-fast.js`):
   cùng proxy token, fast probe trả `The email address or password you entered is incorrect.`
   còn worker trả `trouble sending a login link` → lỗi page/JS của worker, **không phải exit/IP**.
   Exit sạch giữ clean qua nhiều request liên tiếp; exit xấu fail cả hai.
5. **Job log trên B**: `_local/runs/<runId>/job-*.jsonl`:
   - Soft-block: `... widget, csrf, route_noise_body(kind=trouble_link_delivery), canary_path_probe, route_noise_body(kind=trouble_link_delivery), row_unresolved, summary(abandonReason=canary_route_noise)` hoặc `r403` ở canonical.
   - Clean: row record có `verdict: invalid` / `closed`, `summary.validated >= 1`, `routeNoise=0`.
   - `route_noise_body.body` đã che email (`<email>`) và giới hạn 220 ký tự.

## 4. Lệnh kiểm chứng & test

```powershell
# Precheck worker tests (offline, lock invariant)
node --test agent/test/precheck.test.js

# Test mint/hCaptcha callback + tên global __hcErr (không chạy cả file nếu đang ở SSH session 0)
node --test --test-name-pattern="mint resets before execute" agent/test/magic-link-threshold.test.js

# Synthetic 5 row an toàn (dùng data tạm có socksnode.json, không ghi ledger thật)
node agent/bin/cli.js precheck --accounts C:\path\5rows.txt --limit 5 --workers 1 --chunk 5 --no-dedupe --data C:\path\temp-data --json

# Real 5 row (chỉ chạy khi cần verify production; ghi verdict vào ledger thật)
node agent/bin/cli.js precheck --accounts _local\inbox\drive-20261222.clean.txt --limit 5 --workers 1 --chunk 5 --json
```

Lưu ý môi trường:
- Chạy test/worker trong **remote interactive session** (user `remote`) giống daemon thật;
  SSH admin (session 0) có `pointer:none`/`hover:none`/`prefers-color-scheme:dark` nên test fp
  trong `magic-link-threshold.test.js` có thể fail do môi trường, không phải lỗi code.
- Full `magic-link-threshold.test.js` có assert fp theo môi trường desktop; dùng
  `--test-name-pattern` cho test mint khi chạy qua SSH session 0.
- `precheck-diag --fresh` tốn credit SocksNode; dùng `--line-file` khi đã có exit.

## 5. Checklist khi sửa page-context JS trong worker

- KHÔNG đặt tên global page-context `__fcErr` (bị Yelp/DataDome gắn cờ); dùng `__hcErr`.
  Các global hiện tại khác (`__fcTok`, `__wid`, `__fcReady`, `__own`, `__fcap`) đang sạch.
- Giữ nguyên hCaptcha fail-fast: `error-callback`/`expired-callback`/`timeout-callback`,
  `execute().then/.catch`, poll `n>60` (12s ở 200ms), nhánh `else if(window.__hcErr)`,
  guard token rỗng trước khi tăng `posted`.
- Giữ canary synthetic mỗi run (`precheck-probe-<hex>@example.invalid`), gate chỉ
  `invalid|valid|closed`, `MAX_SESSION_BURNS=30`, timeout floor 20 phút, SocksNode mặc định,
  token rotate mỗi job.
- Giữ screen parity JS + `--force-device-scale-factor=1`, không CDP metrics override.
- Sau khi sửa: `node --check agent/src/precheck/worker.js`; chạy test; chạy
  `node tools/precheck-diag.js --fresh` kỳ vọng `diagnosis: CLEAN`, `fpMismatch: []`;
  chạy synthetic 5 row; chỉ verify real data khi cần.

## 6. Đã loại trừ ngày 2026-12-21 (đừng thử lại mù quáng)

- **Chrome version**: B từ `159.0.8154.108` → `159.0.8154.113` vẫn soft-block trước khi rename.
- **Fonts**: cài đủ font Windows còn thiếu trên B vẫn fail trước khi rename; đã revert font
  và verify lại sau fix (`pre-20261222034250-7084ae`: 5/5 invalid, 0 burn).
- **Audio/speech/connection spoof** (`sampleRate=44100`, 22 voices, rtt/downlink): vẫn burn.
- **UA-CH** (`FP_UA_FULL` khớp Chrome thật, `FP_UA_PLATFORM_VER=10.0.0`): vẫn burn.
- **CDP metrics override + JS availHeight 1040** (CSS `device-width` khớp 1920): vẫn burn.
- **Cache/profile/proxy lifetime-30 vs 60/exit IP**: cùng exit/token fast probe clean nhưng
  worker có `__fcErr` burn → không phải exit.

## 7. Bằng chứng fix 2026-12-21

- Commit `a98c4d4` (`fix(precheck): rename page-global __fcErr to __hcErr (Yelp/DataDome soft-block fix)`).
- B remote session, SocksNode:
  - Synthetic 5 row `pre-20261222033102-9b5e50`: `invalid=5 error=0 link=0 burns=0 routeNoise=0 r403=0 tokfail=0`, 34.3s.
  - Real 5 row `pre-20261222033508-8675b5`: `invalid=4 closed=1 error=0 link=0 definitive=5 burns=1` (exit đầu tokfail → rotate), `routeNoise=0 r403=0`.
  - Sau khi revert font: synthetic `pre-20261222034250-7084ae`: `invalid=5 error=0 link=0 burns=0 routeNoise=0 r403=0`, 49.0s.
- Test: `precheck.test.js` pass 100% (12/12); `mint resets before execute...` pass.
- Self-test `tools/precheck-diag.js --fresh` trên B remote: lần 1 gặp exit xấu → `SOFT_BLOCK_TROUBLE_LINK`
  (24.2s, `fpMismatch=[]`, `routeNoiseBodies[0].kind=trouble_link_delivery`); lần 2 → `CLEAN`,
  `validated=2 posted=2 elapsed=22.4s`, canary `tokLen=1951`. Đây cũng là ví dụ một exit đơn lẻ
  `trouble_link_delivery` có thể chỉ là exit xấu.

## 8. Tối ưu bytes proxy (2026-12-22) - cho máy B / proxy metered

Mục tiêu: giảm bytes proxy/1 verdict mà vẫn giữ nguyên canary gate, fingerprint parity và fail-fast.

### 8.1 Đã triển khai

1. **Block list tĩnh** — `agent/src/precheck/bw-blocklist.js` thêm:
   - `*://*.yelpcdn.com/assets/*` (React/jQuery/signup JS, CSS, SVG sprite, favicon ~1.2MB cold)
   - `*://*.yelp.com/bunsen/*`, `*://appleid.cdn-apple.com/*`
   - `*://*.w.hcaptcha.com/logo.png` (~3.3KB/trang)
   - KHÔNG block: `www.yelp.com/login/` (HTML + csrftok), `js.hcaptcha.com/1/api.js` (token),
     `js.datadome.co/tags.js`, `api-js.datadome.co/js/` (risk cookie).
2. **Persistent warm Chrome cache** — `agent/src/precheck/run.js`:
   - `runWorker` set `CACHE_DIR=<root>/_local/precheck-cache`; worker dùng `f<N>` theo BID.
   - `seedPrecheckCaches(cacheRoot, workers)`: trước khi launch, copy cache slot đã ấm sang slot
     còn trống (workers>1 không phải trả bytes cold cho từng slot). `PRECHECK_CACHE_DIR` để override.
   - Không xóa `_local/precheck-cache` khi cleanup/reboot; đây là cache proxy trả tiền 1 lần.
3. **Đo bytes theo URL khi cần tối ưu tiếp**:
   - Worker env `BW_DIAG=1` ghi event `bw_top` (top 30 URL theo `encodedDataLength`).
   - `node tools/precheck-diag.js ... --bw-diag` trả `bwTop` trong JSON.
4. **GeoNode fallback**: SocksNode API hết bandwidth trả 402 → `resolveProvider(auto)` fallback
   `agent/data/geonode.json`; test bằng `--provider geonode` hoặc auto. GeoNode pool có thể burn
   ~1/2-2/3 exit (canary rotate bình thường), nhưng exit sạch vẫn cho verdict thật.
5. **Soft-block fail-fast** — `worker.js`: tách `isTroubleLink = /trouble sending a (login|magic) link/i`
   khỏi `isMagicNoise`; gặp trouble-link thì `blocked=true` ngay:
   - canary: `abandonReason='canary_trouble_link'`, chỉ 1 POST (không probe canonical → không r403).
   - row (canary đã sạch): `abandonReason='trouble_link_delivery'`, dừng ngay; `run.js` rotate exit
     và requeue rows. Trước fix, 5 row trên exit bị soft-block loop 24 POST + 4 reload (~350KB+ lãng phí);
     sau fix chỉ 1 POST rồi rotate.

### 8.2 Kết quả đo thực tế (B remote, GeoNode)

- Cold page (chưa blocklist): `1,689,613 bytes` — top: `svg_sprite.js` 305KB,
  `misc_react.js` 264KB, `hcaptcha/api.js` 238KB, `/login/` 164KB (2 loads), `yelp_js_packages` 125KB,
  `favicon.ico` 103KB...
- Cold page sau blocklist (`precheck-diag --bw-diag`, cache mới): `460,868 bytes` (**-73%**);
  còn lại chủ yếu `hcaptcha api.js` 238KB + `/login/` 82KB/load + `datadome tags.js` 52KB.
- Warm cache (cùng cache-dir): `~86-92KB` mỗi job — chỉ còn `/login/` HTML (~82KB) + POSTs;
  static assets lấy từ disk cache (0 byte proxy).
- Precheck thật (5 row synthetic, `--provider geonode`, `--data` tạm):
  - `pre-20261222135723-2acdce` (cache cold): `invalid=5 link=0 error=0 burns=1`,
    `raw.bytes=548,826` (exit xấu 457KB cold + exit sạch 91.6KB warm), 66s.
  - `pre-20261222135846-50b307` (cache ấm): `invalid=5 link=0 error=0 burns=2`,
    `raw.bytes=264,228` (2 exit xấu ~86KB + exit sạch 92KB), 69s.
- Trước tối ưu, một run 5 row synthetic lúc cold tốn `1,694,932 bytes`; giờ cold ~0.46MB, ấm ~0.09MB/exit.

### 8.3 Vận hành tiết kiệm nhất

- Giữ `_local/precheck-cache` (và `f0` đã warm trên B). Chỉ xóa khi muốn reset cache.
- Mỗi lần mở Chrome + load `/login/` tốn ~86KB (ấm) hoặc ~460KB (cold) **bất kể số row**;
  vì vậy dùng `--workers 1 --chunk 250` (mặc định chunk 250) để 1 job/exit xử lý nhiều row,
  tránh `--chunk 1` + nhiều workers (mỗi job/chunk là 1 page load mới).
- `route_noise_body`/`bw_top` trong `_local/runs/<runId>/job-*.jsonl` cho biết ngay vì sao tốn bytes.

## 9. Findings 2026-12-23 — token single-use, soft-block retry/reload, trần throughput 1 page

> Bối cảnh: GeoNode `geonode_GTXwfgOtco` (proxy mới user cấp), B remote session (WinDisc 800x600), Chrome 159.0.8154.113, worker 159. Mọi thử nghiệm dùng temp dir/script ngoài repo, không ghi `bridge.db`.

### 9.1 hCaptcha token là single-use (KHÔNG tái sử dụng)

Test trên exit sạch thật (GeoNode AT&T `108.90.64.126`, session `ae08cb5f`), email synthetic `@gmail.com`:

- Mint token mới → POST → `The email address or password you entered is incorrect.` (`invalid`/clean).
- Dùng lại đúng token đó 4 lần → cả 4 lần `We're unable to log you in right now.` (`unable`).
- Mint token mới khác → POST → `incorrect` ngay (`invalid`).
- Dùng lại token mới 2 lần → cả 2 lần `unable`.

Kết luận: token hCaptcha **single-use**, Yelp validate mỗi POST; tái dùng = `unable` (giống token rỗng). Không thể mint 1 lần dùng vĩnh viễn; mỗi dòng bắt buộc mint token mới. `invalid_domain` (`@example.invalid`) trên lần clean trả `incorrect` bình thường → synthetic canary domain không phải nguyên nhân.

### 9.2 Soft-block `trouble sending a login link` là retryable, không phải burn vĩnh viễn

Pattern lặp lại trên nhiều exit sạch (cùng exit/GeoNode session):

- Lần POST đầu tiên (token mint đầu thường chậm 8–12s, có lúc `tokfail` 12s) → `trouble sending a login link`.
- Retry vài lần mint token mới; **sau khi reload `/login/`** (sau 2 lần trouble) thì lần 3–4 trả `incorrect` (clean).
- Ví dụ exit `108.90.64.126`:
  - `FP_PARITY=0`: `tokfail(12.2s) → trouble → invalid` (try 3, `@example.invalid`).
  - `FP_PARITY=1`: `trouble(10.0s) → trouble → (reload) trouble → invalid` (try 4 `@gmail.com`).
  - Sau khi đã clean, mint token mới ngay có thể lại `trouble` (risk decision theo request/token), retry/reload vẫn cứu được.
- Có exit burned thật: 2 exit (Comcast/Rocks) fail 12–17 lần tries liên tiếp không clean → cần cap retry/reload để không đốt proxy.

**Hệ quả với code hiện tại:** `agent/src/precheck/worker.js` đang fail-fast ngay lần `trouble_link` đầu tiên (`blocked=true`, `abandonReason=canary_trouble_link|trouble_link_delivery`) và canary gate reject exit sau 1 POST. Với hành vi Yelp 2026-12-23, cách này bỏ oan exit sạch → 0 verdict/burn hàng loạt. Cần thay bằng **retry ladder bounded + reload sau 2 trouble**, áp dụng cả canary; giữ nguyên bộ verdict clean `{invalid, valid, closed}` và `MAX_SESSION_BURNS=30`.

### 9.3 Throughput: mint là bottleneck thật, 1 page ~1 token/s

Đo trực tiếp trên 1 page (đã warmup):

| Test | Kết quả |
|---|---:|
| Warmup mint đầu (fresh page) | 8–12s; đôi lúc `tokfail` 12s |
| Serial 8 token | 9.97s (~1.25s/token, **0.80 token/s**) |
| 8 widget execute song song | 7.22s (~0.90s/token, **1.11 token/s**; token về 2.6–7s) |
| 32 widget song song | 31.2s, chỉ 28/32 token, 4 lỗi/timeout → **~0.9 token/s** (bão hoà) |
| 2 tab cùng 1 Chrome, mỗi tab 8 token | warmup fail cả 2; 7+5=12 token / 15.5s (**0.77 token/s**, tệ hơn 1 tab) |
| 8 POST song song | wall 1.7–2.9s, tất cả HTTP 200 |
| 32 POST song song (encoded path) | wall 4.76s, ~6.7 POST/s, **0 × 429/403** (exit lúc đó đang trouble) |

Kết luận:
- 1 page trần ~1 token/s (kể cả tăng widget song song); 2 tab cùng browser không scale.
- POST song song đủ nhanh, không bị 429/403 với burst 32 POST; **mint là bottleneck**.
- `100 dòng/20s` cho 1 worker/1 page là **bất khả thi** (100 token tối thiểu ~90–110s). Muốn đạt ~5 dòng/s phải chạy **≥5–6 Chrome process độc lập** (không phải nhiều tab cùng Chrome), mỗi process 1 exit sạch; kèm retry/reload và cap để giảm flake.

### 9.4 Ghi chú vận hành khi test

- Thử nghiệm dùng các biến `HC_EXP`, `HC_TRIES`, `HC_CONC`, `HC_MULTI`, `EXP_FP_PARITY`, `FORCE_LINE`, script đặt tạm ở `C:\Users\Public\hcexp`/`fptest` trên B (không thuộc repo).
- `trouble_link` không còn là bằng chứng đủ để kết luận exit burned/client-side; cần ít nhất 3–4 fresh-token attempts + reload trước khi kết luận (trừ khi gặp `r403`/`r407`/429/2FA).
- Kế hoạch tối ưu tốc độ + giảm flaky: xem `PRECHECK_OPTIMIZATION_PLAN.md`.
