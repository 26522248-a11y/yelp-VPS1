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
