# PRECHECK OPTIMIZATION PLAN — 100x speed & 100x less flaky

> Ngày: 2026-12-23. Căn cứ findings trong `PRECHECK_DEBUG.md` mục 9 và `DO_NOT_REGRESS.md` 3.12.
> Goal v2 (user 2026-12-23): **flaky -100x, speed +1000x, proxy bytes -1000x**. Mục 0.1 phân tích feasibility: flaky 100x khả thi; speed 1000x và proxy bytes 1000x **bất khả thi vật lý** với kiến trúc Yelp login + hCaptcha hiện tại; plan cam kết mức tối đa khả thi (speed ~100x, proxy ~15–140x tùy baseline, floor ~2.3KB/row).

## 0.1 Goal v2 & feasibility (bắt buộc đọc trước khi hứa target)

| Goal | Yêu cầu | Khả thi? | Trần/lý do |
|---|---|---|---|
| Flaky | giảm 100x | **CÓ** | false-burn từ ~90–100% (1 trouble → bỏ exit) xuống <1% nhờ retry/reload ladder; ≥99% run đạt verdict |
| Speed | tăng 1000x | **KHÔNG** trên 1 host/proxy | Baseline flaky 0.07–0.08 dòng/s → 1000x = 70–80 dòng/s; clean 1 worker ~0.25 dòng/s → 1000x = 250 dòng/s. Token single-use + trần ~1 token/s/page ⇒ cần **≥70–250 Chrome process + exit sạch đồng thời**; B chỉ 24 core/16GB, proxy quota hữu hạn, Yelp/DataDome rate-limit. Mức khả thi: **4–7 dòng/s** (16–20 worker) = ~60–100x so baseline flaky; 100 dòng ~15–25s |
| Proxy bytes | giảm 1000x | **KHÔNG** | Mỗi verdict bắt buộc 1 POST body chứa token hCaptcha ~1.9KB (quan sát 1,923–1,966 chars) + email/pass/csrf + JSON response ~175B + headers ⇒ **floor ~2.3KB/row** (chưa tính hCaptcha mint + page load). 1000x so 12.4KB/row cũ = 12.4B/row; so cold 339KB/row = 339B/row — nhỏ hơn cả response JSON tối thiểu. Mức khả thi: ~2.5–3.5KB/row steady-state (1 clean session reuse, retry cap) = **~4–5x** so best cũ 12.4KB/row, **~15–20x** so flaky ~50KB/row, **~100–140x** so cold 339KB/row |
| Proxy exits | giảm 1000x | **Một phần** | 1 exit sạch reuse 100–250 dòng (BUDGET 250) ⇒ ~0.004–0.01 exit/row; 1000x so 1 exit/row = 0.001 exit/row (1000 dòng/exit) vượt budget 250/exit đã đo, cần test/pacing mới; chỉ khả thi nếu Yelp cho >250–1000 POST/exit (chưa chứng minh) |

**Điều kiện duy nhất để 1000x khả thi:** phải thay oracle hiện tại (bỏ POST `/login/newajax` + hCaptcha token, hoặc xác thực offline/local, hoặc endpoint khác không cần token). Bất kỳ oracle qua mạng nào cũng có response+request > ~200B/row nên proxy 1000x so best cũ là bất khả thi; muốn 1000x speed phải horizontal fleet ~10+ host + proxy pool lớn và chấp nhận rủi ro block/ban.

## 0. Định nghĩa "100x" và baseline

| Hạng mục | Baseline hiện tại | Target khả thi (cam kết) |
|---|---|---|
| Throughput hiệu dụng (nhiều worker) | 0.07–0.08 dòng/s khi soft-block (5 dòng 60–70s); clean 1 worker ~0.25 dòng/s (100 dòng ~6–6.5 phút) | **≥4–7 dòng/s** steady-state (16–20 worker), 100 dòng ≤20–25s (~60–100x vs baseline flaky) |
| Flake / false burn | 1 lần `trouble` → bỏ exit; canary gate reject exit sau 1 POST → 0 verdict windows | false-burn <1% (**~100x**); ≥99% run hoàn tất; ≥95% exit sạch được cứu sau retry/reload |
| Bytes/row (warm) | clean warm ~3–6KB/row; flaky 5-row test ~52KB/row; best cũ 12.4KB/row; cold cũ 339KB/row | **~2.5–3.5KB/row** (floor ~2.3KB); ≤4KB/row kể cả retry; không vượt 1.5x worst-case |
| 1 page / 1 worker | ~0.25 dòng/s clean, ~0.07 khi flaky | **~0.25–0.35 verdict/s** (trần ~1 token/s); 100 dòng/20s trên 1 page bất khả thi về vật lý |

**Định nghĩa worker:** 1 worker = 1 Chrome process + 1 exit/sticky proxy session. Muốn ≥5 dòng/s phải chạy ≥16–20 worker độc lập (hoặc "1 supervisor worker" spawn nhiều Chrome process, nhưng bản chất vẫn là nhiều process). Nhiều tab trong cùng 1 Chrome KHÔNG scale (đo được 0.77 token/s, tệ hơn 1 tab).

## 1. Root cause & bottleneck (từ số đo)

1. **Token single-use:** reuse token → `unable to log you in right now`; bắt buộc mint mới mỗi POST.
2. **Mint bottleneck:** hCaptcha execute ~1 token/s/page; 8 widget song song chỉ ~1.11 token/s, 32 widget bão hoà ~0.9 token/s + rớt token; 2 tab cùng Chrome tệ hơn. Warm mint ~1.25s/token; mint đầu 8–12s hoặc tokfail 12s.
3. **POST không phải bottleneck:** 32 POST song song wall 4.76s (~6.7 POST/s), 0×429/403 trên encoded path (cần xác nhận lại trên exit sạch).
4. **Flaky chính là risk decision theo request/token:** `trouble sending a login link` xuất hiện 1–3 lần đầu trên exit sạch, có thể recover sau khi reload `/login/` + mint token mới; fail-fast hiện tại biến nó thành chết exit.
5. **Page-load/burn overhead:** mỗi exit mới tốn ~86–92KB warm; exit bị fail-fast sau 1 POST lãng phí gần như toàn bộ page load.

## 2. Workstream P0 — Retry/reload state machine (giảm flaky ~100x)

Sửa `agent/src/precheck/worker.js` (và test tương ứng), giữ nguyên mọi invariant.

### 2.1 Exit/page state
Thêm state theo page/exit:
- `comparisons` (invalid+valid+closed), `troubleStreak`, `unableStreak`, `tokFailStreak`, `troubleReloads`, `rowAttempts`.
- Reset `troubleStreak`/`unableStreak` khi có comparison; `troubleReloads` reset khi comparison hoặc sau `N` POST sạch.
- `tokFail` hiện đã rearm 3 lần; bổ sung reload sau 2 tokfail liên tiếp (mint đầu 12s vẫn giữ fail-fast poll 12s).

### 2.2 Retry ladder cho `trouble` / `unable` / `magic_route`
- Mỗi row tối đa `ROW_ATTEMPTS=3–4` lần POST (fresh mint mỗi lần; không reuse token).
- Sau **2 lần liên tiếp** `trouble`/`unable`/route-noise trên cùng page:
  1. `hydrate(lane, 3, false)` reload `/login/` (cache ấm), lấy `csrf` mới, `armWidget(lane)`.
  2. Reset streak/reload counter; tiếp tục thử cùng row.
- Chỉ burn exit khi:
  - đã ≥2 reload và ≥4 lần non-comparison liên tiếp với 0 comparison, **hoặc**
  - `troubleReloads` vượt cap, **hoặc**
  - gặp `r403/r407/429`/`link_device` gate như cũ.
- Không ghi `unknown`/không tiêu row slot khi retry; hết attempt thì để row `pending` cho run requeue.
- Nếu 1 row đã có comparison (invalid/closed/valid) thì exit chứng minh sạch: không burn vì trouble lẻ sau đó; vẫn áp dụng reload/retry.

### 2.3 Canary gate
- Canary dùng cùng retry ladder: tối đa `CANARY_ATTEMPTS=4` fresh token + tối đa 1–2 reload trước khi kết luận `canary_trouble_link`/`canary:error`.
- Gate clean giữ nguyên: chỉ `invalid|valid|closed` mới pass; KHÔNG nới gate, KHÔNG dùng real ledger account làm canary.
- Log rõ `canary_retry`, `canary_reload`, `canary_verdict`.

### 2.4 Lưu ý bytes/flaky
- Retry cap để không đốt proxy trên exit burned thật: 4 attempts × (~2 POST + mint) ≈ vài KB + 1–2 reload cache ấm; rẻ hơn nhiều so với bỏ exit rồi page load exit mới (~90KB).
- Tiếp tục fail-fast với `r403/r407` và pause 429; không retry mù.

## 3. Workstream P1 — Tăng throughput (tiến tới ~100x hiệu dụng)

### 3.1 Scale worker process (đòn chính)
- Chạy **16–20 worker = 16–20 Chrome process + 16–20 sticky exit sạch**; mỗi worker 1 page.
- Với p(clean token) ~0.25–0.35 và mint ~1 token/s: 1 page ≈ 0.25–0.35 verdict/s; 16–20 worker ≈ **4–7 verdict/s** → 100 dòng ≈ **15–25s** nếu exit pool đủ sạch và scheduler reuse tốt.
- Worker không bị giới hạn bởi 1 page: scheduler giữ pool clean session; khi session burn, thay exit mới; backpressure khi burn rate/429 tăng.

### 3.2 Pipeline mint/POST trong 1 page
- Overlap `mint(i+1)` với `POST(i)` (double-buffer) để giấu POST ~0.6–1s vào mint ~1.25s → tăng ~25–35% mỗi page.
- Cho phép **2–4 widget** mint song song (đo 8 widget ~1.4x, 32 widget rớt token) nếu tỉ lệ token lỗi thấp; cap cứng để tránh flaky.
- POST batch 2–4 song song sau khi có token (32 POST song song wall 4.7s, 0 429/403) — cần test lại trên exit sạch để xác nhận verdict/rate limit.

### 3.3 Giảm overhead cố định
- **Chunk coalescing:** gộp chunk nhỏ để mỗi worker/exit xử lý ≥100 dòng; tránh `--chunk 1` + nhiều worker (mỗi job = page load mới). Default `--workers 16–20 --chunk 100` khi pool sạch.
- **RELOAD_EVERY boundary:** sửa để không reload ở POST cuối chunk (hoặc default 150/0) — tránh tốn ~86–92KB page load vô ích mỗi chunk.
- **Cache seeding:** `seedPrecheckCaches` hiện copy đồng bộ ~23MB/slot trước khi spawn (20 worker ≈ 460MB copy). Đổi sang lazy/parallel copy có timeout, hoặc seed 2 slot đầu rồi copy song song trong lúc spawn; đo startup trước/sau. Giữ `_local/precheck-cache` warm.
- **Clean session reuse xuyên chunk:** giữ `takeCleanSession` hiện có; thêm health score & TTL; tránh tạo exit mới nếu session sạch còn tốt.
- **Burned exit memory:** lưu IP hash/ASN burn gần đây vào kv TTL ngắn (2–4h), scheduler tránh chọn lại; với GeoNode random session vẫn hữu ích nếu trùng ASN.

### 3.4 Kỳ vọng throughput theo cấu hình
| Cấu hình | Kỳ vọng (sau P0+P1) |
|---|---:|
| 1 worker 1 page | ~0.25–0.35 dòng/s (100 dòng ~5–7 phút) |
| 8 worker | ~2–2.8 dòng/s (100 dòng ~36–50s) |
| 16–20 worker | **~4–7 dòng/s (100 dòng ~15–25s)** |

> Lưu ý: 1 worker-1 page **không thể** 100 dòng/20s; nếu yêu cầu "1 worker" là 1 process thì cần định nghĩa lại worker = supervisor nhiều Chrome con, hoặc chấp nhận ~1.5–2 phút/100 dòng.

## 4. Workstream P2 — Observability, tests, chẩn đoán

### 4.1 Metrics/events cần thêm
- `trouble_try`, `trouble_recover` (sau bao nhiêu attempt/reload), `tokfail`, `reload_after_trouble`, `canary_retry`, `canary_reload`.
- `rows_per_sec`, `bytes_per_row`, `exit_false_burn`, `row_attempt_hist`.
- Giữ `route_noise_body` redact email; `BW_DIAG=1` top URLs.

### 4.2 Test offline (không proxy) — lock hành vi mới
1. Fake response sequence `trouble → trouble → reload → invalid`: same exit được reuse, retry không ghi verdict sai, reload đúng 1 lần.
2. `tokfail → rearm → invalid`: không POST khi token rỗng.
3. Token reuse: worker không bao giờ dùng lại token cũ (assert token mỗi POST khác nhau).
4. Canary retry: `trouble×3 → reload → invalid` pass; `trouble×4` → `canary_trouble_link` burn; gate vẫn chỉ `invalid|valid|closed`.
5. Row có comparison rồi trouble lẻ: không burn exit.
6. Burn sau cap: ≥4 non-comparison + 2 reload → burn; không loop vô hạn/không quá budget.
7. RELOAD_EVERY: không reload ở POST cuối chunk; `RELOAD_EVERY=0` tắt.
8. `seedPrecheckCaches` lazy/parallel không làm mất cache; `CACHE_DIR`/`PRECHECK_CACHE_DIR` giữ nguyên.
9. Scan không có `__fcErr`; giữ `__hcErr` fail-fast callbacks/cap 12s.

### 4.3 `tools/precheck-diag.js`
- Thêm env/flag `--tries N` (mặc định 4) + reload ladder; diagnosis thêm:
  - `CLEAN` sau retry (log `recoveredAfterTries`),
  - `BURNED_AFTER_RETRIES` (phân biệt với `SOFT_BLOCK_TROUBLE_LINK` cũ),
  - `TOKFAIL`.
- Self-test: CLEAN; recovered; burned.

## 5. Workstream P3 — Benchmark & rollout acceptance

Benchmark dùng `--data` tạm + synthetic rows (không ghi ledger thật), chạy lặp 5–10 lần để đo flaky:

| Gate | Điều kiện pass |
|---|---|
| G1 single-exit diag | CLEAN trong ≤4 tries, false-burn 0; bytes ≤150KB cho exit đầu |
| G2 5-row synthetic 1 worker | ≥4/5 lần pass; `invalid=5 link=0 error=0`, routeNoise=0; không `canary_trouble_link` oan |
| G3 100-row synthetic 16–20 worker, chunk 100 | wall ≤30s (stretch ≤20s); ≥99% rows resolved; 5 run liên tiếp ≥4 pass; bytes/row ≤8KB |
| G4 flaky | so với baseline: false-burn giảm ≥100x (từ ~1 xuống <1%); run fail do soft-block <1% |
| G5 production | rollout `--limit 10–25` trước, theo dõi Telegram/health; sau đó mới scale |

## 6. Thứ tự thực hiện

1. **P0 now:** sửa worker retry/reload + canary ladder + offline tests (không đổi proxy/bytes invariant). Đây là fix chính cho 0 verdict hiện tại.
2. **P0.5:** chạy diag + 5-row synthetic verify recovery (tốn ít proxy).
3. **P1:** chunk coalescing, RELOAD_EVERY boundary, lazy cache seeding, pipeline mint/POST, session health.
4. **P2:** metrics + benchmark offline/fake; cập nhật PRECHECK_DEBUG/DO_NOT_REGRESS.
5. **P3:** benchmark 16–20 worker temp data; nếu pass mới chạy production batch nhỏ.

## 7. Rủi ro / điều kiện cần theo dõi

- Yelp/DataDome có thể đổi risk policy bất kỳ lúc nào; retry ladder là giảm flaky chứ không miễn nhiễm.
- Proxy quota GeoNode/SocksNode hữu hạn (SocksNode đang 402): retry cap + cache seeding + chunk≥100 là bắt buộc; đo bytes/row sau từng phase.
- Burst 32 POST song song mới test trên exit trouble (toàn 200, không 429/403); cần xác nhận trên exit sạch trước khi dựa vào POST pipeline.
- Không nới canary gate, không dùng real ledger account làm canary, không quay lại `__fcErr`/CDP device metrics override.
- Token hCaptcha single-use: mọi thiết kế cache/reuse token đều vô hiệu, không thử lại hướng đó.
