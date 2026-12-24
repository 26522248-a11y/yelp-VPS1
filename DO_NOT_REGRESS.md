# DO NOT REGRESS — các phần đã fix cứng (không được đụng lại)

Ngày fix: 2026-12-16, máy B (`C:\Users\remote\Documents\Default Project\yelp-VPS1`).
Lý do: trước fix, precheck/validate bị `link_device` (magic link) 100%; sau fix canary 6 row
cho `valid=1 invalid=5 link=0 error=0` (run `pre-20261216152637-67b1ca`).

> Nếu buộc phải sửa các mục dưới đây: chạy lại
> `node agent/bin/cli.js precheck --accounts <file6row> --limit 6 --workers 1 --chunk 6 --no-dedupe --json`
> và yêu cầu `link=0 error=0`, toàn bộ 6 row có verdict thật. Không được revert các mục này.
>
> Khi precheck 0 verdict/burn canary: đọc `PRECHECK_DEBUG.md` và chạy `node tools/precheck-diag.js --fresh`
> trước khi sửa worker. Body `"We had some trouble sending a login link..."` là soft-block phía client/JS
> (xem mục 3.10), không phải exit xấu.

## 1. Fingerprint parity (worker.js + loginfarm.js) — KHÓA

- Defaults bắt buộc phải là:
  - `hc=2`, `dm=4`, `tp=0`
  - `outer=900x700`, `screen=1920x1080x884x549` (screen 1920x1080, viewport 884x549)
  - `uaVer=159`, `uaFull=159.0.8154.59`, `uaPlatformVer=12.0.0`
  - `blink=''` — **không bao giờ spoof pointer/hover qua Blink**
  - UA-CH brands đúng thứ tự: `Google Chrome <v>`, `Not/A)Brand 8`, `Chromium <v>`;
    fullVersionList `Google Chrome <full>`, `Not/A)Brand 8.0.0.0`, `Chromium <full>`.
- `FP_LEGACY_ENV`: bỏ qua bộ env cũ `FP_UA_VER=158` / `FP_SCREEN=1024x768x892x553`.
  Không xoá guard này.
- `FP_BLINK=availablePointerTypes=1,primaryPointerType=1,availableHoverTypes=1,primaryHoverType=1`
  từng làm page báo `pointer:none` / `hover:none` (bot signal) → mọi exit trả `link_device`.
  Không set lại env này; đã xoá toàn bộ biến `FP_*` khỏi HKCU Environment của user `remote` trên B.
- Fingerprint sau fix phải thấy trong `event:"fp"`:
  `hc:2, dm:4, tp:0, sw:1920, sh:1080, iw:884, ih:549, ow:900, oh:700, ua:...Chrome/159.0.0.0, ptr:false`.

## 2. Precheck canary contract (precheck/run.js + precheck/worker.js) — KHÓA

- `run.js` prepend 1 **synthetic canary** vào đầu mỗi chunk:
  `precheck-probe-<random>@example.invalid` + password random, tạo mới mỗi run,
  truyền `CANARY_FIRST=1` cho worker. **Không quay lại dùng tài khoản invalid thật trong
  ledger làm canary**: tài khoản thật bị Yelp gắn cờ 2FA/device-link sau nhiều lần probe
  (ví dụ `mony_sarmiento@msn.com` trả `link_device` trên 4/4 exit mới sạch GA/NC/MI/NV,
  làm canary loại nhầm mọi exit → timeout `canary_not_clean`).
- `byEmail` chỉ được nhận credential row thật: `!r.event && r.email && r.i != null`.
  **Không được** cho event kiểu `row_unresolved` (cũng có field `email`) vào `byEmail` —
  nó ghi đè verdict canary thành `error`.
- `canaryClean` chỉ được coi là sạch khi verdict thuộc `invalid | valid | closed`.
  `link_device`, `link_delivery`, `unable`, `error` (route noise) đều phải **reject session**,
  giữ nguyên pending rows + attempt count của rows thật, và lấy exit mới.
- Worker khi `CANARY_FIRST && i === 0`:
  - route noise không giải quyết được → `abandonReason='canary_route_noise'`, `blocked=true`, dừng ngay
    (không post real rows).
  - mọi kết quả không phải comparison (`invalid/valid/closed`) → gate `canary_not_clean`,
    `blocked=true`, dừng ngay sau 1 POST canary.
- Gate burn của worker phải dựa trên `recentOutcomes` (decision thật, không tính retry route):
  - `no_comparison_link2`: ≥2 decision, 2 `link_device`, `comparisons===0`
  - `early_no_comparison`: `posted 4..30`, `comparisons===0`, `linkDevice+unable >= 3`
  - `link_ratio`: ≥5 decision, tỉ lệ `link_device` ≥ 60%
  - `link_streak`: ≥4 liên tiếp
- **Không được** quay lại gate `posted<=2 linkDevice>=1` / `posted<=6 linkDevice>=2` /
  `posted 4..12` / `rolling recentOutcomes>=12` kiểu cũ: `posted` bị đội bởi route-noise retries
  nên session có 4 `link_device` + 0 comparison vẫn `blocked:false`, bị reuse cho job sau
  (lỗi cũ session `a7c9dddf#2` dùng cho job 2/3/4).
- `reuseSession` chỉ được bật khi `!blockedSummary && res.code === 0 && canaryClean`.

## 3. Retry / timeout — KHÓA

- `MAX_SESSION_BURNS = 30` (thay cho stop cũ 5/8). GeoNode fresh session hay bị burn vài lần liên tiếp;
  không được hạ xuống 5/8.
- `agent/src/cli/context.js` timeout `precheck` tối thiểu `1200000ms` (20 phút), áp dụng cho cả
  khi truyền `--timeout-ms` nhỏ (60s sẽ bị clamp lên 20 phút); không quay lại 291s/60s.

## 3.5. Fallback đường dẫn khi encoded path bị route noise — KHÓA

- Khi route noise kéo dài trên `/login/%6E%65%77%61%6A%61%78` (Yelp đổi routing → mọi POST encoded
  trả "We're sending a login link"), worker **không được** reject session/exit kiểu `canary_route_noise`.
- Phải `path_fallback` tại chỗ sang `/login/newajax`, đặt `paceRate=14`, `budget<=30`, reset `att=-1`,
  `noiseReloaded=false` và retry lại đúng row đó (kể cả canary synthetic).
- Canonical path chạm budget 30 POST/IP phải kết thúc session với `abandonReason='canonical_budget'`,
  `blocked=true` để `run.js` rotate exit mới, không reuse IP đã chạm trần.
- Không bỏ fallback này; nếu bỏ, synthetic canary gặp route noise liên tục → 6/6 job `canary_route_noise`,
  0 verdict, đúng lỗi run `pre-20261216161951-988337`.

## 3.6. Fast canary + mint fail-fast + stale run cleanup — KHÓA

- Canary-first gặp route noise trên encoded path: **không retry 2 lần + reload + fallback loop**; chỉ probe
  canonical `/login/newajax` **1 lần duy nhất** (`canary_path_probe`, paceRate=14, budget<=30). Nếu canonical
  cũng route noise/link/unable → reject session ngay (`canary_route_noise` / `canary_not_clean`) sau tối đa
  2 POST, không reload. Trước đây burned exit tốn 8 POST + 2 reload → 20 phút timeout.
- `oneArm`/`mint`: widget render phải có `error-callback`, `expired-callback`, `timeout-callback`; `execute()`
  bắt promise `.then/.catch`; poll cap `n>60` (12s ở 200ms), thoát ngay khi `window.__hcErr` set
  (KHÔNG dùng tên `__fcErr` — xem 3.10). Không bỏ các callback này (tokFail treo 12s/lần là nguồn chậm chính).
- Poll `ddok` 500ms×100, `hydrate` 500ms; giữ để giảm dead time mỗi session.
- `runPrecheck` đầu run phải `UPDATE precheck_runs SET status='stopped' WHERE status='running'` để dọn run
  bị kill/timeout khỏi trạng thái `running` kẹt.

## 4. Kiểm chứng sau fix

- Canary 6 row trên B: `valid=1 invalid=5 closed=0 link=0 error=0`, `sessionBurns=3`, `rowsRequeued=1`
  (run `pre-20261216152637-67b1ca`).
- **Synthetic canary (2026-12-16 update):**
  - 6 row, `--timeout-ms 60000` (bị clamp): `valid=1 invalid=5 link=0 error=0`, `sessionBurns=0`,
    `canary checks=1 rejected=0`, elapsed 70s, run `pre-20261216160336-197772`.
  - 10 row stream thật: `valid=0 invalid=10 link=0 error=0`, `sessionBurns=2`, `rowsRequeued=3`,
    `canary checks=4 rejected=2`, elapsed 116s, run `pre-20261216160521-5b9434`.
  - 10 row stream thật sau khi encoded path bị route noise + fallback canonical: `valid=0 invalid=10
    link=0 error=0`, `sessionBurns=2`, `rowsRequeued=4`, elapsed 149s, run
    `pre-20261216163229-e4fc7a`; job log có `event:"path_fallback"` sang `/login/newajax`.
  - Fast canary + mint fail-fast (2026-12-16):
    - Run `pre-20261216172345-f69742`: `selected=10, invalid=10, link=0, error=0`, `sessionBurns=0`,
      `tokfail=2`, 62s, `bytes=418722`, 1 session sạch canary.
    - Run `pre-20261216172508-6e9e76`: `selected=10, invalid=9, closed=1, link=0, error=0`,
      `sessionBurns=0`, `tokfail=1`, 48s, `bytes=103076`, 1 session sạch canary.
    - So với trước tối ưu: 20 phút timeout / 19 session burn / 6/10 verdict → nay ~48-62s, 10/10 verdict.
- `node --test agent/test/precheck.test.js` pass 5/5.
- Full test suite còn 7 fail nền do môi trường (Google sheet / Fusion / observer integration), không phải
  lỗi precheck; không sửa/xoá test để che các fail đó.

## 3.7. SocksNode clean pool cho precheck - KHOA (2026-12-16)

- Precheck **tu dong uu tien SocksNode** khi co API key (`agent/data/socksnode.json` hoac `SOCKSNODE_API_KEY`); `--provider socksnode|geonode|auto` (hoac `PRECHECK_PROVIDER`) de override. GeoNode chi con la fallback khi auto va SocksNode khong kha dung (log `precheck_socksnode_fallback`).
- `readSocksNode` goi `proxiesApi.generate({ protocol:'http', country:'us', session:'sticky', minutes:60, count:1 })`; khong log/khong dua key vao output. `makeSession` voi provider `socksnode` xoay token `-session-<token>` thanh random 8 hex moi job/exit (`global.socksnode.com:10000`, ref `socksnode:10000:<rnd>`), giu nguyen password; GeoNode legacy (`us.proxy.geonode.io:10000`, `-lifetime-30`) giu nguyen cho fallback/tests.
- **Khong quay lai 7s poll cap 35x200ms**: nang lai `n>60` (12s) trong `mint` vi mot so exit SocksNode sach can ~7s de mint token; callbacks `error/expired/timeout` + promise `.catch` van fail-fast ngay khi widget loi. Cap 7s gay tokfail + rearm lap lai, ton gap doi thoi gian/dong.
- Ket qua xac minh B (2026-12-16, command chuan 10 row `--limit 10 --workers 1 --chunk 10 --json`, provider auto = socksnode):
  - Run `pre-20261216183409-f4579d`: `selected=10, invalid=9, closed=1, link=0, error=0, stopReason=''`, `sessionBurns=8`, `elapsedMs=175292`, `bytes=1147381`, `posted=31`, `tokfail=0`; 10 session (2 sach: Brightspeed + Armstrong, 8 burn canary). 10/10 verdict that.
  - Truoc do 1 row `pre-20261216183121-0bc1ef`: `provider=socksnode, invalid=1, link=0, error=0, burns=0`.
  - `node --test agent/test/precheck.test.js`: pass 6/6.
- So voi GeoNode (30 burn lien tiep 0/10 verdict, 6-7 phut, ~4MB): SocksNode top-up cho verdict that trong ~3 phut; van can pool sach/rotated token, khong dua canary ve account that.

## 3.8. Precheck screen parity: KHONG dung CDP setDeviceMetricsOverride - KHOA (2026-12-16)

- Root cause cua canary route-noise/403 hang loat (0/5, 0/10, 30 burn): `agent/src/precheck/worker.js` goi CDP `Emulation.setDeviceMetricsOverride` trong `setupTab`. Chrome khi do dat `screen.availWidth === screen.width` va `screen.availHeight === screen.height` (khong co taskbar), trong khi desktop that co `availHeight = height - 40` (vd 1920x1080 -> availHeight 1920x1040). Yelp/DataDome soft-block moi exit: tra HTTP 200 body `{"errors":["We had some trouble sending a login link to ..."]}` tren encoded path, roi magic-link/403 tren canonical -> canary reject 100%, burn het 30 session.
- Da xac minh bang thi nghiem tren A: cung exit/token, metrics-on (availHeight=1080=height) burn 3/3; metrics-off (availHeight=1040) clean 5/5 verdict, 0 burn. Thu force `hv=true,dark=true`, doi domain canary, fresh canary email/exit, lifetime-30, skip UA, skip JS -> van burn; chi bo `Emulation.setDeviceMetricsOverride` la sach.
- Fix trong `worker.js`:
  - **Khong goi `Emulation.setDeviceMetricsOverride`** trong precheck worker (khong them lai duoi bat ky hinh thuc nao).
  - Giu fingerprint parity `screen 1920x1080`, `inner 884x549`, `outer 900x700`, `hc=2`, `dm=4`, `tp=0`, UA/UA-CH brands giu nguyen: override `Screen.prototype` `width/height/availWidth/availHeight` bang JS (`Page.addScriptToEvaluateOnNewDocument`), voi `availWidth=screenWidth`, `availHeight=screenHeight-40` (1040) de khong bao gio bang chieu cao man hinh.
  - `fp` event log them `aw`/`ah` de kiem tra; ky vong `sw=1920, sh=1080, aw=1920, ah=1040, iw=884, ih=549, ow=900, oh=700`.
- Van giu: synthetic canary, canary gate chi `invalid|valid|closed`, `MAX_SESSION_BURNS=30`, timeout floor 20 phut, SocksNode provider/token rotation, khong dung account that lam canary.
- Test sau fix (commit tiep theo):
  - A clone 5 synthetic rows `pre-20261216194553-0cde94`: `invalid=5, error=0, link=0, sessionBurns=1, elapsedMs=74517`, fp `sw=1920 sh=1080 aw=1920 ah=1040 iw=884 ih=549 ow=900 oh=700`.
  - B (temp data, provider auto=socksnode) 5 row that dong 452-456 `pre-20261216194746-62f589`: `selected=5, invalid=4, closed=1, error=0, link=0, sessionBurns=2, elapsedMs=97135` (truoc fix 0/5, 30 burn).
  - B (temp data) 10 row that dong 452-461 `pre-20261216194938-e29323`: `selected=10, invalid=9, closed=1, link=0, error=0, stopReason='', sessionBurns=0, elapsedMs=63301, posted=11, pageLoads=1`; fp `sw=1920 sh=1080 aw=1920 ah=1040` (native B la 1024x768 da duoc JS parity 1920x1080 an toan).
  - `node --test agent/test/precheck.test.js`: pass 7/7 (them test lock khong dung CDP device metrics override + co Screen.prototype availHeight).

## 3.9. Windows display scaling 125% + devicePixelRatio - KHOA (2026-12-16)

- Run that tren data that B (remote user session, commit a2f37ec, run `pre-20261216195221-8a0e92`) van burn 30/30 (23 route-noise + 7 r403): `fp` job cho thay `iw=804, ih=469, ow=900, oh=700, sw=1920, sh=1080, aw=1920, ah=1040, hv=false, dark=false` (dpr khong log).
- Root cause: session desktop cua user `remote` chay Windows display scaling 125% tren man hinh vat ly 1024x768 => logical screen 819x614, DPR 1.25; Chrome `--window-size=900,700` bi clamp con inner 804x469; JS override screen 1920x1080 + outer 900x700 nhung DPR 1.25 / inner 804x469 khong khop -> Yelp soft-block canary. Tren A clone, `--force-device-scale-factor=1.25` reproduce burn 3/3; `--force-device-scale-factor=1` cho fp `dpr=1, iw=884, ih=549` va clean 5/5.
- Fix trong `agent/src/precheck/worker.js`: them Chrome launch flag `--force-device-scale-factor=1` (ngay sau `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`), va log them `dpr:devicePixelRatio` trong event `fp`. Giu `--window-size` 900x700, JS Screen.prototype overrides 1920x1080/1920x1040, khong dung CDP device metrics override.
- Ky vong `fp`: `sw=1920, sh=1080, aw=1920, ah=1040, dpr=1, iw=884, ih=549, ow=900, oh=700` tren moi session (Admin/session 0, remote/interactive 125%, A clone).
- Test: A clone 5 row synthetic `pre-20261216200658-320789`: `invalid=5, error=0, link=0, burns=1, elapsedMs=47500`, fp `dpr=1, iw=884, ih=549`; test precheck pass 7/7 (test lock them `--force-device-scale-factor=1` + `dpr:devicePixelRatio`).
- Test B that (data that `agent/data`, KHONG `--data`, dung lenh `precheck --accounts "_local\validate-batches\stream-01.txt" --limit 5 --workers 1 --chunk 5 --json`): run `pre-20261216200839-e59882`: `selected=5, total=5, invalid=5 (dong 463-467), valid=0, closed=0, link=0, error=0, stopReason='', sessionBurns=0, elapsedMs=36743, posted=6, bytes=409731, pageLoads=1`; fp `dpr=1, iw=884, ih=549, sw=1920, sh=1080, aw=1920, ah=1040, ow=900, oh=700`. Truoc fix cung data/lenh do (run `pre-20261216195221-8a0e92`) fail 0/5, 30 burn (23 route-noise + 7 r403). Khong revert flag/JS screen parity/khong dung CDP metrics override.

## 3.10. Global page `__fcErr` bị Yelp/DataDome gắn cờ - KHÓA (2026-12-21)

- Triệu chứng: mọi session/chunk fail `canary_route_noise`/`canary:error`/`r403`; log POST `/login/%6E%65%77%61%6A%61%78` trả HTTP 200 `{"errors":["We had some trouble sending a login link to ..."],"success":false}` trên cả encoded lẫn canonical `/login/newajax`, dù cùng exit đó fast pipeline (không có global này) trả `incorrect password` bình thường.
- Nguyên nhân: script page-context của worker đặt `window.__fcErr` (init `window.__fcErr=''` trong `mint`, callback error/expired/timeout, `ep.catch`, poll fail-fast). Yelp/DataDome soft-block mọi POST nếu page có global tên `__fcErr` (đã chứng minh trên A: thêm 1 dòng `window.__fcErr=''` vào bản đang sạch làm burn, đổi tên thành `__hcErr` là clean; dummy `window.__zzDummy=''` không bị).
- Fix: đổi toàn bộ `__fcErr` -> `__hcErr` trong `agent/src/precheck/worker.js`; GIỮ NGUYÊN error/expired/timeout callbacks, `ep.then/.catch`, poll cap `n>60` (12s) và nhánh fail-fast `else if(window.__hcErr)`. Không dùng lại tên `__fcErr` ở bất kỳ script nào.
- Test khóa: `agent/test/magic-link-threshold.test.js` kiểm tra mint dùng `__hcErr` và source không chứa `__fcErr`.
- Kiểm chứng B (remote session, provider socksnode): synthetic 5 row run `pre-20261222033102-9b5e50`: `invalid=5, link=0, error=0, sessionBurns=0, raw.routeNoise=0, r403=0, posted=6, 34.3s`; real data run `pre-20261222033508-8675b5` (5 row `_local/inbox/drive-20261222.clean.txt`): `invalid=4, closed=1, link=0, error=0, sessionBurns=1 (exit đầu tokfail canary:error), routeNoise=0, r403=0`.
- Sau khi revert font test (về font gốc B): synthetic 5 row run `pre-20261222034250-7084ae`: `selected=5, invalid=5, valid=0, closed=0, link=0, error=0, stop='', sessionBurns=0, routeNoise=0, r403=0, tokfail=1, ms=49008`.
- Debug về sau: worker ghi event `route_noise_body` mỗi lần `isMagicNoise` với `kind: 'trouble_link_delivery'` (Yelp/DataDome soft-block) hoặc `kind: 'magic_route'` (encoded-path route noise thật), `emailKind: 'canary'|'row'`, `body` đã redact email thành `<email>` và cắt 220 ký tự. Playbook đầy đủ ở `PRECHECK_DEBUG.md`; chẩn đoán 1 exit: `node tools/precheck-diag.js --fresh` (hoặc `--line-file <proxy> --keep`) → kỳ vọng `diagnosis: CLEAN`, `fpMismatch: []`.
- Test khóa thêm trong `agent/test/precheck.test.js`: scan toàn bộ `agent/src` không được chứa `__fcErr`; worker phải log `route_noise_body` đúng format/redact.
- Đã loại trừ (không phải nguyên nhân): Chrome `159.0.8154.108` → `159.0.8154.113` (vẫn burn trước rename); thiếu font Windows (đã cài đủ vẫn burn trước rename, đã revert); audio/speech/connection spoof (`sampleRate=44100`, 22 voices, rtt/downlink); UA-CH khớp Chrome thật (`FP_UA_FULL=.113`, `FP_UA_PLATFORM_VER=10.0.0`); CDP `setDeviceMetricsOverride` + JS `availHeight=1040` (CSS `device-width` khớp 1920) vẫn burn; cùng exit/token với fast pipeline (fast probe clean, worker có `__fcErr` burn).
- Lưu ý khi chẩn đoán: body `trouble sending a login link` cũng xuất hiện trên exit xấu/burned (fast pipeline cũng coi probe là burned). Một exit đơn lẻ chưa đủ kết luận client-side: chạy thêm 1–2 exit mới hoặc so cùng exit/token với fast pipeline. Self-test `tools/precheck-diag.js --fresh` ngày 2026-12-21: lần 1 exit xấu → `SOFT_BLOCK_TROUBLE_LINK` (24.2s), lần 2 → `CLEAN validated=2` (22.4s).

## 3.11. Tối ưu bytes proxy — KHÓA (2026-12-22)

- Bối cảnh: SocksNode API hết bandwidth (HTTP 402 `Remaining bandwidth must be positive`), chuyển fallback GeoNode (`agent/data/geonode.json`). Mỗi page load `/login/` trước đây tốn ~1.69MB cold / ~90KB warm; tối ưu để giảm tối đa bytes/verdict.
- `agent/src/precheck/bw-blocklist.js`: block thêm `*://*.yelpcdn.com/assets/*` (JS/CSS/SVG/favicon ~1.2MB cold), `*://*.yelp.com/bunsen/*`, `*://appleid.cdn-apple.com/*`, `*://*.w.hcaptcha.com/logo.png`. KHÔNG block `www.yelp.com/login/`, `js.hcaptcha.com/1/api.js`, `js.datadome.co/tags.js`, `api-js.datadome.co/js/`. Cold page 1,689,613 → 460,868 bytes (-73%); warm ~86–92KB (chủ yếu HTML `/login/` ~82KB + POSTs).
- `agent/src/precheck/run.js`:
  - `runWorker` set `CACHE_DIR` = `<root>/_local/precheck-cache`, worker dùng `f<N>` theo BID; cache nằm ngoài OS temp để `clean --auto`/temp cleaner không xóa. `PRECHECK_CACHE_DIR` env override.
  - `seedPrecheckCaches(cacheRoot, workers)` copy slot cache đã ấm sang slot trống trước khi launch (workers>1 không trả cold bytes cho từng slot); export để test.
  - Giữ `cleanPool` reuse trong-cùng-run như cũ; KHÔNG persist clean exit qua kv (đã thử: page load vẫn phải trả ~86KB, exit cũ dễ burn giữa 2 run → có thể tốn thêm; canary gate rotate là đủ).
- Worker env `BW_DIAG=1` ghi event `bw_top` (top 30 URL theo bytes); `tools/precheck-diag.js --bw-diag [--cache-dir <dir>]` trả `bwTop`/`summary.bytes`. Dùng khi cần tối ưu tiếp.
- **Soft-block fail-fast**: worker tách `isTroubleLink = /trouble sending a (login|magic) link/i` khỏi `isMagicNoise` (encoded-path route noise). Gặp trouble-link:
  - canary (`CANARY_FIRST && i===0`): `blocked=true`, `abandonReason='canary_trouble_link'`, chỉ 1 POST (không probe canonical nữa → không r403).
  - row (canary đã sạch): `blocked=true`, `abandonReason='trouble_link_delivery'`, dừng ngay; `run.js` coi session burned, xoay exit mới và requeue rows (không retry/reload 5 row trên cùng exit như trước: 24 POST + 4 reload ≈ 350KB+ lãng phí).
- Vận hành tiết kiệm nhất: giữ `_local/precheck-cache` (B đã có `f0` warm), chạy `--workers 1 --chunk 250` (mặc định chunk 250) để 1 job/exit xử lý nhiều row; tránh `--chunk 1` + nhiều worker (mỗi chunk = 1 page load mới).
- **Soft-block fail-fast**: `trouble sending a login link` → `blocked=true` ngay (canary: `canary_trouble_link`; row: `trouble_link_delivery`) rồi `run.js` rotate exit; không retry/reload row trên exit burned. Test khóa `precheck.test.js`.
- Kiểm chứng B remote, provider geonode (`--data` tạm, 5 row synthetic):
  - `pre-20261222135723-2acdce` (cache cold): `invalid=5 link=0 error=0 burns=1`, `raw.bytes=548,826` (exit xấu 457KB cold + exit sạch 91.6KB warm), 66s.
  - `pre-20261222135846-50b307` (cache ấm): `invalid=5 link=0 error=0 burns=2`, `raw.bytes=264,228` (2 exit xấu ~86KB + exit sạch 92KB), 69s.
  - Trước tối ưu: run 5 row synthetic cold tốn `1,694,932 bytes`.
- Test khóa trong `agent/test/precheck.test.js`: `seedPrecheckCaches` copy đúng + regex cache `_local/precheck-cache`, `CACHE_DIR: cacheDir`, blocklist yelpcdn/bunsen/appleid/logo (14/14 pass).

## 3.12. Findings 2026-12-23 — token single-use, `trouble_link` retry/reload (SUPERSEDES fail-fast in 3.11)

- **hCaptcha token single-use (KHÓA):** trên exit sạch, fresh token → `incorrect` (clean); reuse cùng token 2–4 lần → `unable to log you in right now`; mint token mới → clean lại ngay. KHÔNG cache/tái sử dụng token giữa các POST; mỗi POST phải mint token mới. Token rỗng/reuse đều trả `unable`.
- **`trouble sending a login link` không phải burn vĩnh viễn:** trên exit sạch, 1–2 (đôi khi 3) POST đầu bằng token mới có thể trả `trouble`/`tokfail`; **reload `/login/` sau 2 trouble** + mint fresh token thì lần 3–4 trả `incorrect` (clean). Test trên exit GeoNode AT&T `108.90.64.126`: `tokfail → trouble → invalid` (parity=0) và `trouble → trouble → (reload) trouble → invalid` (parity=1). `@example.invalid` synthetic cũng clean bình thường; domain không phải nguyên nhân. Vẫn có exit burned thật (fail 12–17 tries liên tiếp) nên cần cap retry/reload.
- **SUPERSEDES fail-fast 3.11:** dòng "`trouble sending a login link` → `blocked=true` ngay (canary_trouble_link/trouble_link_delivery)" KHÔNG còn đúng với hành vi Yelp 2026-12-23; nó reject oan exit sạch và gây 0 verdict/burn hàng loạt. Thay bằng **retry ladder bounded**: fresh token mỗi lần; sau 2 `trouble`/`unable` liên tiếp → reload `/login/` (reset csrf, rearm widget); tối đa ~4 attempts + 1–2 reload rồi mới burn; áp dụng cả canary (vẫn gate clean = `invalid|valid|closed`, KHÔNG nới gate). `r403/r407/429` vẫn xử lý immediate/pause như cũ; 2FA/link_device gate giữ nguyên.
- **Throughput đo được (1 page):** warmup mint đầu 8–12s (có lúc tokfail 12s); serial 8 token 9.97s (0.80 token/s); 8 widget song song 7.22s (1.11 token/s); 32 widget song song chỉ 28/32 token trong 31.2s (0.9 token/s, bão hoà); 2 tab cùng Chrome 12 token/15.5s (0.77 token/s, tệ hơn). 8 POST song song wall 1.7–2.9s; 32 POST song song wall 4.76s, 0×429/403. ⇒ 1 page/1 worker trần ~1 token/s → 100 dòng/20s bất khả thi trên 1 page; cần ≥5–6 Chrome process độc lập (hoặc hạ mục tiêu). Kế hoạch chi tiết: `PRECHECK_OPTIMIZATION_PLAN.md`.
- **Giữ nguyên mọi invariant khác:** `__hcErr` (không `__fcErr`), fingerprint parity + `--force-device-scale-factor=1` (không CDP `setDeviceMetricsOverride`), timeout floor 20 phút, `MAX_SESSION_BURNS=30`, SocksNode/GeoNode fallback + token rotation, `seedPrecheckCaches`/`PRECHECK_CACHE_DIR`, synthetic canary gate. Chưa sửa code trong đợt finding này; docs + plan trước.
