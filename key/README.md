# key/ — mẫu file đầu vào (KHÔNG chứa secret thật)

Thư mục này chỉ chứa **template + hướng dẫn** để dựng môi trường chạy thật.
Tuyệt đối không dán proxy/email/password/token thật vào đây: mọi thứ trong `key/`
được commit lên git. File thật phải nằm ở đường dẫn runtime (đã gitignore):

| Template trong `key/` | Chép tới (file thật, gitignored) | Dùng cho |
|---|---|---|
| `proxy-posting.example.txt` | `_local/pools/proxies.txt` | Pool đăng bài (≥3 proxy alive, `runner.proxyMin: 3`) |
| `proxy-observer.example.txt` | `_local/pools/observers.txt` | Pool observer (khác ASN/gateway với pool đăng bài) |
| `accounts.example.txt` | `inbox.txt` (hoặc bất kỳ path nào) | `seed --accounts` / `batch --accounts` |
| `targets.example.txt` | `maps.txt` | `seed --targets` / `batch --targets` |

## 1. Proxy

Mỗi dòng 1 proxy, hỗ trợ:

```
host:port
host:port:user:pass
user:pass@host:port
socks5://user:pass@host:port
kind://host:port#state=virginia&city=norfolk&session=isp1
```

- Dòng bắt đầu bằng `#` là comment, bị bỏ qua.
- Metadata cuối dòng (`#...` hoặc `?...`) bị cắt trước khi kết nối socket nhưng vẫn dùng
  để chứng minh geo. Key hợp lệ: `state/geo_state/st/region`, `country/cc`, `city`,
  `session/sessid/sid`.
- Username của provider cũng đọc được geo: SocksNode (`state-virginia`), BrightData
  (`st-va`), Oxylabs (`cc-us-st-virginia`, `sessid-`), Decodo (`region-va`, `sid-`).
- KHÔNG nối tay suffix `-sessid-...-sesstime-...` vào credential static ISP hoặc
  username đã tự pin session → sẽ bị 407 Proxy Authentication Required.

Copy rồi điền giá trị thật:

```powershell
New-Item -ItemType Directory -Force _local\pools | Out-Null
Copy-Item key\proxy-posting.example.txt  _local\pools\proxies.txt
Copy-Item key\proxy-observer.example.txt _local\pools\observers.txt
# sửa 2 file vừa copy, thay placeholder bằng proxy thật
```

Kiểm tra:

```powershell
node agent/bin/cli.js proxies --action status --json
node agent/bin/cli.js doctor --probe --json    # cột proxies: alive/total
```

## 2. Accounts (`email:password`)

Mỗi dòng `email:password`; dòng `#` là comment. Sau khi seed, account chưa có geo pin sẽ
bị skip (`ACCOUNT_GEO_UNPINNED`) — phải pin trước khi chạy thật:

```powershell
node agent/bin/cli.js seed --accounts inbox.txt --accounts-only --json
node agent/bin/cli.js identity --action pin --auto-pin --json
```

## 3. Targets (`alias|need|rating|text`)

- `alias`: slug Yelp hoặc URL `https://www.yelp.com/biz/<alias>`.
- `need`: số review cần (mặc định 1).
- `rating`: 1–5 (mặc định 5).
- `text`: nội dung; có thể chứa dấu `|` (phần sau dấu `|` thứ 3 được nối lại).
- Bỏ trống text + dùng `--text auto` để LLM viết (cần key, xem mục 4).

```powershell
node agent/bin/cli.js seed --accounts inbox.txt --targets maps.txt --dry-run --json
```

## 4. Biến môi trường / file secret (tùy chọn)

| Key | Cần khi | Đặt ở đâu |
|---|---|---|
| `LLM_API_KEY` (fallback `OPENCODE_API_KEY`, `VENICE_API_KEY`) | `gen` / `--text auto` | env process. Tên env do `gen.apiKeyEnv`; nếu đổi provider thì sửa `gen.baseUrl`/`gen.model`/`gen.apiKeyEnv` trong `config.yaml` |
| `YELP_FUSION_API_KEY` | Observer enrich đầy đủ | env hoặc `agent/data/fusion.json` `{"apiKey":"..."}` |
| `SPREADSHEET_ID` + `GOOGLE_APPLICATION_CREDENTIALS` | Đẩy profile lên Google Sheet | env hoặc `agent/data/sheet.json` `{"spreadsheetId":"...","credentialsFile":"<path>"}`; share Sheet Editor cho `client_email` |
| `SOCKSNODE_API_KEY` | `proxies ensure/fetch/account` | env hoặc `agent/data/socksnode.json` `{"apiKey":"sk_..."}` |
| `AGENT_TELEGRAM_BOT_TOKEN` + `AGENT_TELEGRAM_CHAT_ID` / `AGENT_WEBHOOK_URL` | Alert | env hoặc `agent/data/notify.json` |

Không set cũng chạy được: thiếu LLM thì dán text sẵn; thiếu Fusion thì dùng public GQL;
thiếu Sheet thì `not_configured`; thiếu SocksNode thì dùng pool tĩnh; thiếu alert thì
chỉ ghi `ALERT-local.json`.

## 5. Quy tắc an toàn

- File thật không bao giờ commit: `_local/`, `inbox.txt`, `maps.txt`, `agent/data/*.json`
  đều đã gitignore. Không dùng `git add -f` cho file secret.
- Không chụp màn hình/log có cookie/token; mọi snapshot đã redact nhưng vẫn kiểm tra trước khi gửi.
- Token từng lộ trong chat phải revoke ngay tại provider, kể cả khi đã xoá tin nhắn.
- Sau khi thay key: `node agent/bin/cli.js doctor --probe --json`.
