# REQUIREMENTS — Yelp Agent v2

> Đặc tả yêu cầu của hệ thống đăng review Yelp có kiểm soát. Nguồn đối chiếu:
> `systemdesign.txt` (walkthrough chi tiết), `ARCHITECTURE.md`, `AGENTS.md`,
> `config.yaml` (strict schema) và mã nguồn hiện tại.
> Trạng thái: **đã duyệt** — đặc tả hiện hành của hệ thống.

## 0. Phạm vi

**Trong phạm vi**

- Một engine duy nhất đăng review: mở đúng 1 Chrome/account, auth in-place,
  journey thật, submit trong browser.
- Hàng đợi bền (SQLite) với máy trạng thái 4 trạng thái + sổ lịch sử vĩnh viễn.
- Hàng phụ trợ: policy pacing/graph, sinh nội dung bằng LLM, observer hậu kiểm,
  đẩy profile lên Google Sheet, proxy pool, daemon 24/7.

**Ngoài phạm vi**

- Không có pipeline Recon → Action, không handoff Chrome giữa giai đoạn,
  không lease 2 đồng hồ. Không có entrypoint thứ hai ngoài `agent/bin/cli.js`.
- Không tạo review bằng GQL thuần (transport khác `browser` bị `CONFIG_ERROR`):
  mọi mutation phải có page load thật.
- Không commit secret: cookie/token/proxy credential nằm ngoài cây git.

## 1. Nguyên tắc ràng buộc thiết kế

| # | Nguyên tắc | Ý nghĩa kiểm chứng được |
|---|---|---|
| 1.1 | Single writer | Một SQLite, một engine tuần tự cho mỗi worker; CLI và daemon dùng chung `Runner` với pool `posting.concurrency` (claim SQLite chặn 2 item cùng account chạy song song); lock đơn ghi |
| 1.2 | Never guess | Thiếu city/tz/proxy pin thì skipp có mã, không tự bịa giá trị |
| 1.3 | Idempotent + bằng chứng | Chạy lại cùng job không tạo bài trùng; kết quả luôn có snapshot/log kèm theo |
| 1.4 | Zero-write / zero-network khi dry-run | `--dry-run` = plan-only: 0 Chrome, 0 mạng, 0 ghi DB, 0 lockfile |
| 1.5 | Không bí mật trong log | JSONL append-only đã redact (password/cookie/session/proxy auth) |
| 1.6 | Không xoá thứ không tái tạo được | Chrome profile theo account và `review_history` không bị `clean` xoá |

## 2. Yêu cầu chức năng

### FR-1. CLI, envelope và exit code

- FR-1.1 Hệ thống PHẢI có đúng một entrypoint `agent/bin/cli.js`; không tạo thêm
  `recon.js`/`action.js`/`orchestrator.js`/`identity.js`/`baseline.js`/`graph.js`/`session.js`.
- FR-1.2 Mọi lệnh có `--json` PHẢI in ra đúng 1 object JSON trên stdout
  (`{ok, code, exit, summary, data, next}`); không `console.log` trong command.
- FR-1.3 Exit code: `0` xong/không còn việc, `1` config/usage/code, `2` rate-limit/timeout,
  `3` `SCHEMA_DRIFT`, `4` cạn proxy/session/account. Khi nhiều mã cùng xảy ra, thứ tự ưu
  tiên là `1 > 3 > 4 > 2`.
- FR-1.4 Batch mặc định `--limit 10`; `--all` PHẢI chỉ định rõ và không chạy khi chưa
  `--dry-run` trước đó.
- FR-1.5 Các lệnh read-only (`status`, `inspect`, `health`, `snapshot`) KHÔNG cần lock;
  `seed`/`gen`/`identity`/`observe`/`profiles` không giữ WorkerLock của daemon;
  `run`/`post`/`batch`/`daemon`/`clean --vacuum` có giữ. `validate` không lấy lock qua
  context: nó stop daemon trước, rồi tự lấy lock riêng trong lúc chạy.
- FR-1.6 `--offline` dùng adapter giả lập, không mở mạng/Chrome.
- FR-1.7 Sai kiểu/khoá lạ trong `config.yaml` PHẢI bị từ chối ngay khi boot (strict schema).
  Thứ tự ưu tiên cấu hình: `DEFAULTS (config.js) < config.yaml < env < CLI flags`.

### FR-2. Hàng đợi, máy trạng thái và lịch sử

- FR-2.1 Item có đúng 4 trạng thái: `PENDING`, `RUNNING`, `DONE`, `DEAD`.
  `claim()` chuyển `PENDING → RUNNING` trong 1 transaction; startup recovery đổi
  `RUNNING → PENDING` (process chết giữa job không kẹt hàng đợi).
- FR-2.2 `UNIQUE(account, target)` + `idem_key` chống trùng; `DONE` là terminal.
  `DEAD → PENDING` chỉ qua `retry-dead` có chủ đích.
- FR-2.3 `mutated = 1` PHẢI đặt ngay trước khi bấm Post. `retry-dead` mặc định GIỮ
  `mutated=1`; chỉ `--force-unmutate` / `--unlock-email` mới thay đổi.
- FR-2.4 Hệ thống PHẢI duy trì `review_history` (schema hiện tại `user_version = 14`) là sổ
  sự thật vĩnh viễn cho cặp (account, target): `verdict` created/already, `encid`,
  `rating`, `text_hash`, `posted_at`, `latest_bucket`, và 4 cột đo T+30 phi-PII
  `style`/`account_tier`/`geo_rank`/`auth_mode`. `clean`/archive không chạm bảng này.
  `complete()`/`seedDone()` tự ghi history nên lịch sử sống độc lập với vòng đời item.
- FR-2.5 `items` KHÔNG chứa `session_json`/`recon_json`; auth nằm ở `accounts.session_json`.
- FR-2.6 Trần retry: `action.maxAttempts = 4`; hết trần hoặc lỗi permanent/drift → `DEAD`.
  Lỗi retryable đi theo backoff (`retryBaseMs=1500`, `retryMaxMs=120000`); pacing giữa
  2 job = `1000/ratePerSec` ±10% (`ratePerSec=0.8`).

### FR-3. Account, geo pin và proxy pin

- FR-3.1 Mỗi account PHẢI có city/tz/proxy đã pin trước khi đăng; thiếu → skip có mã
  (`ACCOUNT_GEO_UNPINNED`), không tự bịa.
- FR-3.2 `accounts.metro` là neo nhà cố định; đổi metro bị chặn. Lệnh `identity --action
  pin/import` ghim geo/proxy; `--auto-pin` tự chọn, `--repin` ghi đè. Sau khi đã pin,
  `identity --action pin` từ chối `--city` khác metro (`account geo is locked to <old>`)
  trừ khi truyền `--force-geo`.
- FR-3.3 `seed.requireTargetCity = true`: target thiếu city là hard blocker.
- FR-3.4 `preflightInfraGate` chạy đồng bộ trước khi mở Chrome: pin + proxy còn trong pool/
  healthy, city/metro khớp state proxy (cho phép cụm DC/MD/VA, NY/NJ, OR/WA, MO/KS, IL/IN,
  PA/NJ; metadata chỉ có `country: US` thì cho qua), gateway đăng bài không trùng observer
  khi `allowSharedGateway=false`, và không trùng exact-IP `/24` **trên cùng target**.
  `exitIp` chưa biết → cho qua (không fail-closed); gate không gọi mạng, không phạt health proxy.

### FR-4. Auth và magic link

- FR-4.1 Mỗi job mở đúng 1 Chrome persistent profile (`agent/data/profiles/<sha1(email)>`).
  Đã đăng nhập thì dùng luôn; gặp `/login` thì cold login trong cùng Chrome;
  không kết luận được → retryable.
- FR-4.2 Magic link = exit bẩn: `link_attempts` tăng theo account, trần
  `recon.linkMaxAttempts = 10`. Còn lượt và xoay được exit cùng vùng
  (state/`-city-`, `exitGeo.verify` khi `verifyExitGeoOnRotate = true`) → pin exit mới,
  `LINK_ROTATE_RETRY` với backoff `linkRotateMs = 30000` (30–36 giây) + jitter.
  Khi `rotated: false`, chờ 60–120 giây và KHÔNG trừ health của proxy đang ghim.
- FR-4.3 Chạm trần hoặc không xoay được exit cùng vùng →
  `accounts.state = 'needs_email'` + item `DEAD (NEEDS_EMAIL)`. Chỉ `retry-dead` mới mở khoá.

### FR-5. Journey và submit (browser transport)

- FR-5.1 `adapters.actionTransport` chỉ nhận `browser`; GQL create không page load bị chặn.
- FR-5.2 Journey bắt buộc: search → trang `/biz` → dwell ngẫu nhiên (mặc định 2.5–7s)
  → scroll/đọc hours+tz → xác nhận CTA → mở form. CTA phải phân biệt write/draft/edit,
  tránh link header chung.
- FR-5.3 Chọn sao bằng click chuột CDP; KHÔNG bấm Post nếu chưa xác nhận sao và nội dung
  (editor length verdict trong khoảng 95–105% mới được gửi).
- FR-5.4 `timeVisited` lấy từ nguồn duy nhất `content/timing.js`
  (`sampleTimeVisited`, cửa sổ 11:00–20:00); thiếu hours thì đọc giờ từ trang `/biz`
  rồi lưu `hours_json`.
- FR-5.5 Kết quả submit lấy từ Network tap của request CreateReview; nếu chuyển trang
  sang `/review_share/<biz>/review/<encid>` thì encid lấy từ URL là authoritative.
- FR-5.6 Engine đóng Chrome graceful 3s rồi kill cây; lỗi đóng không được làm hỏng job đã xong.
  Mọi snapshot drift đều đã sanitize (strip script/style/svg/base64, che cookie/token).

### FR-6. Reconcile guard (chống trùng bài)

- FR-6.1 Guard mặc định BẬT (`action.guard: true`). Điều kiện chạy:
  `guard && (attempts > 1 || mutated === 1)`.
- FR-6.2 Trước khi submit lại, engine PHẢI đọc `listMyReviews`/bucket; nếu account đã có
  review cho biz đó → `DONE` với verdict `already`, via `reconcile-guard`, không submit lần 2.
- FR-6.3 Tắt guard bằng `--no-guard` (hoặc `--guard=false` / `action.guard: false`) để đi
  thẳng login → review → observe; chỉ dùng khi chấp nhận rủi ro trùng bài.
- FR-6.4 TIMEOUT/NETWORK_TIMEOUT có `submitStarted` hoặc `attempts > 1` + guard →
  reconcile trước khi kết luận; bài đã lên thì `DONE/already`.

### FR-7. Pacing, active hours, graph và quarantine

- FR-7.1 Chỉ chạy trong cửa sổ `policy.activeHours` (mặc định 8.5–22 theo tz của account);
  ngoài cửa sổ → defer `OUTSIDE_ACTIVE_HOURS` + jitter mở cửa 0–75 phút theo
  `(account, target)` để item nạp ban đêm không nổ đồng loạt lúc 08:30:00.
  `--ignore-active-hours` bỏ qua cửa sổ (trần magic-link 10 lần cùng geo vẫn áp dụng).
- FR-7.2 Account: cách nhau 18–36h; tối đa 3 `DONE`/7 ngày (nick dày), **2/7 ngày** cho
  nick mỏng (`review_count <5`, hoặc `age_days 1–179`; `age_days=0/null` không được miễn).
- FR-7.3 Target cooldown theo `review_count`: `<30` → 48–96h; `30–150` → 12–24h;
  `>150` → 6–12h. Trần tạo mới 7 ngày trượt (burst): small 2 / medium 4 / large 7;
  trần 30 ngày (sustained): small 5 / medium 10 / large 20 (`targetWeeklyCap*`/`targetMonthlyCap*`), khử trùng theo `(account, target)`.
  Quán mỏng (`< fragileTargetMaxReviews = 20`) chỉ nhận nick dày (`review_count >=5`)
  cùng metro; nick mỏng hoặc khác metro bị `TARGET_TOO_SMALL` trừ khi
  `--allow-small-target` (lưu vào payload) hay `allowCrossMetroOnSmall = true`.
  Target `review_count >= 100` bỏ qua graph check (`skipped: large_target`).
- FR-7.3b `targetNrrSpikeCheck`: đếm **`COUNT(DISTINCT review_encid)`** có bucket
  `notRecommended`/raw `filtered` trong `targetNrrSpikeWindowDays = 7`; `> threshold = 2`
  → chặn cả seed lẫn preflight với `TARGET_NRR_SPIKE`. Một bài bị check D1/D3/D7 vẫn là 1.
- FR-7.4 `policy.checkGraph` chặn cả ba mẫu: (a) quán nhỏ `<50` review dùng chung quá
  2 target với một peer; (b) lockstep 72h; (c) near-biclique
  `deg >= 3 && onAlias >= 3 && density > 0.5`.
- FR-7.5 Reserve slot: `reserveTarget` + `markMutated` thực hiện trước khi Post
  (với browser qua `onPhase('submit')` đúng lúc bấm Post). Còn phải chờ →
  `TARGET_COOLDOWN`.
- FR-7.6 Quarantine account: observer thấy **≥2 `encid` khác nhau** rơi bucket xấu
  (`notRecommended`/`removed`) → `accounts.state = 'quarantined'` kèm `quarantined_at`.
  Một review bị nhiều cohort (D1/D3/D7) chỉ tính 1. `quarantined` là trạng thái bất biến
  qua `seed`; chỉ `identity --action unquarantine --email <e>` mới mở khoá.
  `hidden_rate`/`strikes` cập nhật mỗi lần đọc bucket. Một bài NR đơn lẻ → nghỉ
  `nrSingleStrikeRestDaysThin = 14` (nick mỏng) hoặc `nrSingleStrikeRestDaysSeasoned = 5`
  (nick dày) kể từ `checked_at` gần nhất, trả `ACCOUNT_NR_COOLDOWN`.
- FR-7.7 Runner có mạch ngắt mềm: `infraStreak >= 5` lỗi hạ tầng liên tiếp (DONE reset
  streak) → dừng vòng hiện tại với `runner_infra_stop`.

### FR-8. Sinh nội dung review (gen)

- FR-8.1 Pipeline 4 pha cho `--text auto`: Enrich → chọn cặp qua toàn bộ gate → gọi LLM
  ngoài mọi transaction → commit item atomically. Lỗi LLM = 0 Chrome, 0 request Yelp,
  0 item. Dry-run không gọi LLM (đánh dấu `gen: deferred`).
- FR-8.2 Rút theo 4 persona weighted: quick 25% (25–75 từ, tối đa 3 câu),
  standard 45% (75–160 từ), detailed 20% (160–320 từ, `requireDetail`),
  enthusiastic 10% (40–130 từ, tối đa 2 dấu `!`). Ngoài guard toàn cục 25–400 từ.
- FR-8.3 Văn bản sinh ra PHẢI qua lint theo style + chốt chống trùng: cấm mở đầu mẫu,
  cấm cliché, khác 6 từ đầu, Jaccard ≥ 0.40 thì loại. Cấm tuyệt đối 6 cụm sáo:
  "Hidden gem", "Hands down", "From the moment I walked in", "Can't recommend enough",
  "10/10 would recommend", và tên nhân viên bịa (`Ask for <Name>`) trừ khi có trong
  `staffNames` tường minh.
- FR-8.2b Độ dài `sampleLongTailWordTarget(seed)` lệch phải trong **50–220 từ**
  (25% 50–70, 55% 75–125, 20% 130–220; trung vị ~85–105) và hướng dẫn 1–2 đoạn.
  Prompt yêu cầu 1–2 `concreteAnchorsForCategory` theo ngành (quán ăn, salon, sửa chữa,
  y tế, bán lẻ) để bài có chi tiết trải nghiệm thật thay vì khen chung.
- FR-8.2c `--rating auto` rút tất định 60% 4★ / 40% 5★ theo
  `hashUnit('rating:'+account+':'+alias)`, không bao giờ 3★. `--rating 4/5/3` tường minh
  luôn thắng auto (kể cả ô rating trống trong file khi CLI đã truyền số). Prompt 4★ bắt
  buộc một điểm góp ý nhẹ; 5★ mới là “nitpick optional”.
- FR-8.4 `batch --text auto` chỉ cho `--limit <= 3`; lô lớn hơn PHẢI pre-generate bằng
  `gen --out` (định dạng `alias|1|rating|text`) để duyệt nội dung trước.
- FR-8.5 Cần `LLM_API_KEY` trong env; key/model/URL không nằm trong `config.yaml`.

### FR-9. Observer (hậu kiểm)

- FR-9.1 Pool observer là file riêng, PHẢI khác ASN/gateway hostname với pool đăng bài;
  trùng gateway bị `CONFIG_ERROR` trừ khi `observer.allowSharedGateway = true`
  (khi đó trả `warnings: ['shared_gateway']`).
- FR-9.2 Mỗi review thành công sinh cohort 1/3/7/30 ngày; đọc bucket ẩn danh với
  `cookies = []` là bất biến.
- FR-9.3 `enrichMany`: cache-hit = 0 request; miss thì batch resolve + batch feed cho mỗi
  chunk 5–8 alias (`observer.batchSize`, mặc định 6), keep-alive theo exit, tối đa
  `min(số exit, 5)` worker; 429/lỗi cục bộ hạ chunk về 1 trên exit khác.
- FR-9.4 `runDueChecks`: group due row theo `business_alias`, gom unique `encid`, gọi
  `verifyEncids(alias, encids)` **một lần/quán** (không phải một lần/review/cohort);
  tối đa `min(số exit, 4)` worker; bucket `unknown` không ghi `checked_at` và báo cáo
  PHẢI kèm `coveragePct` thay vì im lặng coi là còn sống. `notRecommendedReviews` phân
  trang tối đa 4 trang; hết trang mà còn `hasNextPage` → `paged_out`, không bao giờ
  kết luận sai `not_found`.
- FR-9.6 Chuyển bucket lần đầu sang `notRecommended` / `removed` -> gửi Telegram
  `review_nr` / `review_removed`; cùng một review không lặp lại ở các cohort sau.
- FR-9.5 Key Fusion tuỳ chọn: env `YELP_FUSION_API_KEY` thắng, else
  `agent/data/fusion.json`; không có key thì dùng public GQL.

### FR-10. Google Sheet export

- FR-10.1 Sau mỗi lần enrich/lấy profile, engine tự đẩy snapshot lên Sheet một lần
  **sau khi Chrome đóng** (`sheet.autoSync`, mặc định true); lỗi chỉ warn và thử lại ở
  job sau. Không cần gọi tay; `profiles --sync-sheet` chỉ để backfill.
- FR-10.2 Cột ghi tab `Tài khoản` (layout 13 cột A–M): A=email, B=password,
  C=Tên profile/URL profile Yelp dạng text thuần (lấy từ `/profile` + `/user_details`, fallback
  link DOM; đè giá trị cũ), D=phân loại tự động (`vip` nếu reviews ≥4 hoặc friends ≥50;
  `normal` nếu reviews ≥1 hoặc bạn ≥1, gộp legacy `Thường`; còn lại `Trắng`), E=reviews,
  F=photos, G=friends, H=`Trạng thái` (`Sai pass`/`Valid`/`Used`), I=`Phiên` (cookie string),
  J=`Home address`, K=`Current location` (vị trí phiên từ cookie), L=`Inferred address`
  (vùng suy luận từ recentlocations/lịch sử), M=`Đã review map` (tên quán đã map từ
  `review_history`/`targets`; để trống nếu chưa map target nào). Cột legacy `Đã đăng` đã bỏ.
  Row khớp theo email cột A (case-insensitive); nick `state=valid` chưa có dòng được
  tự append; email đã có thì update tại chỗ, không tạo dòng trùng; các dòng sort
  `vip → normal → Trắng`.
  - `Sai pass` = account dead/banned/closed/removed/needs_email/invalid hoặc precheck
    invalid/closed/link (kể cả dòng legacy tra ledger); `Valid` = đúng pass chưa dùng review;
    `Used` = đã dùng review/có map review.
  - Header tự thêm và grid tự nới tới đủ 13 cột trước khi ghi; profile snapshot có thể chứa
    `geoProfile`, `currentLocation`, `inferredAddress`.
- FR-10.3 Số `0` là dữ liệu thật: chỉ bỏ qua `null`/`undefined`/`''`; row chưa bao giờ
  sync hợp lệ thì không ghi đè counter đang có trên Sheet.
- FR-10.4 Auth bằng JWT RS256 từ service-account key: chữ ký PHẢI giữ Buffer thô trước
  `b64url()` (base64 string hoá trước sẽ bị re-encode thành UTF-8 → "Invalid JWT Signature").
- FR-10.5 Lỗi auth là `CONFIG_ERROR` kèm `hint`: key thu hồi/không khớp `client_email`
  (`invalid_grant`/`invalid jwt`), hoặc 403 = spreadsheet chưa share cho service account.
- FR-10.6 Cookie string được ghi vào cột I (`Phiên`, layout 13 cột A–M); password ghi cột B.
  `sheet.clearSessionAfterSync` (mặc định false) bật mới xoá `accounts.session_json`
  sau khi sync thành công; `profile_dir` luôn giữ.
- FR-10.7 Tab `Bài đăng` tự tạo: 1 dòng/review (key = encid), cột
  `alias, account, rating, encid, trạng thái, posted_at, bucket, checked_at, link`;
  update tại chỗ sau job và sau mỗi observer check.
- FR-10.8 Telegram review events: `review_done`, `review_already`, `review_nr`,
  `review_removed`; có link Yelp + text review; `alerting.reviewOnly: true` chặn alert
  hạ tầng.
- FR-10.9 **Fast precheck 2 tầng**: `precheck --accounts <file> [--skip-lines N] [--limit N]`
  chạy warm-Chrome worker (port từ `yelp-credential-validation`), 1 sticky GeoNode session
  (`us.proxy.geonode.io:10000`) cho mỗi chunk ≤250 dòng, encoded login POST; verdict xác
  định `valid/invalid/closed`, không đánh dấu invalid cho `link/unable/error`.
- FR-10.10 **Ledger v13**: bảng `precheck_runs`, `precheck_results`, `enrich_queue`; lưu
  cookie captured local-only (`cookie_json`) cho verdict `valid`; artifact JSONL/report
  không chứa password/cookie (chỉ `cookieSaved`/`cookie_ref`).
- FR-10.11 **Router/Enrich**: chỉ account `valid` được enqueue enrich; `validate --precheck-run
  <runId>` ưu tiên inject cookie precheck → `authMode=cookie_reuse` nếu `/profile` hợp lệ,
  fallback cold login nếu cookie hết hạn/challenge (`login_fallback`).
- FR-10.12 **Pipeline status**: `pipeline status --run <id> [--reveal]` chỉ đọc ledger
  precheck (read-only). `pipeline run` đã bỏ. Sau precheck bước enrich mặc định là
  **`enrich-fast`** (FR-10.14); nhánh validate chỉ chạy trực tiếp bằng
  `validate --precheck-run <id>` khi chủ đích. Dedupe Sheet/DB/ledger + trong file;
  `--skip-lines 249` để bắt đầu dòng 250 theo yêu cầu nguồn.
- FR-10.13 **Guard**: dừng precheck/pipeline khi `link > 15%`; burned-exit gate 3
  `link/unable` với 0 password comparison trong 12 POST đầu → burn session, requeue dòng
  chưa có verdict; gate cứng trước khi chạy full: 6/6 dòng có verdict xác định.
- FR-10.14 **Fast enrich offline-first (`enrich-fast`)**: ưu tiên đường không login —
  `src/core/yelpCookieGeo.js` parse cookie ledger offline (sessionLocation, OptanonConsent
  timezone, recentlocations cluster + confidence, wdi/bsi device age, triage) và gọi
  `user_details?userid=` công khai qua pool observer (không gửi cookie account) để lấy
  review/bạn bè/ảnh/name/class. Lưu `currentLocation`, `inferredAddress`, `geoProfile` vào
  `profile_json`; nếu fail bước nhanh thì fallback `validate` cũ (trừ `--no-fallback`).
  Precheck lấy thêm `userId` từ HTML `/profile` (request đã có sẵn) và upsert account valid đầy
  đủ (`pass`, `state=valid`, `profileUrl`, `session={cookies}`) → Sheet có ngay Phiên + userid.
  `enrich-fast --accounts <file>` ghi cookie ledger vào `session` (Phiên), lưu geo offline
  (K/L), và nếu có `userid` thì gọi public lấy stats (C/E/F/G/D). Thiếu 1 trong 2 vẫn
  `tier=fast, ok=true` (`reason=no_user_id` hoặc `geo_*`); chỉ fallback `validate` khi cả geo
  lẫn userid đều thiếu hoặc public fetch lỗi (trừ `--no-fallback`); sync Sheet `append:true`.
  Nhánh `validate` KHÔNG sinh `geoProfile`/`currentLocation`/`inferredAddress` (cột K/L Sheet
  trống) — vì vậy sau precheck phải ưu tiên `enrich-fast`; nick còn thiếu geo bù bằng
  `profiles --reconcile-sheet`.
  Không in cookie/token; không dùng đường này thay thế policy pin/validate hiện có.
- FR-10.15 **Sheet reconcile + trình bày**: `profiles --reconcile-sheet [--dry-run]` backfill
  geo offline từ cookie session/precheck ledger, migrate layout cũ về 13 cột A–M, chuẩn hoá
  class/status, sort `vip → normal → Trắng`, giữ dữ liệu legacy; `--dry-run` không ghi DB/Sheet.
  Tab `Tài khoản` có style nhất quán: freeze header + cột A, header navy chữ trắng, viền
  ngoài/inner, zebra, màu pastel cho class/status, password/cookie `CLIP`, địa chỉ/map `WRAP`.
  Sau mọi thay đổi dữ liệu sheet phải reconcile/kiểm tra DB ↔ Sheet khớp.

### FR-11. Proxy pool và SocksNode

- FR-11.1 Mỗi dòng proxy nhận các dạng: `host:port`, `host:port:user:pass`,
  `kind://host:port`, `user:pass@host:port`, kèm metadata tuỳ chọn cuối dòng
  (`#state=virginia&city=norfolk&session=isp1` hoặc `?...`). Metadata bị cắt trước khi
  dựng URL socket nhưng vẫn nuôi `parseProxyGeo`.
- FR-11.2 `parseProxyGeo` đọc được geo từ username của 5 kiểu provider: SocksNode
  (`state-virginia`), BrightData (`st-va`), Oxylabs (`cc-us-st-...`, `sessid-`),
  Decodo (`region-`, `sid-`) và Static ISP qua metadata. `state` luôn chuẩn hoá về tên
  bang lowercase đầy đủ; kết quả kèm `source: 'meta' | 'username'`.
- FR-11.3 Health: `score = ok*2 - fail*3 - quota*5`; `alive()` loại dead/cooldown.
  `pick` lấy top 60% theo score và xoay vòng; `pickSameGeo` chỉ chọn exit có token state khớp.
- FR-11.4 Engine chỉ nối suffix `-sessid-...-sesstime-...` cho dòng Oxylabs-style `user:pass`
  KHÔNG explicit và KHÔNG tự pin session; nối vào credential static/đã pin session gây
  `407 Proxy Authentication Required`.
- FR-11.5 `proxies --action status/ensure/fetch` quản lý pool qua SocksNode API;
  key chỉ in 8 ký tự cuối (`keyHint`), không lộ trong output/log.

### FR-12. Xử lý challenge (DataDome)

- FR-12.1 HTTP 403 kèm interstitial DataDome (~1.5KB, có `#cmsg`) PHẢI được coi là còn
  giải được: `_waitLoad` poll tiếp (250ms/bước) tới hết budget của bước, vì Chrome thật
  tự giải trong ~5s rồi reload kèm `?dd_referrer=`.
- FR-12.2 Chỉ khi hết budget mới kết luận `CHALLENGE_BLOCKED` / `PAGE_LOAD_INCOMPLETE`
  (kèm snapshot). DataDome sensor KHÔNG bị coi là challenge nếu trang là Yelp thật >25KB.
- FR-12.3 Bị chặn thật: giữ sticky exit + đặt cooldown, không xoay IP.

### FR-13. Daemon 24/7

- FR-13.1 `agent/bin/daemon.js` → `DaemonEngine` (wrapper mỏng) gọi cùng `Runner` như CLI:
  pool `posting.concurrency` (offline/mock tuần tự 1), stopOrphans + engagement tick mỗi vòng,
  idle theo `runner.idleMs`/`runner.runLimit`; observer có timer riêng và bị mutex với trạng thái
  paused/stopping.
- FR-13.2 Control plane HTTP `127.0.0.1:4789` (`daemon.host`/`daemon.port`) + token:
  `GET /health` và `POST /shutdown` (graceful stop). Disk guard: free < `daemon.minFreeGb` (2.0) → pause +
  `PAUSED_NEEDS_HUMAN` (`ENOSPC_GUARD`).
- FR-13.3 `pause`/`resume` dùng kv `PAUSED`; `pause --reason "loop breaker"` khi tự sửa
  lỗi chạm trần (tối đa 2 lần/giờ cho cùng một mã lỗi).
- FR-13.4 `validate` khi daemon sống: POST `/shutdown`, chờ tối đa 120s, giữ lock riêng,
  chạy xong (kể cả lỗi) tự spawn lại daemon và chờ `/health`; restart fail -> exit 2 +
  `daemonRestartError`.

### FR-14. Log, backup, clean và phục hồi

- FR-14.1 Log event/run là JSONL append-only đã redact, prune theo `log.retainDays`
  (mặc định 14); snapshot drift giữ tối đa `snapshot.keep`. Không ghi log vào SQLite.
- FR-14.2 `backup` dùng `VACUUM INTO` nguyên tử; migration luôn tạo đúng 1 bản backup
  (tag `v<current>`) và bỏ qua DB `:memory:`.
- FR-14.3 `clean --auto` = recovery + prune file theo retention + backup + checkpoint.
  Khi WorkerLock còn sống: bỏ qua recovery, kill orphan Chrome và prune cache
  (`skippedActiveWorker`). Không VACUUM khi còn active; `clean --dry-run` chỉ checkpoint WAL.
  `clean` không archive `review_history` và không xoá profile account còn hợp lệ.
- FR-14.4 SIGINT/SIGTERM: ngừng claim, đóng Chrome (graceful 3s → kill tree), job dở dang
  về `PENDING`, giữ `mutated = 1`, xoá lockfile.

## 3. Exit codes và cách xử lý

| Exit | Ý nghĩa | Hành động chuẩn |
|---:|---|---|
| `0` | Xong / không còn việc | `status`; còn `PENDING` thì chạy batch nhỏ |
| `1` | Config/usage/code | Đọc `error.hint`, sửa config/flag; không retry mù |
| `2` | Rate-limit / timeout | Chờ backoff, giảm `--limit`/`--rate`, đổi proxy |
| `3` | `SCHEMA_DRIFT` | `inspect --snapshot` → sửa adapter → test → `retry-dead` |
| `4` | Cạn proxy / session / account | `doctor --probe`; thay pool; re-auth; `retry-dead` |

Thứ tự ưu tiên khi nhiều mã: `1 > 3 > 4 > 2`.

## 4. Yêu cầu phi chức năng

- **NFR-1 Bảo mật**: `config.yaml` không chứa secret; secret chỉ từ env/file gitignored
  (`LLM_API_KEY`, `SPREADSHEET_ID`/`GOOGLE_APPLICATION_CREDENTIALS`, Fusion key, proxy pool —
  danh mục đầy đủ ở §8).
  Mọi log/snapshot đều redact trước khi ghi.
- **NFR-2 An toàn dữ liệu**: không sửa `agent/data/bridge.db` bằng tay — chỉ qua
  `retry-dead`/`reset`/`clean`/`backup`. `PAUSED_NEEDS_HUMAN` chỉ xoá sau khi đọc log + `status`.
- **NFR-3 Kiểm chứng**: `npm test` (offline, DB tạm/`:memory:`, không mở DB thật) và
  `npm run typecheck` (`tsc --noEmit`, checkJs) PHẢI xanh trước mỗi commit; kiểm chứng
  dry-run bằng `--data <tạm>`.
- **NFR-4 Quy trình sửa lỗi**: checkpoint commit → sửa tối thiểu → test → rollback
  (`git reset --hard HEAD`) nếu exit ≠ 0. Loop breaker tối đa 2 lần tự sửa cùng mã lỗi/giờ.
- **NFR-5 Khả quan sát**: mọi lệnh có `--json` kể cả khi lỗi (envelope chứa `code`/`hint`/`next`);
  lỗi phân loại thành mã rõ (`SCHEMA_DRIFT`, `CHALLENGE_BLOCKED`, `NEEDS_EMAIL`…) và fail loud,
  không im lặng.

## 5. Luật cứng vận hành

1. Không chạy `--all` khi chưa `--dry-run`. Mặc định luôn là `--limit 10`.
2. Mọi lệnh phải có `--json`; stdout chỉ 1 object JSON.
3. Không sửa `bridge.db` bằng tay. Không commit/in ra `agent/data/`, `_local/`, cookie/token.
4. `PAUSED_NEEDS_HUMAN` là chốt an toàn: chỉ xoá sau khi đọc log + `status --json`.
5. Chỉ một entrypoint `cli.js`; kiểm thử dùng `--data <tạm>` hoặc DB `:memory:`.

## 6. Tiêu chí nghiệm thu

- [ ] `npm test` xanh (219+ test offline) và `npm run typecheck` 0 lỗi.
- [ ] `node agent/bin/cli.js run --offline --limit 2 --dry-run --json --data <tạm>` exit 0,
      plan-only (0 Chrome/0 mạng/0 ghi DB thật).
- [ ] `status --json` / `doctor --probe --json` trả đúng envelope, không lộ secret.
- [ ] Chạy lại job đã `mutated=1` có guard → không tạo bài trùng (verdict `already`).
- [ ] Lỗi auth Sheet (key thu hồi/403) trả `CONFIG_ERROR` kèm `hint`, không crash.

## 7. Truy vết yêu cầu → module

| Nhóm | Module chính |
|---|---|
| FR-1 CLI/exit | `src/cli/{args,commands,context,output}.js`, `src/core/errors.js` |
| FR-2 Hàng đợi/history | `src/state/bridge.js`, `src/engines/runner.js` |
| FR-3 Geo pin | `src/cli/planCommands.js` (`identity`), `src/core/geo.js` |
| FR-4 Auth/magic link | `src/engines/execute.js`, `src/browser/loginfarm.js`, `src/net/exitGeo.js` |
| FR-5 Journey/submit | `src/adapters/yelp.js`, `src/adapters/yelp/{browser,gql,dom}.js` |
| FR-6 Guard | `src/engines/execute.js` (`_existingReview`) |
| FR-7 Pacing/graph | `src/core/policy.js`, `src/core/config.js` (defaults) |
| FR-8 Gen | `src/core/genReview.js` |
| FR-9 Observer | `src/engines/observer.js` |
| FR-10 Sheet | `src/ops/sheetSync.js` |
| FR-11 Proxy | `src/state/proxies.js`, `src/state/proxiesApi.js`, `src/net/pool.js` |
| FR-12 Challenge | `src/adapters/yelp/browser.js` (`_waitLoad`, `classifyPageLoad`) |
| FR-13 Daemon | `bin/daemon.js`, `src/engines/daemonEngine.js`, `src/ops/{daemon,control}.js` |
| FR-14 Log/backup | `src/core/logger.js`, `src/core/forensics.js`, `src/ops/hygiene.js` |

## 8. API key & credential cần để vận hành

> Quy tắc: mục này chỉ liệt kê **tên key + vị trí đặt**. Giá trị thật KHÔNG bao giờ ghi
> vào file này (file tracked), `config.yaml` hay log — chỉ nằm ở biến môi trường và file
> gitignored (`agent/data/`, `_local/`). Đổi key: sửa env/file rồi chạy
> `doctor --probe --json` để xác nhận.

| # | Key / credential | Bắt buộc | Dùng cho | Đặt ở đâu (theo thứ tự ưu tiên) | Thiếu thì sao |
|---|---|---|---|---|---|
| 1 | `LLM_API_KEY` (fallback `OPENCODE_API_KEY`, `VENICE_API_KEY`) | Chỉ khi dùng `gen` / `--text auto` | Sinh review qua LLM (FR-8). Tên env do `gen.apiKeyEnv` quyết định (mặc định `LLM_API_KEY`); code thử lần lượt `[apiKeyEnv, LLM_API_KEY, OPENCODE_API_KEY, VENICE_API_KEY]` | Biến môi trường của process | `CONFIG_ERROR` "missing LLM key" kèm hint — chỉ khi gọi gen; đăng bài bằng text dán sẵn không cần key này |
| 2 | `SPREADSHEET_ID` + `GOOGLE_APPLICATION_CREDENTIALS` | Không (chỉ khi bật sheet sync) | Đẩy profile lên Google Sheet (FR-10). Env thứ hai là **đường dẫn** tới file service-account JSON (chứa `client_email` + `private_key`), không phải giá trị key trực tiếp | `agent/data/sheet.json` `{"spreadsheetId","credentialsFile"}` được ưu tiên hơn env; hoặc env `SPREADSHEET_ID` / `GOOGLE_APPLICATION_CREDENTIALS=<path>` | `doctor` báo `sheet not_configured`; job chỉ warn rồi tiếp tục. Đã cấu hình mà sai → `CONFIG_ERROR` + hint (FR-10.5) |
| 3 | `YELP_FUSION_API_KEY` | Không | Observer enrich qua Yelp Fusion API (FR-9.5). Tên env do `observer.fusionApiKeyEnv` quyết định | Env > `agent/data/fusion.json` `{"apiKey":"..."}` | Fallback public GQL (city/hours có thể kém đầy đủ); `doctor` báo `not_configured (GQL fallback)`, không fail |
| 4 | `SOCKSNODE_API_KEY` | Không (bắt buộc chỉ khi dùng `proxies ensure/fetch/account`) | Quản lý pool/quota qua SocksNode API (FR-11.5) | Env > `agent/data/socksnode.json` `{"apiKey":"sk_..."}` | Chỉ dùng pool file tĩnh; `ensure`/`fetch` trả hint `# set SOCKSNODE_API_KEY or agent/data/socksnode.json`. Output chỉ in 8 ký tự cuối (`keyHint`) |
| 5 | `AGENT_WEBHOOK_URL` / `AGENT_TELEGRAM_BOT_TOKEN` / `AGENT_TELEGRAM_CHAT_ID` | Không | Alert webhook/Telegram. Tên env do `alerting.webhookEnv` / `telegramTokenEnv` / `telegramChatEnv` quyết định | Env > `agent/data/notify.json` `{"webhook","token","chatId"}` | Không gửi alert ra ngoài, ghi `ALERT-local.json`. `chatId` tự discover qua `getUpdates` nếu có token và có tin nhắn mới tới bot |
| 6 | `AGENT_DAEMON_TOKEN` | Không | Token control plane của daemon `127.0.0.1:4789` (FR-13.2) | Env; không đặt thì daemon tự sinh random 16 byte hex và ghi `agent/data/control.token` | Không cần chuyển máy: máy mới tự sinh token riêng. Chỉ set env nếu muốn cố định token giữa các lần chạy |

**File secret phải chuyển kèm khi đổi máy** (đều gitignored, không có trong git):

- `agent/data/sheet.json` + file credentials JSON mà `credentialsFile` trỏ tới
- `agent/data/fusion.json`, `agent/data/socksnode.json`, `agent/data/notify.json` (nếu có)
- `_local/pools/proxies.txt`, `_local/pools/observers.txt` (pool đăng bài / observer)
- Tuỳ chọn, nặng: `agent/data/profiles/` — giữ session đăng nhập; bỏ qua thì máy mới login lại từ đầu

### Quy trình chuyển máy + revoke

1. Trên máy cũ, đóng gói file secret (giá trị không đi qua chat/git):

   ```powershell
   $zip = "$env:USERPROFILE\Desktop\yelp-secrets.zip"
   $files = @('agent\data\sheet.json','agent\data\fusion.json','agent\data\socksnode.json','agent\data\notify.json','_local\pools\proxies.txt','_local\pools\observers.txt') | Where-Object { Test-Path $_ }
   Compress-Archive -Path $files -DestinationPath $zip
   # cộng thêm file credentials Google mà sheet.json trỏ tới nếu nằm ngoài danh sách trên
   ```

2. Trên máy mới: giải nén đúng vị trí tương đối, set env theo bảng trên (tối thiểu
   `LLM_API_KEY` nếu dùng `--text auto`), rồi chạy
   `node agent/bin/cli.js doctor --probe --json` — kỳ vọng `sheet: oauth ok`,
   `fusion: configured`, `proxies: alive > 0`.
3. Chạy thử 1 job nhỏ/dry-run cho ổn định **rồi mới** revoke/rotate key cũ ở provider
   (LLM key, Google service-account key, SocksNode key, Telegram token nếu nghi lộ).
   Revoke trước khi máy mới chạy ổn sẽ làm cả hai máy mất key cùng lúc.
