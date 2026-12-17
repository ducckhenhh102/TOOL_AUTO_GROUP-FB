# Thiết Kế Nâng Cấp Đa Tài Khoản (3 Nick) & Cách Ly IP/Proxy Độc Lập

**Ngày:** 2026-12-17  
**Thư mục dự án:** `d:\Tool\fb`  
**Quy mô:** Nâng cấp tính năng trọn gói (mạng/proxy + bộ máy chạy đa nick + giao diện điều khiển + test)

---

## 1. Mục Đích & Bối Cảnh

Tool hiện tại ([2026-12-16-facebook-group-automation-design.md](2026-12-16-facebook-group-automation-design.md)) đã có nền tảng đa hồ sơ Chrome (`data/profiles/<accountId>`) và hàng đợi độc lập theo từng tài khoản, nhưng **toàn bộ các nick đang đi chung 1 IP mạng máy tính** và khởi chạy đồng loạt cùng một thời điểm khi tới khung giờ đăng bài.

Người dùng muốn mở rộng tool để vận hành **3 tài khoản Facebook ổn định và an toàn hơn**, tránh bị Facebook liên kết hoặc quét checkpoint do trùng IP:
- **Mô hình IP đã chốt:** **1 nick dùng trực tiếp IP mạng nhà + 2 nick mỗi nick dùng 1 Proxy tĩnh riêng** (đảm bảo 3 nick = 3 IP hoàn toàn tách biệt).
- **Phạm vi mẫu nội dung đã chốt:** **Giữ nguyên kho mẫu dùng chung** (bài đăng, trả lời SĐT, đẩy bài) cho cả 3 nick để gọn nhẹ.

---

## 2. Mục Tiêu, Không Mục Tiêu & Điều Phải Tránh

### Mục tiêu (Goals)
- Cho phép mỗi tài khoản chọn chế độ mạng độc lập: **IP mạng nhà (`direct`)** hoặc **Proxy riêng (`proxy`)**, hỗ trợ dán nhanh nhiều định dạng (`ip:port`, `ip:port:user:pass`, `http://...`, `socks5://...`) cho cả **HTTP** và **SOCKS5 (có hoặc không có mật khẩu)**.
- **Chống trùng IP 2 lớp** cho các tài khoản đang bật:
  1. *Lớp cấu hình:* Tối đa **1 tài khoản đang bật** được dùng `direct` (IP mạng nhà); không cho 2 tài khoản đang bật dùng trùng proxy `protocol://host:port`.
  2. *Lớp IP đầu ra thực tế:* Kiểm tra IP công khai thực tế qua đường mạng của từng tài khoản (thủ công bằng nút **Kiểm tra IP** và tự động trước khi chạy theo TTL); chặn chạy nếu 2 tài khoản đang bật cho ra **trùng IP công khai**.
- **Khóa an toàn (Fail-closed):** Khi tài khoản gắn proxy mà proxy chết, sai mật khẩu hoặc mất kết nối, **tuyệt đối không mở Chrome bằng IP mạng nhà**; tự chuyển riêng nick đó sang `Cần xử lý (NEEDS_ATTENTION)` trong khi 2 nick còn lại vẫn chạy bình thường.
- **Chống rò rỉ IP WebRTC:** Áp dụng cờ Chrome `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` và `--enforce-webrtc-ip-permission-check` cho các tài khoản dùng proxy.
- **Giảm dấu hiệu liên kết 3 nick:**
  - Gán kích thước cửa sổ Chrome (`viewport`) ổn định và khác nhau giữa các tài khoản (thay vì cứng `1366x768` cho cả 3).
  - **Lệch pha thời gian bắt đầu (stagger)** giữa các nick khi đến khung giờ đăng bài / đẩy bài định kỳ.
  - Sửa lỗi trong `RealtimeWatcher._triggerBellCheck` khiến 1 nick có thông báo lại kích hoạt quét toàn bộ các nick khác.
- **Giao diện dễ quản lý cho 3 nick:**
  - Hiển thị trạng thái mạng/IP, nút **Bật/Tắt nick**, nút **Kiểm tra IP**, khu vực chỉnh sửa Proxy ngay trên thẻ tài khoản.
  - Thêm bộ lọc theo tài khoản ở **Nhóm**, **Bài đã đăng**, **Nhật ký**; hiển thị tên nick trên từng bài đã đăng và cảnh báo nếu 2 nick đang bật chung cùng 1 nhóm Facebook.

### Không mục tiêu (Non-Goals)
- Không tách kho mẫu nội dung riêng theo từng tài khoản (người dùng đã chọn giữ kho mẫu dùng chung).
- Không tích hợp API xoay IP động / USB Dcom 4G tự đổi IP.
- Không tích hợp trình duyệt Antidetect bên thứ 3 (AdsPower, Dolphin Anty, GoLogin) hay giả lập sâu Canvas/WebGL/Audio fingerprint.
- Không thêm gói thư viện npm bên ngoài cần biên dịch native (giữ nguyên triết lý không phụ thuộc ngoài, chỉ dùng Node.js v22 chuẩn + `playwright-core` có sẵn).

### Điều phải tránh (Anti-Goals)
- **Rơi ngầm về IP mạng nhà (Fail-open):** Proxy chết nhưng Chrome vẫn mở được bằng IP nhà -> gây trùng IP ngay lập tức với nick chạy IP nhà.
- **Lộ mật khẩu Proxy ra log hoặc UI:** Không bao giờ ghi `password` của proxy vào `store.addLog`, thông báo lỗi hay trả thẳng chuỗi mật khẩu trong API snapshot/SSE.
- **Làm vỡ dữ liệu cũ (`data/db.json`):** Tài khoản đã tạo từ bản trước chưa có trường `network` hoặc `viewport` vẫn phải nạp bình thường không lỗi; nếu dữ liệu cũ có 2 nick đều đang ở `direct`, tool phải hiển thị cảnh báo xung đột rõ ràng và chặn chạy tự động cho tới khi người dùng gắn proxy cho 1 nick hoặc tắt bớt.
- **Chặn chéo giữa các nick:** Lỗi proxy hoặc checkpoint của 1 nick chỉ dừng hàng đợi/watcher của riêng nick đó.

---

## 3. Ràng Buộc Kỹ Thuật & Môi Trường

- **Runtime hiện tại:** Node.js `v22.24.0` portable tại `d:\Tool\fb\runtime\node\node.exe`, `playwright-core ^1.50.0`, Google Chrome cài sẵn trên Windows.
- **Giới hạn của Chromium với SOCKS5 Auth:** Chromium hỗ trợ gốc HTTP proxy (có và không có `username/password`) và SOCKS5 không mật khẩu, **nhưng không hỗ trợ `username/password` trực tiếp trên `socks5://`**. Do đó cần một cầu nối HTTP-CONNECT → SOCKS5 nội bộ siêu nhẹ viết bằng module `node:net` + `node:http` chuẩn, chỉ lắng nghe trên `127.0.0.1:0` (cổng ngẫu nhiên cục bộ), giúp SOCKS5 có mật khẩu hoạt động trong suốt với Playwright mà không cần cài thêm phần mềm hay thư viện nào.
- **Tương thích ngược bộ test hiện có:** Các unit/integration test hiện có khởi tạo `new BrowserManager({ profilesDir, launchPersistentContext })` mà không truyền `store`. `BrowserManager` phải hoạt động bình thường khi không có `getAccountConfig` (mặc định chế độ `direct`, không gọi mạng kiểm tra IP trong test cũ).

---

## 4. Các Hướng Tiếp Cận Đã Cân Nhắc

### Phương án 1: Tích hợp Proxy 2 lớp bảo vệ IP + Tối ưu chạy 3 nick *(Đã chọn)*
- **Mô tả:** Gắn cấu hình mạng (`direct` / `proxy` HTTP & SOCKS5 kèm cầu nối nội bộ cho SOCKS5 auth) cho từng tài khoản; kiểm tra xung đột cấu hình + kiểm tra IP đầu ra thực tế (fail-closed); chặn rò rỉ WebRTC; lệch pha lịch chạy + viewport ổn định riêng từng nick; sửa bug quét chéo ở `RealtimeWatcher`; bổ sung lọc theo tài khoản và cảnh báo trùng nhóm trên UI.
- **Đánh đổi:** Sửa khoảng 7–8 file nguồn + bổ sung test, nhưng không cần cài thêm phần mềm/thư viện ngoài, an toàn IP cao và dễ vận hành 3 nick.

### Phương án 2: Gắn Proxy tối giản vào Chrome *(Đã loại)*
- **Mô tả:** Chỉ thêm ô nhập Proxy HTTP/SOCKS5 không auth truyền thẳng vào Playwright + cờ WebRTC, không kiểm tra IP đầu ra, không hỗ trợ SOCKS5 có mật khẩu, không lệch pha hay lọc giao diện 3 nick.
- **Đánh đổi:** Nhanh hơn nhưng rủi ro cao khi proxy chết ngầm hoặc 2 proxy ra trùng IP thật, thiếu hỗ trợ SOCKS5 auth.

### Phương án 3: Tích hợp trình duyệt Antidetect bên thứ 3 *(Đã loại)*
- **Mô tả:** Kết nối Playwright vào AdsPower/Dolphin/GoLogin.
- **Đánh đổi:** Tốn chi phí thuê bao hằng tháng, phải cài app ngoài, dư thừa cho nhu cầu 3 nick.

**Lý do chọn Phương án 1:** Người dùng đã chọn Phương án 1 vì cân bằng tốt giữa độ an toàn IP cho mô hình `1 IP nhà + 2 Proxy`, tính gọn nhẹ 1-click và trải nghiệm quản lý 3 nick.

---

## 5. Thiết Kế Kỹ Thuật Chi Tiết

### 5.1. Mô hình dữ liệu (`src/storage/store.js`)

#### Mở rộng bản ghi `Account`
Mỗi tài khoản trong `data.accounts` bổ sung 2 trường (tự điền mặc định an toàn khi đọc `db.json` cũ trong `Store.init()`):

```js
network: {
  mode: 'direct',        // 'direct' | 'proxy'
  protocol: 'http',      // 'http' | 'socks5'
  host: '',              // ví dụ '103.12.34.56' hoặc domain
  port: 0,               // số nguyên 1..65535
  username: '',
  password: '',          // chỉ lưu cục bộ trong db.json, KHÔNG xuất ra snapshot/log
  lastCheckedIp: '',     // IP công khai kiểm tra gần nhất
  lastCheckedAt: null,   // timestamp ms
  lastCheckOk: null,     // true | false | null
  lastCheckError: '',    // thông báo lỗi tiếng Việt (không chứa password)
},
viewport: {
  width: 1366,
  height: 768,
}
```

- **Quy tắc gán `viewport` mặc định:** Dùng danh sách kích thước màn hình phổ biến `[{1366,768}, {1440,900}, {1280,800}, {1536,864}, {1600,900}]`. Khi tạo tài khoản mới (hoặc nâng cấp tài khoản cũ chưa có `viewport`), chọn kích thước chưa được dùng bởi các tài khoản hiện có (xoay vòng theo chỉ số nếu > 5 nick) và lưu cố định theo tài khoản.
- **Ẩn mật khẩu trong `getSnapshot()`:** Hàm `sanitizeAccountForClient(acc)` giữ toàn bộ `network` nhưng thay `password` bằng `hasPassword: Boolean(acc.network?.password)` (không gửi raw password qua SSE/REST). Trong backend, `store.getAccount(id)` và `store.listAccounts()` vẫn trả đủ dữ liệu để `BrowserManager` và bộ kiểm tra IP kết nối.
- **Cập nhật `network` qua `store.updateAccountNetwork(id, patch)`:**
  - Nếu `patch.mode === 'direct'`: xóa sạch `host`, `port`, `username`, `password`, và reset `lastCheckedIp/lastCheckedAt/lastCheckOk/lastCheckError`.
  - Nếu `patch.mode === 'proxy'`: nếu `patch.password === undefined` (hoặc `patch.keepPassword === true`) và cùng `protocol/host/port` cũ thì giữ nguyên `password` cũ; ngược lại cập nhật `password` mới. Mọi thay đổi `mode/protocol/host/port/username/password` đều reset trạng thái kiểm tra IP cũ (`lastCheckedIp = ''`, `lastCheckedAt = null`, `lastCheckOk = null`, `lastCheckError = ''`).

#### Mở rộng `DEFAULT_SETTINGS`
```js
accountStaggerMinSec: 30,
accountStaggerMaxSec: 90,
ipCheckTtlMinutes: 15,
strictIpIsolation: true,
```

---

### 5.2. Module mạng, Proxy & Kiểm tra IP (`src/core/network.js`)

Tạo module độc lập, thuần Node.js chuẩn (không thêm dependency ngoài):

1. **`parseProxyInput(rawInput, defaultProtocol = 'http')`**:
   - Chuẩn hóa đầu vào từ ô dán nhanh:
     - `http://user:pass@host:port` / `https://...` / `socks5://user:pass@host:port`
     - `http://host:port` / `socks5://host:port`
     - `user:pass@host:port`
     - `host:port:user:pass` (hỗ trợ mật khẩu chứa dấu `:`, lấy phần tử 0 = host, 1 = port, 2 = username, phần còn lại nối `:` = password)
     - `host:port`
   - Kiểm tra hợp lệ: `host` không rỗng, không chứa khoảng trắng; `port` là số nguyên trong `1..65535`; `protocol` chỉ nhận `'http'` hoặc `'socks5'`.
   - Trả `{ ok: true, proxy: { protocol, host, port, username, password } }` hoặc `{ ok: false, error }`.

2. **`getProxyEndpointKey(network)`**:
   - Nếu `mode === 'direct'` -> `'direct'`.
   - Nếu `mode === 'proxy'` -> `${protocol}://${host.trim().toLowerCase()}:${Number(port)}`.

3. **`findNetworkConflicts(accounts, targetAccountId)`**:
   - Chỉ đối chiếu `targetAccount` với các tài khoản khác có `enabled !== false` (nếu `targetAccount.enabled === false` vẫn trả về các xung đột tiềm ẩn nếu bật lên khi gọi kiểm tra trước lúc mở đăng nhập hoặc nút kiểm tra IP; khi kiểm tra định kỳ để chạy tự động chỉ chặn trên tập tài khoản đang bật).
   - **3 quy tắc phát hiện xung đột:**
     - `DUPLICATE_DIRECT`: cả 2 tài khoản đều dùng `mode === 'direct'` (*"Chỉ được phép tối đa 1 tài khoản dùng IP mạng nhà cùng lúc"*).
     - `DUPLICATE_PROXY`: cả 2 tài khoản đều dùng chung `protocol://host:port` (*"Trùng cấu hình Proxy với tài khoản X"*).
     - `DUPLICATE_EXIT_IP`: cả 2 tài khoản đều có `lastCheckOk === true` và `lastCheckedIp` giống hệt nhau (*"IP đầu ra thực tế bị trùng với tài khoản X"*).
   - **Thiếu cấu hình proxy (`INVALID_PROXY`):** Nếu `mode === 'proxy'` mà thiếu `host` hoặc `port` không hợp lệ.

4. **`checkAccountIp(network, { timeoutMs = 10000, endpoints } = {})`**:
   - Danh sách dịch vụ kiểm tra IP dự phòng (thử lần lượt nếu dịch vụ trước lỗi):
     1. `https://api.ipify.org?format=json` (đọc `ip`)
     2. `https://ipv4.icanhazip.com` (plain text)
     3. `https://ifconfig.me/ip` (plain text)
   - Thực thi kết nối theo từng loại mạng (thuần `node:net`, `node:tls`, `node:http`, `node:https`):
     - `direct`: gửi HTTPS GET trực tiếp.
     - `proxy` (`http`): mở TCP tới `host:port` -> gửi `CONNECT targetHost:443 HTTP/1.1` (kèm header `Proxy-Authorization: Basic ...` nếu có `username`) -> nâng cấp `tls.connect({ socket, servername: targetHost })` -> gửi HTTP GET -> trích xuất IP.
     - `proxy` (`socks5`): mở TCP tới `host:port` -> bắt tay RFC 1928 (`0x05`, chọn method `0x02` nếu có `username`, ngược lại `0x00`) -> xác thực RFC 1929 (`0x01`) nếu có auth -> gửi lệnh `CONNECT` với kiểu địa chỉ **DOMAINNAME (`0x03`)** để phân giải DNS phía proxy -> nâng cấp `tls.connect` -> gửi HTTP GET -> trích xuất IP.
   - Bắt lỗi rõ ràng thành mã tiếng Việt thân thiện: `PROXY_AUTH_FAILED`, `PROXY_UNREACHABLE`, `PROXY_TIMEOUT`, `IP_CHECK_FAILED` (không bao giờ chèn `password` vào thông báo lỗi).

5. **`Socks5BridgeManager`**:
   - Quản lý các server HTTP proxy cục bộ nhẹ (`127.0.0.1:0`) dành riêng cho các tài khoản dùng `protocol === 'socks5'` có `username`.
   - `ensureBridge(accountId, proxyConfig)`: tạo (hoặc tái sử dụng nếu cùng cấu hình) một `http.createServer` cục bộ:
     - Xử lý sự kiện `connect` (HTTPS/WSS từ Chrome): kết nối tới upstream SOCKS5 (RFC 1928 + RFC 1929 auth + `ATYP=0x03`), trả `HTTP/1.1 200 Connection Established\r\n\r\n` rồi `pipe` 2 chiều; đóng sạch socket khi lỗi/đóng kết nối.
     - Xử lý sự kiện `request` (HTTP thường nếu có): mở kết nối SOCKS5 tới host đích rồi chuyển tiếp request/response.
     - Trả về `{ server: 'http://127.0.0.1:<port>' }`.
   - `closeBridge(accountId)` & `closeAll()`: đóng server và hủy mọi socket đang mở.

---

### 5.3. Cách ly trình duyệt & Khóa an toàn (`src/browser/browser-manager.js`)

- Định nghĩa thêm lỗi chuyên biệt `ProxyError` (có `code`: `'PROXY_ERROR' | 'IP_CONFLICT' | 'INVALID_PROXY'`).
- `BrowserManager` nhận thêm tùy chọn (không bắt buộc để giữ tương thích test cũ):
  - `store` (hoặc `getAccount(id)` / `listAccounts()` / `getSettings()` / `updateAccountIpCheck(id, result)`)
  - `checkIpFn` (mặc định dùng `checkAccountIp`, cho phép inject giả lập trong unit test!)
  - `bridgeManager` (mặc định `new Socks5BridgeManager()`)
- **Kiểm tra mạng 2 cổng độc lập (`_prepareLaunchNetwork(accountId)` & tái kiểm tra theo TTL):**
  - Tách thành **2 cổng riêng biệt** (chạy khi `store` được cung cấp):
    1. **Cổng 1 — Luôn bật với tài khoản `mode === 'proxy'` (Fail-closed bắt buộc):**
       - Kiểm tra cú pháp proxy (`INVALID_PROXY`).
       - Kiểm tra kết nối/xác thực proxy & lấy IP đầu ra qua `checkIpFn(network)` nếu chưa có `lastCheckedAt`, đã quá `ipCheckTtlMinutes` (mặc định 15 phút), hoặc lần kiểm tra trước lỗi (deduplicate nếu đang có 1 lệnh kiểm tra cùng tài khoản đang chạy).
       - Nếu proxy chết / sai mật khẩu / timeout -> **luôn ném `ProxyError('PROXY_ERROR')`**, đóng `persistentContext` (nếu đang mở) và tuyệt đối không mở Chrome bằng IP nhà, bất kể `strictIpIsolation` bật hay tắt.
    2. **Cổng 2 — Kiểm tra chống trùng IP (chỉ áp dụng khi `settings.strictIpIsolation !== false`):**
       - Kiểm tra xung đột cấu hình (`DUPLICATE_DIRECT`, `DUPLICATE_PROXY`) với các tài khoản đang bật khác -> nếu trùng, ném `ProxyError('IP_CONFLICT')`.
       - Với tài khoản `mode === 'direct'`, làm mới IP đầu ra theo TTL (`ipCheckTtlMinutes`) nếu đã hết hạn (nếu dịch vụ check-ip bên ngoài chập chờn thì chỉ ghi cảnh báo log và tiếp tục dùng IP đã biết gần nhất, tránh làm dừng oan nick IP nhà khi internet vẫn vào được Facebook).
       - Kiểm tra xung đột IP đầu ra thực tế (`DUPLICATE_EXIT_IP`) với các tài khoản đang bật khác -> nếu trùng, ném `ProxyError('IP_CONFLICT')`.
  - **Thời điểm kích hoạt (quyết định kỹ thuật):**
    - Chạy đầy đủ cả 2 cổng mỗi khi **khởi tạo cửa sổ Chrome mới** (`_launchContext` trong `ensurePersistentContext`, `openManualLogin`, hoặc `withAccountPage` khi chưa có persistent context).
    - Khi **tái sử dụng `persistentContext` đang mở** trong `withAccountPage` (trước mỗi tác vụ đăng bài / trả lời / đẩy bài): chỉ kiểm tra nhanh xung đột cấu hình và gọi lại `checkIpFn` nếu `lastCheckedAt` đã quá `ipCheckTtlMinutes` (15 phút). Nếu phát hiện proxy chết hoặc trùng IP giữa ngày -> đóng ngay `persistentContext` + bridge của nick đó rồi ném `ProxyError`.
    - Vòng lặp 1 giây của `RealtimeWatcher.syncOnce()` **không** gọi lại `checkIpFn` trên context đã mở sẵn (chỉ chạy khi mở mới) để đảm bảo vòng poll real-time luôn mượt, không bị treo bởi timeout mạng.
  - Chuẩn bị `proxyOpts` cho Playwright:
    - `direct` -> `undefined`
    - `http` -> `{ server: 'http://host:port', ...(username ? { username, password } : {}) }`
    - `socks5` không có `username` -> `{ server: 'socks5://host:port' }`
    - `socks5` có `username` -> `await bridgeManager.ensureBridge(accountId, network)` -> `{ server: 'http://127.0.0.1:<port>' }`
- **Tham số khởi chạy Chrome trong `_launchContext`:**
  - `viewport`: dùng `account.viewport` (fallback `{ width: 1366, height: 768 }`).
  - `proxy`: `proxyOpts` (nếu có).
  - `args`: bổ sung `'--force-webrtc-ip-handling-policy=disable_non_proxied_udp'` và `'--enforce-webrtc-ip-permission-check'` khi `mode === 'proxy'`.
- **Dọn dẹp khi đổi Proxy hoặc đóng trình duyệt:**
  - Thêm hàm `resetAccountNetwork(accountId)`: đóng `persistentContext`, `manualContext`, và `bridgeManager.closeBridge(accountId)` để phiên mở tiếp theo chắc chắn nhận proxy mới.
  - `closeAll()` gọi thêm `await this.bridgeManager.closeAll()`.

---

### 5.4. Bộ máy chạy đa tài khoản (`src/engine/*`)

1. **`AccountQueueManager` (`src/engine/account-queue.js`):**
   - Bắt `ProxyError` tương tự `CheckpointError`: đặt trạng thái riêng tài khoản đó sang `NEEDS_ATTENTION` kèm thông báo lỗi proxy/trùng IP, xóa hàng đợi của riêng nick đó, ghi log mức `error`, **không ảnh hưởng 2 nick còn lại**.

2. **`RealtimeWatcher` (`src/engine/realtime-watcher.js`):**
   - **Sửa lỗi quét chéo:** Tại `_triggerBellCheck(accountId, page, reason)`, gọi `this.workflows.runNotificationAndReplyScan({ accountId, includeFallback: false })` thay vì quét toàn bộ tài khoản.
   - Bắt `ProxyError` trong `_watchAccount`: đóng persistent context của nick đó, đặt trạng thái `NEEDS_ATTENTION` và ghi log lỗi rõ ràng.
   - **Giãn khởi động:** Khi `syncOnce()` mở đồng thời nhiều tài khoản mới chưa có persistent context, nghỉ ngắn `2000ms` giữa các lần mở cửa sổ mới (bỏ qua nếu có truyền `startupStaggerMs = 0` trong unit test) để tránh 3 tiến trình Chrome cùng khởi động dồn RAM/CPU một lúc.

3. **`WorkflowRunner` (`src/engine/workflows.js`):**
   - `runNotificationAndReplyScan({ manual = false, includeFallback = true, accountId = null } = {})`: nếu có `accountId`, chỉ chạy cho đúng tài khoản đó.
   - **Lệch pha chạy giữa các nick (`_getAccountStaggerMs`):**
     - Trong `runDailyPostSlot` và `runAutoBump`: khi có > 1 tài khoản hoạt động và `!manual`, xáo trộn thứ tự các tài khoản rồi gán độ trễ khởi động tích lũy cho nick thứ 2, thứ 3... bằng `randomBetweenMs(settings.accountStaggerMinSec, settings.accountStaggerMaxSec, this.rng)` (dùng `_interruptibleSleep`, nếu bị tạm dừng hoặc tắt nick thì thoát ngay).
     - Với thao tác bấm thủ công (`manual: true`): không chờ lâu (chỉ lệch nhẹ `0ms` hoặc không stagger để người dùng thấy phản hồi ngay).
     - `handleRealtimeCommentNotification`: luôn chạy ngay lập tức không stagger.

---

### 5.5. REST API & Giao diện điều khiển (`src/server/http-server.js`, `src/server/public/*`)

#### API Endpoints
- `POST /api/accounts`: chấp nhận `{ name, network, rawProxy, enabled }` (mặc định `mode: 'direct'` nếu là nick đầu tiên chưa có ai dùng `direct`; nếu đã có 1 nick dùng `direct` rồi thì mặc định tạo nick mới ở trạng thái `mode: 'proxy'` chưa cấu hình để người dùng điền proxy ngay, tránh vô tình tạo trùng IP nhà!).
- `PUT /api/accounts/:id`: hỗ trợ cập nhật `name`, `enabled`, `network`, `rawProxy`.
  - Nếu có `rawProxy`, parse qua `parseProxyInput`; nếu sai định dạng trả HTTP `400` với lỗi tiếng Việt rõ ràng.
  - Nếu cấu hình mạng thay đổi, gọi `await browserManager.resetAccountNetwork(id)`.
  - Nếu tài khoản đang bật (hoặc vừa chuyển sang bật) mà vi phạm xung đột cấu hình (`DUPLICATE_DIRECT` / `DUPLICATE_PROXY` khi `strictIpIsolation` bật), vẫn lưu được nếu tắt nick hoặc trả về HTTP `409` kèm danh sách xung đột? **Quyết định thiết kế:** Cho phép lưu cấu hình và trả kèm `conflicts` trong response + hiển thị banner đỏ nổi bật trên thẻ tài khoản, đồng thời `BrowserManager` chặn cứng mọi thao tác mở Chrome/chạy tự động cho đến khi hết xung đột. Cách này giúp người dùng dễ hoán đổi vai trò (ví dụ chuyển nick A từ IP nhà sang Proxy rồi chuyển nick B sang IP nhà) mà không bị kẹt UX kiểu con gà - quả trứng.
- `POST /api/accounts/:id/check-ip`:
  - Kiểm tra IP thực tế của tài khoản `id` qua `checkAccountIp`, cập nhật `lastCheckedIp/At/Ok/Error` vào store, kiểm tra xung đột IP với các tài khoản khác, ghi log, trả `{ ok, ip, latencyMs, error, conflicts, account }`.
- `DELETE /api/accounts/:id`: gọi `await browserManager.resetAccountNetwork(id)` trước khi xóa khỏi store để không rò rỉ cửa sổ Chrome hoặc cổng SOCKS5 bridge.
- `buildStatePayload()` (cho `/api/state` và SSE):
  - Mỗi tài khoản trả thêm `networkConflicts` (mảng xung đột với các nick khác) và `network` đã ẩn `password` (chỉ có `hasPassword`).
  - Trả thêm `duplicateGroupUrls`: mảng các URL nhóm đang được bật trên từ 2 tài khoản trở lên.

#### Giao diện Web tiếng Việt (`src/server/public/index.html`, `app.js`, `styles.css`)
- **Tab Tài khoản:**
  - Form thêm tài khoản có gợi ý rõ mô hình 1 IP nhà + 2 Proxy.
  - Trên mỗi thẻ tài khoản:
    - Hiển thị **nhãn mạng & IP**: `IP mạng nhà` hoặc `Proxy HTTP/SOCKS5 • host:port` + trạng thái IP kiểm tra gần nhất (`IP: 113.x.x.x` màu xanh hoặc cảnh báo đỏ).
    - Hiển thị **khung cảnh báo đỏ** nếu có `networkConflicts` (trùng IP nhà, trùng proxy, trùng IP đầu ra, hoặc chưa nhập proxy).
    - Thêm nút **Bật / Tắt nick** (`enabled`), nút **Kiểm tra IP**, và phần mở rộng **"Cấu hình mạng / Proxy"**:
      - Chọn `IP mạng nhà (Trực tiếp)` hoặc `Proxy riêng`.
      - Ô **Dán nhanh Proxy** (`ip:port` hoặc `ip:port:user:pass` hoặc `socks5://user:pass@ip:port`) tự điền vào các ô Giao thức (`HTTP`/`SOCKS5`), Host, Port, Username, Password.
      - Nút **Lưu mạng** và **Kiểm tra IP ngay**.
- **Tab Tổng quan:**
  - Thẻ tóm tắt mỗi nick hiển thị thêm nhãn mạng/IP gọn gàng và cảnh báo nếu nick có xung đột IP.
  - Hộp **Nhật ký hoạt động** thêm bộ lọc theo tài khoản (`Tất cả tài khoản` / từng nick) và gắn nhãn `[Tên nick]` ở đầu dòng log nếu log thuộc về 1 tài khoản cụ thể.
- **Tab Nhóm:**
  - Thêm bộ lọc theo tài khoản (`Tất cả tài khoản` / từng nick) ngay phía trên bảng nhóm.
  - Hiển thị nhãn cảnh báo `Trùng nhóm với nick khác` nếu 1 nhóm đang bật ở >= 2 tài khoản.
- **Tab Bài đã đăng:**
  - Thêm bộ lọc theo tài khoản và thêm cột/nhãn **Tài khoản** trên mỗi dòng bài viết.
- **Tab Cài đặt:**
  - Tại mục **3. Khoảng nghỉ & Giới hạn an toàn**, bổ sung:
    - **Lệch pha giữa các nick khi đăng/đẩy bài** (`accountStaggerMinSec` đến `accountStaggerMaxSec` giây, mặc định `30–90 giây`).
    - Công tắc **Khóa nghiêm ngặt chống trùng IP (Khuyên bật)** (`strictIpIsolation`, mặc định bật).
  - Cập nhật nhãn preset `An toàn cao (1 nick)` -> `An toàn cao` cho phù hợp 3 nick.

---

## 6. Phần Giao Cho Người Triển Khai Quyết Định

- Chi tiết bố cục CSS (màu sắc badge, trạng thái đóng/mở khung chỉnh Proxy trên thẻ tài khoản) theo đúng hệ thống biến màu hiện có trong `styles.css`.
- Cấu trúc chi tiết các file test mới (`tests/network.test.js`, `tests/multi-account-proxy.test.js`) dùng local mock HTTP proxy / mock SOCKS5 server trên `127.0.0.1` để kiểm thử tự động 100% không phụ thuộc mạng ngoài.
- Dọn dẹp nhỏ các helper lặp lại trong `app.js` khi thêm bộ lọc theo tài khoản.
