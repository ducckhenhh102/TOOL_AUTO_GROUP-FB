# Thiết Kế Tool Tự Động Đăng Bài, Trả Lời Bình Luận & Đẩy Bài Nhóm Facebook

**Ngày:** 2026-12-16  
**Thư mục dự án:** `d:\Tool\fb`  
**Quy mô:** Dự án hoàn chỉnh (ứng dụng tự động hóa cục bộ + giao diện web quản lý)

---

## 1. Mục Đích & Bối Cảnh

Người dùng kinh doanh/đăng tin trên các **Nhóm Facebook (Groups)** bằng **2 tài khoản Facebook**, hoạt động thường xuyên trên khoảng **10–15 nhóm**.

Công việc lặp lại hằng ngày gồm 3 tác vụ tốn thời gian:
1. Đăng bài bán hàng/giới thiệu (chỉ có chữ) đều đặn mỗi ngày vào danh sách nhóm.
2. Theo dõi các bài đã đăng để kịp thời trả lời khách bình luận (nhắn khách liên hệ qua số điện thoại).
3. Bình luận lại vào các bài đăng đã lâu để bài tự nổi lên lại trong bảng tin nhóm.

Tool nhằm tự động hóa trọn gói 3 tác vụ trên ngay trên máy tính Windows của người dùng, ưu tiên **độ ổn định**, **dễ vận hành qua giao diện tiếng Việt**, và **an toàn cho 2 tài khoản Facebook**.

---

## 2. Mục Tiêu, Không Mục Tiêu & Điều Phải Tránh

### Mục tiêu (Goals)
- Quản lý tập trung **2 tài khoản Facebook** (thiết kế mở cho N tài khoản) bằng các hồ sơ Google Chrome tách biệt hoàn toàn — người dùng chỉ cần đăng nhập thủ công 1 lần cho mỗi nick.
- **Tự đăng bài hằng ngày (chỉ chữ)** vào 10–15 nhóm đã cấu hình, hỗ trợ xoay vòng nhiều mẫu bài và biến thể câu chữ (spintax) để tránh nội dung trùng lặp.
- Lưu lại đường dẫn (permalink) các bài đã đăng thành công (và nhận diện trạng thái chờ quản trị viên duyệt nếu có) để tự động theo dõi về sau.
- **Tự động trả lời bình luận khách** trên các bài đang theo dõi theo mẫu câu (nhắn liên hệ số điện thoại), đảm bảo không trả lời lặp và không trả lời bình luận của chính 2 tài khoản mình.
- **Tự động bình luận đẩy bài cũ** khi bài đã qua thời gian cấu hình mà không có tương tác mới, giới hạn số lần đẩy tối đa mỗi bài.
- **Bảng điều khiển web cục bộ (`localhost`) bằng tiếng Việt**, khởi động nhanh bằng file `.bat` trên Windows, cho phép bật/tắt, chỉnh lịch, chỉnh mẫu chữ, chạy thử thủ công và theo dõi nhật ký hoạt động theo thời gian thực.

### Không mục tiêu (Non-Goals)
- Không hỗ trợ đăng ảnh hoặc video trong phiên bản này (người dùng đã chốt bài đăng chỉ có chữ).
- Không tích hợp AI/LLM tự soạn câu trả lời (người dùng chỉ cần trả lời theo mẫu nhắn liên hệ số điện thoại).
- Không dùng Facebook Graph API (API đăng/tương tác Nhóm Facebook không còn hỗ trợ kịch bản này).
- Không xây dựng hệ thống chạy đa máy chủ, xoay proxy hay nuôi hàng chục/hàng trăm nick.
- Không tự giải CAPTCHA, không vượt xác minh 2 lớp hoặc checkpoint của Facebook.

### Điều phải tránh (Anti-Goals)
- **Gây khóa/hạn chế tài khoản** do gửi bài hoặc bình luận quá dồn dập, không có độ trễ ngẫu nhiên, hoặc spam cùng một chuỗi văn bản giống hệt nhau.
- **Vòng lặp tự trả lời vô hạn** (tài khoản tự trả lời chính bình luận đẩy bài của mình, hoặc 2 tài khoản tự trả lời qua lại lẫn nhau).
- **Trả lời trùng nhiều lần** cùng một bình luận của khách hàng.
- **Chạy mù khi gặp lỗi xác minh:** nếu Facebook hỏi đăng nhập lại, checkpoint hoặc CAPTCHA mà tool vẫn tiếp tục thử thao tác lặp đi lặp lại.
- **Cài đặt phức tạp trên Windows:** máy người dùng hiện chưa cài sẵn Node.js, Python hay bộ biên dịch C++.

---

## 3. Ràng Buộc Kỹ Thuật & Môi Trường

- **Môi trường máy hiện tại (đã kiểm tra):**
  - Hệ điều hành: Windows (PowerShell 5.1).
  - Đã cài sẵn: **Google Chrome** (`C:\Program Files\Google\Chrome\Application\chrome.exe`), Microsoft Edge, Git.
  - Chưa cài sẵn: Node.js, Python, bộ công cụ biên dịch C++ (Visual Studio Build Tools).
- **Yêu cầu triển khai runtime (đề xuất của thiết kế):**
  - Sử dụng **Node.js LTS bản portable** đặt gọn trong thư mục dự án (hoặc tự động tải/giải nén qua script khởi tạo) để người dùng chỉ cần chạy file `.bat` mà không cần tự cài đặt môi trường.
  - Không phụ thuộc vào các gói native C++ cần biên dịch khi `npm install` (ví dụ tránh `better-sqlite3` nếu phải biên dịch; ưu tiên `node:sqlite` có sẵn từ Node 22+ hoặc lưu trữ JSON ghi nguyên tử / SQLite thuần JS).
  - Playwright kết nối trực tiếp **Google Chrome đã cài sẵn trên máy** (`channel: 'chrome'`) thay vì tải thêm Chromium, giúp nhẹ máy và giống trình duyệt thật hơn.
- **Xử lý giao diện Facebook hay thay đổi:**
  - Mọi selector thao tác với Facebook phải được gom riêng trong một tầng adapter (ưu tiên `role`, `aria-label`, text hỗ trợ cả giao diện tiếng Việt và tiếng Anh, kết hợp bắt gói tin phản hồi khi cần thiết) để dễ cập nhật khi Facebook đổi HTML.
- **An toàn tài khoản & ranh giới bảo mật:**
  - Khi phát hiện trang đăng nhập lại, `/checkpoint`, hoặc CAPTCHA: **dừng ngay hàng đợi của tài khoản đó**, chuyển trạng thái sang `Cần xử lý`, ghi cảnh báo rõ trên bảng điều khiển để người dùng bấm mở Chrome xử lý thủ công rồi mới bấm tiếp tục.
  - Mỗi tài khoản chạy **tuần tự từng tác vụ một** (không mở 2 tiến trình dùng chung cùng 1 thư mục hồ sơ Chrome). Khi người dùng mở Chrome thủ công để đăng nhập/xử lý xác minh cho một tài khoản, hàng đợi tự động của tài khoản đó phải tạm khóa cho đến khi đóng cửa sổ đăng nhập.

---

## 4. Các Hướng Tiếp Cận Đã Cân Nhắc

### Cách 1: Ứng dụng cục bộ Node.js + Playwright + Bảng điều khiển Web (`localhost`) *(Đã chọn)*
- **Mô tả:** Chạy dịch vụ nền Node.js trên Windows qua `start.bat`, mở bảng điều khiển web chung cho cả 2 nick; điều khiển Google Chrome sẵn có với 2 thư mục hồ sơ (profile) độc lập; lưu toàn bộ cấu hình và lịch sử bài đăng/bình luận tại `d:\Tool\fb\data`.
- **Ưu điểm:** Quản lý tập trung cả 2 nick trên 1 màn hình; bộ hẹn giờ hằng ngày, quét bình luận định kỳ và đẩy bài cũ chạy ổn định không bị Chrome ngủ đông tab; lưu log & chống trùng bình luận bền vững; dễ bảo trì khi Facebook đổi giao diện.
- **Đánh đổi:** Cần runtime Node.js (giải quyết bằng bản portable gói kèm trong thư mục tool) và giữ cửa sổ tool chạy thu nhỏ trên máy trong khung giờ hoạt động.

### Cách 2: Tiện ích mở rộng Chrome (Chrome Extension — Manifest V3) *(Đã loại)*
- **Mô tả:** Cài extension trực tiếp vào 2 Chrome Profile riêng trên máy, không cần cài Node.js.
- **Ưu điểm:** Không cần thêm phần mềm ngoài.
- **Đánh đổi:** Phải mở và quản lý 2 cửa sổ Chrome rời rạc không có bảng điều khiển chung; cơ chế ngủ đông tab và giới hạn Service Worker của Chrome dễ làm trễ/sót lịch đăng bài hằng ngày và quét bình luận; khó lưu lịch sử dài hạn và khó gỡ lỗi.

**Lý do chọn Cách 1:** Người dùng đã chọn Cách 1 vì phù hợp nhất với nhu cầu chạy tự động đều đặn hằng ngày trên 2 nick, theo dõi tập trung và đảm bảo ổn định.

---

## 5. Thiết Kế Chức Năng Chi Tiết

*(Ghi chú rõ đâu là **Người dùng chốt** và đâu là **Đề xuất mặc định của thiết kế — người dùng có thể chỉnh trên giao diện**.)*

### 5.1. Quản lý tài khoản (Accounts)
- **Người dùng chốt:** 2 tài khoản Facebook.
- **Đề xuất mặc định:**
  - Mỗi tài khoản có thư mục hồ sơ Chrome riêng trong `data/profiles/<accountId>`.
  - Người dùng bấm **"Mở Chrome đăng nhập"** trên giao diện -> Chrome mở cửa sổ hiển thị thật để người dùng tự đăng nhập Facebook -> khi xong bấm **"Xác nhận đã đăng nhập"** (hoặc đóng cửa sổ). Tool kiểm tra phiên hợp lệ và tự lấy tên hiển thị / đường dẫn trang cá nhân của nick đó để phục vụ bộ lọc bỏ qua bình luận của chính mình.
  - Trạng thái tài khoản: `Chưa đăng nhập`, `Sẵn sàng`, `Đang chạy`, `Tạm dừng`, `Cần xử lý (Checkpoint/Đăng nhập lại)`.

### 5.2. Quản lý nhóm (Groups)
- **Người dùng chốt:** Khoảng 10–15 nhóm Facebook.
- **Đề xuất mặc định:**
  - Hỗ trợ nhập lẻ hoặc dán hàng loạt danh sách link nhóm (`https://www.facebook.com/groups/...`).
  - Mỗi mục nhóm được gán cho **1 tài khoản phụ trách** (mặc định chia nhóm cho từng nick để tránh 2 nick đăng trùng cùng 1 nhóm; nếu người dùng muốn cả 2 nick cùng đăng 1 nhóm thì vẫn có thể thêm nhóm đó cho cả 2 nick).
  - Có nút bật/tắt từng nhóm và hiển thị thời gian đăng gần nhất.

### 5.3. Kho mẫu nội dung & trộn văn bản (Templates & Spintax)
- **Người dùng chốt:**
  - Bài đăng: **chỉ có chữ**, đăng theo dạng **bài thảo luận** ("Thảo luận" / "Bắt đầu thảo luận").
  - Câu trả lời bình luận khách: dạng mẫu mời **liên hệ lại số điện thoại**.
  - **Phạm vi dùng chung:** Cả 2 tài khoản và toàn bộ 10–15 nhóm **dùng chung** một kho mẫu bài đăng, mẫu trả lời khách (chung SĐT) và mẫu đẩy bài.
- **Đề xuất mặc định:**
  - Chia 3 danh sách mẫu độc lập dùng chung toàn hệ thống:
    1. **Mẫu bài đăng (`post`)** — văn bản thuần.
    2. **Mẫu trả lời khách (`reply`)** — văn bản thuần (ví dụ chứa SĐT liên hệ).
    3. **Mẫu bình luận đẩy bài (`bump`)** — văn bản thuần ngắn gọn để kéo bài lên.
  - Hỗ trợ **nhiều mẫu trong mỗi danh sách** (chọn ngẫu nhiên, tránh lặp mẫu vừa dùng ngay trước đó) kết hợp cú pháp **spintax** đơn giản `{Chào|Xin chào} {anh/chị|bạn}...`, kèm nút **Xem thử kết quả trộn** trên giao diện.

### 5.4. Luồng 1 — Tự động đăng bài hằng ngày (Daily Auto-Posting)
- **Người dùng chốt:** Đăng **2–3 bài mới/ngày cho mỗi nhóm** (áp dụng tương tự cho toàn bộ 10–15 nhóm); bài đăng dạng thảo luận chỉ có chữ.
- **Đề xuất mặc định:**
  - Cấu hình **nhiều khung giờ đăng bài trong ngày** (mặc định 3 khung: `08:30`, `14:00`, `19:30`, hoặc bạn bỏ bớt còn 2 khung nếu muốn 2 bài/nhóm/ngày; mỗi khung tự cộng/trừ độ lệch ngẫu nhiên ±10 phút) và **khung giờ hoạt động** (`07:00–22:00`).
  - Mỗi khung giờ đăng tối đa 1 bài/nhóm (được đánh dấu theo `ngày + khung giờ`, nên nếu tắt rồi mở lại máy trong ngày thì tool tiếp tục các nhóm còn thiếu của khung giờ đó, không đăng lặp).
  - Thứ tự nhóm được xáo trộn mỗi lượt; giữa 2 nhóm nghỉ ngẫu nhiên (mặc định `90–240 giây`).
  - Quy trình thao tác trên nhóm: mở link nhóm -> kiểm tra trạng thái đăng nhập/checkpoint -> mở khung soạn bài thảo luận (nếu nhóm là nhóm "Mua & Bán" mặc định mở khung niêm yết, tự động chuyển sang mục **"Bắt đầu thảo luận" / "Start a discussion"**; nếu nhóm khóa hoàn toàn bài thảo luận chữ thì ghi cảnh báo rõ trong nhật ký và bỏ qua nhóm đó) -> nhập văn bản đã trộn từ mẫu `post` -> bấm Đăng -> lấy URL bài viết mới đăng (ưu tiên bắt dữ liệu phản hồi mạng khi đăng thành công, dự phòng quét bài đầu tiên của chính tài khoản trên nhóm).
  - **Xử lý bài chờ quản trị viên duyệt (`Chờ duyệt`):** Nếu bài rơi vào trạng thái chờ duyệt, lưu bản ghi `Chờ duyệt` kèm đoạn trích nội dung + thời gian + nhóm. Khi luồng quét thông báo (mục 5.5) bắt gặp thông báo Facebook dạng *"Quản trị viên đã phê duyệt bài viết của bạn..."*, tool tự lấy link công khai và chuyển bài sang `Đang theo dõi`. Ngoài ra người dùng luôn có thể dán/cập nhật link thủ công trên giao diện; bài `Chờ duyệt` quá **7 ngày** không được duyệt sẽ tự ngừng theo dõi.
  - Có nút **"Đăng bài ngay"** để chạy thủ công 1 lượt bất cứ lúc nào.

### 5.5. Luồng 2 — Tự động trả lời khi khách bình luận (Auto-Reply)
- **Người dùng chốt:** Khi khách bình luận vào bài viết thì tự trả lời theo mẫu nhắn liên hệ số điện thoại.
- **Đề xuất mặc định (Cơ chế quét thông minh tiết kiệm lượt mở trang):**
  - Để tránh việc mở hàng chục/hàng trăm link bài mỗi 15 phút gây quá tải và kích hoạt checkpoint của Facebook, tool quét bình luận theo **2 tầng**:
    1. **Quét nhanh qua Thông báo Facebook (mặc định mỗi 15 phút, chỉnh được `5–60 phút`):** Mở trang Thông báo của từng nick, lọc các thông báo bình luận mới liên quan đến nhóm/bài đang theo dõi -> **chỉ mở đúng các bài vừa có bình luận mới** để trả lời. Đồng thời tận dụng luôn lần đọc này để phát hiện bài `Chờ duyệt` vừa được quản trị viên duyệt.
    2. **Quét dự phòng theo tầng (tránh sót thông báo):** Chỉ quét trực tiếp tối đa **2 bài mới nhất của mỗi nhóm** theo chu kỳ giãn rộng — bài dưới 48 giờ quét mỗi **60 phút**, bài từ 2–7 ngày quét mỗi **4 giờ**. Cửa sổ theo dõi mặc định là **7 ngày** gần nhất (chỉnh được trên giao diện).
  - **Thứ tự ưu tiên hàng đợi:** Trả lời khách (`Auto-Reply`) luôn có **ưu tiên cao nhất**, đứng trước Đăng bài hằng ngày và Đẩy bài cũ.
  - Khi mở bài viết: chuyển bộ lọc bình luận sang **"Tất cả bình luận"** (hoặc "Mới nhất") nếu có, thu thập danh sách bình luận cấp 1 (top-level comments).
  - **Chống lặp & chống tự trả lời:**
    - Bỏ qua mọi bình luận có tác giả trùng với **bất kỳ tài khoản nào trong danh sách 2 nick của người dùng** (so khớp theo URL/ID trang cá nhân và tên hiển thị dự phòng).
    - Bỏ qua các bình luận đã được lưu trong bảng lịch sử đã trả lời (`replied_comments`, định danh bằng ID/link bình luận từ Facebook, dự phòng mã băm `postId + tác giả + nội dung chuẩn hóa`).
    - Kiểm tra thêm trên giao diện bài viết xem bình luận đó đã có phản hồi từ tài khoản của mình chưa trước khi bấm trả lời.
  - Bấm "Phản hồi" ngay dưới bình luận của khách -> nhập mẫu `reply` đã trộn -> gửi -> nghỉ ngẫu nhiên `15–45 giây` trước khi trả lời bình luận tiếp theo -> ghi nhận lịch sử.
  - Có nút **"Quét bình luận ngay"** để kiểm tra thủ công.

### 5.6. Luồng 3 — Tự động bình luận đẩy bài cũ (Auto-Bump)
- **Người dùng chốt:** Bình luận lại bài cũ với mức **1 bài / nhóm / ngày**, chỉ lấy bài trong **1 ngày gần nhất** (`24 giờ`).
- **Đề xuất mặc định:**
  - Chạy kiểm tra định kỳ mỗi **60 phút** trong khung giờ hoạt động (kèm nút **"Đẩy bài cũ ngay"** thủ công).
  - **Quy tắc theo từng nhóm (1 bài / nhóm / ngày):**
    - Trong mỗi ngày, mỗi nhóm chỉ thực hiện bình luận đẩy lại tối đa **1 bài** (chỉnh được trong Cài đặt).
    - Nếu nhóm đó hôm nay chưa được đẩy bài nào, chọn **1 bài** đang `Đang theo dõi` của nhóm đó thỏa mãn:
      - Được đăng trong vòng **1 ngày gần nhất (`24 giờ`)** *(chỉnh được trong Cài đặt)*.
      - Đã qua thời gian chờ tối thiểu kể từ mốc tương tác gần nhất (`max(thời gian đăng, lần đẩy gần nhất, lần khách bình luận gần nhất)`) >= số giờ chờ đẩy bài (mặc định **6 giờ**, chỉnh được — để tránh vừa đăng xong vài phút đã tự bình luận ngay, hoặc khách vừa bình luận thì bài đã tự nổi sẵn).
      - Số lần đã đẩy (`bumpCount`) < số lần đẩy tối đa mỗi bài (mặc định **1 lần**, chỉnh được).
      - Nếu có nhiều bài của nhóm đó cùng đủ điều kiện trong 24 giờ gần nhất, ưu tiên chọn bài cũ nhất / im ắng lâu nhất.
  - Thao tác: mở link bài viết -> nhập mẫu `bump` đã trộn vào ô bình luận chính của bài -> gửi -> tăng `bumpCount`, cập nhật `lastBumpedAt` và ghi nhật ký.
  - Vì bình luận đẩy bài được gửi bởi chính tài khoản đăng bài, Luồng 2 sẽ tự động bỏ qua và không trả lời vào bình luận này.

### 5.7. Giới hạn an toàn & Quản lý chạy (Safety & Controls)
- **Đề xuất mặc định:**
  - **Hạn mức tách biệt cho từng tài khoản/ngày** (chỉnh được trong Cài đặt) để việc đẩy bài cũ **không bao giờ chiếm mất hạn mức trả lời khách thật**:
    - Đăng bài mới: tối đa **30 bài/ngày/tài khoản** *(đủ cho ~8 nhóm × 3 bài/ngày mỗi nick)*.
    - Trả lời bình luận khách: tối đa **50 lượt/ngày/tài khoản** (quỹ riêng, ưu tiên cao nhất).
    - Đẩy bài cũ: tối đa **1 bài/nhóm/ngày** (chỉ xét bài trong **1 ngày gần nhất**, tối đa **15 lượt/ngày/tài khoản**, chạy sau khi không có bình luận khách chờ trả lời).
  - Cho phép chọn chế độ **Hiện cửa sổ Chrome** (mặc định bật lúc mới dùng để người dùng dễ quan sát) hoặc **Chạy ẩn (Headless)** khi đã ổn định.
  - Nút **Tạm dừng toàn bộ / Tiếp tục** trên đầu trang quản lý.
  - Cho phép bật/tắt theo dõi hoặc ngừng đẩy cho từng bài cụ thể trong mục **Bài đã đăng**, đồng thời hỗ trợ **thêm tay một link bài đã đăng sẵn** vào danh sách theo dõi nếu người dùng muốn tool trả lời/đẩy cả bài cũ đã đăng trước khi dùng tool.

### 5.8. Giao diện Bảng điều khiển cục bộ (`http://127.0.0.1:3456`)
Bố cục 6 mục rõ ràng bằng tiếng Việt:
1. **Tổng quan:** Trạng thái 2 tài khoản, số liệu hôm nay (bài đã đăng / bình luận đã trả lời / lượt đẩy bài), nút Tạm dừng/Tiếp tục, các nút chạy thủ công và luồng Nhật ký hoạt động trực tiếp.
2. **Tài khoản:** Quản lý 2 nick, nút mở Chrome đăng nhập / xử lý checkpoint, kiểm tra trạng thái đăng nhập.
3. **Nhóm:** Quản lý 10–15 link nhóm, gán nick phụ trách, bật/tắt từng nhóm.
4. **Mẫu nội dung:** Quản lý 3 kho mẫu (Bài đăng / Trả lời khách / Đẩy bài) + nút xem thử spintax.
5. **Bài đã đăng:** Danh sách bài đang theo dõi, link mở nhanh, trạng thái (`Đang theo dõi` / `Chờ duyệt` / `Ngừng theo dõi`), số lượt trả lời, số lượt đẩy (`x/3`), nút thêm bài có sẵn.
6. **Cài đặt:** Các khung giờ đăng hằng ngày (mặc định 3 khung: `08:30`, `14:00`, `19:30`), khung giờ hoạt động, chu kỳ quét bình luận, quy tắc đẩy bài cũ (1 bài/nhóm/ngày trong 1 ngày gần nhất, thời gian chờ tối thiểu), khoảng nghỉ ngẫu nhiên, giới hạn an toàn/ngày, chế độ hiện/ẩn Chrome.

---

## 6. Những Phần Để Dành Cho Người Triển Khai (Left to the Builder)

- Cấu trúc thư mục mã nguồn cụ thể, lựa chọn TypeScript hoặc JavaScript, và công nghệ frontend (HTML/CSS/JS nhẹ hay framework nhỏ).
- Chi tiết cài đặt tầng lưu trữ dữ liệu cục bộ tại `d:\Tool\fb\data\` (đảm bảo không yêu cầu biên dịch native C++ trên Windows).
- Script khởi tạo/chạy trên Windows (`setup.bat`, `start.bat`) để tự tải/sử dụng Node.js portable và cài đặt phụ thuộc Playwright.
- Chi tiết kỹ thuật các bộ chọn DOM Facebook, cơ chế bắt gói tin lấy URL bài viết mới đăng, và cách nhận diện bài chờ duyệt.
- Giao thức cập nhật nhật ký thời gian thực giữa backend và giao diện (SSE, WebSocket hoặc polling).
- Bộ kiểm thử tự động cho các khối logic cốt lõi (trộn spintax, hàng đợi tuần tự theo tài khoản, lịch chạy hằng ngày, lọc chống trùng bình luận, tính điều kiện đẩy bài) và chế độ chạy thử khô (dry-run) khi phát triển.
