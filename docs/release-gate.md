# Cổng kiểm trước khi đưa web lên mạng (Release Gate)

Tài liệu này định nghĩa bộ tiêu chí tối thiểu (**Release Gate**) để trả lời câu hỏi của chị Linh: *"Dựa vào đâu mà bảo web đặt phòng họp đã ổn để cho cả công ty dùng?"*

Mọi phép kiểm đều chạy hoàn toàn tự động bằng **một lệnh duy nhất** và dùng **CSDL SQLite tạm trong thư mục `os.tmpdir()`**, tuyệt đối **không đụng vào `server/data.db` thật**.

## Lệnh chạy toàn bộ cổng kiểm

```bash
npm run release-gate
```

- **Đạt (CHO LÊN):** Lệnh kết thúc với `exit code = 0` (toàn bộ phép kiểm bên dưới và bộ test nền đều PASS).
- **Trượt (CHƯA CHO LÊN):** Bất kỳ phép kiểm nào thất bại (`exit code = 1`).

---

## Danh sách các phép kiểm trong cổng

### Phép kiểm 1: Máy chủ không tắt vì dữ liệu hỏng (Crash Resilience)
- **Lý do:** Khi mở cho cả công ty dùng, sẽ luôn có request lỗi từ trình duyệt cũ, thao tác mạng chập chờn hoặc người dùng/công cụ gửi payload sai định dạng (JSON vỡ, kiểu dữ liệu lạ như mảng `roomId: [1]`, `null`, đường dẫn có ký tự mã hóa hỏng). Nếu một request xấu làm sập tiến trình Node.js, toàn bộ công ty sẽ mất dịch vụ.
- **Cách chạy:** `npm run release-gate` (chạy nhóm `Gate 1` trong `tests/release-gate.test.js`). Gửi lần lượt JSON hỏng (`{bad`), `null`, mảng `[]`, payload có `roomId: [1]` (sai kiểu dễ gây lỗi bind SQLite), `PATCH /cancel` và `PATCH /reschedule` với JSON vỡ, và URL encode hỏng (`/%E0%A4%A`). Sau mỗi lượt, gọi `GET /api/health`.
- **Thế nào là đạt:**
  - Mọi request dữ liệu hỏng đều bị từ chối bằng mã `400` (hoặc `404`), không trả `500` không kiểm soát và không làm thoát tiến trình server.
  - `GET /api/health` ngay sau đó luôn trả HTTP `200` với `{"ok": true}`.

### Phép kiểm 2: Dữ liệu quá lớn bị từ chối (Payload & Field Size Limit)
- **Lý do:** Nếu server đọc không giới hạn toàn bộ request body vào bộ nhớ và lưu chuỗi khổng lồ vào SQLite, chỉ cần người dùng dán nhầm nội dung lớn hoặc bị gửi request spam dung lượng lớn cũng có thể làm cạn RAM, chậm/treo server hoặc phình CSDL.
- **Cách chạy:** `npm run release-gate` (chạy nhóm `Gate 2` trong `tests/release-gate.test.js`). Gửi `POST /api/bookings` với body JSON > 16 KB (ví dụ ~64 KB) và `PATCH /api/bookings/:id/reschedule` với body > 16 KB; đồng thời gửi body hợp lệ dưới 16 KB nhưng `title` dài > 120 ký tự hoặc `owner` dài > 60 ký tự.
- **Thế nào là đạt:**
  - Request có kích thước body vượt giới hạn (16 KB) bị từ chối ngay với HTTP `413` (`Payload Too Large`) kèm thông báo tiếng Việt, không ghi vào CSDL.
  - `title` dài quá 120 ký tự hoặc `owner` dài quá 60 ký tự bị từ chối với HTTP `400` kèm thông báo tiếng Việt.
  - Sau khi từ chối, `GET /api/health` vẫn trả `200`.

### Phép kiểm 3: Kết quả không phụ thuộc múi giờ máy chủ (Timezone Independence)
- **Lý do:** Máy chủ triển khai thực tế (VPS, cloud container, CI) thường chạy ở múi giờ `UTC` hoặc `America/Los_Angeles`, không phải `Asia/Ho_Chi_Minh`. Nếu logic tính ngày hiện tại, kiểm tra lịch đã bắt đầu hay tính ngày lặp tuần phụ thuộc múi giờ hệ điều hành, người dùng ở Việt Nam sẽ bị lệch ngày hoặc không hủy/đổi được lịch đúng giờ.
- **Cách chạy:** `npm run release-gate` (chạy nhóm `Gate 3` trong `tests/release-gate.test.js`). Khởi chạy 3 server độc lập với biến môi trường `TZ=UTC`, `TZ=America/Los_Angeles` và `TZ=Asia/Tokyo` (mỗi server dùng DB tạm riêng), thực hiện đặt lịch lặp tuần, đọc danh sách lịch/phòng và kiểm tra `getCurrentLocalDateTime` tại thời điểm ranh giới ngày UTC/Việt Nam (`2027-03-15T18:30:00Z` = `2027-03-16 01:30` giờ VN).
- **Thế nào là đạt:**
  - Kết quả ngày (`YYYY-MM-DD`), danh sách ngày lặp tuần và danh sách phòng/lịch trả về hoàn toàn giống nhau giữa cả 3 múi giờ `UTC`, `America/Los_Angeles` và `Asia/Tokyo`.
  - Mốc giờ hiện tại dùng để chặn hủy/đổi lịch luôn quy đổi nhất quán theo giờ Việt Nam (UTC+7).

### Phép kiểm 4: Dữ liệu người dùng không bị mất khi hủy hoặc sửa (Data Integrity)
- **Lý do:** Theo quy tắc sản phẩm (`AGENTS.md`), hủy lịch phải giữ lại lịch sử ở trạng thái `Đã hủy` (không xóa dòng), và khi thao tác sửa giờ (`reschedule`) thất bại (do trùng giờ, sai khoảng giờ hoặc lịch đã hủy) thì bản ghi gốc tuyệt đối không được bị ghi đè sai hay biến mất.
- **Cách chạy:** `npm run release-gate` (chạy nhóm `Gate 4` trong `tests/release-gate.test.js`). Tạo lịch mới, thử đổi giờ vào khung giờ đã trùng (`409`) và khung giờ ngược (`400`) -> kiểm tra bản ghi giữ nguyên giờ/tiêu đề/người đặt; đổi giờ hợp lệ (`200`) -> kiểm tra chỉ đổi `startTime`/`endTime`, giữ nguyên `title`/`owner`/`roomId`/`date`; hủy lịch (`200`) -> kiểm tra bản ghi vẫn tồn tại trong `GET /api/bookings` với `status = 'cancelled'` và đầy đủ thông tin ban đầu; hủy chuỗi `following` -> kiểm tra không xóa hay làm mất lịch khác.
- **Thế nào là đạt:**
  - Hủy lịch giữ nguyên bản ghi với `status: 'cancelled'` và đầy đủ `title`, `owner`, `roomId`, `date`, `startTime`, `endTime`.
  - Sửa giờ thất bại (`400`/`409`) không làm thay đổi bất kỳ trường nào của lịch gốc.
  - Sửa giờ thành công bảo toàn toàn bộ các trường không liên quan (`title`, `owner`, `roomId`, `date`, `status`).

### Phép kiểm 5 (Bổ sung): Build production & chặn đọc tệp ngoài thư mục tĩnh (Build & Path Traversal)
- **Lý do:** Đảm bảo gói frontend (`dist/`) luôn build sạch trước khi phát hành và server static không bị lỗi path traversal đọc lộ tệp nhạy cảm (`package.json`, `server/index.js`) ngoài `dist/`.
- **Cách chạy:** `npm run release-gate` chạy `npm run build` rồi kiểm tra `GET /` trả `200` và các đường dẫn `GET /../package.json`, `GET /..%2fpackage.json`, `GET /%2e%2e/server/index.js` bị chặn.
- **Thế nào là đạt:**
  - `vite build` thành công (`exit code 0`), `GET /` trả `200` HTML.
  - Mọi yêu cầu path traversal trả `403` hoặc `404` và không chứa nội dung `package.json` hay mã nguồn server.

---

## Rủi ro còn lại & Quyết định phát hành

### Rủi ro còn lại (chưa xử lý trong phạm vi hiện tại)
1. **Không có đăng nhập / xác thực người dùng:** Hiện tại ứng dụng không có màn đăng nhập (`AGENTS.md` mục 6), ai truy cập được web cũng có thể đặt, sửa hoặc hủy lịch dưới tên bất kỳ (mặc định `Nam`).
2. **Chưa có HTTPS và kiểm soát truy cập mạng:** Node server đang chạy HTTP thuần; cần đặt sau reverse proxy nội bộ (Nginx/Caddy/VPN công ty) để mã hóa HTTPS và chỉ cho phép truy cập trong mạng nội bộ.
3. **Chưa có giới hạn tần suất request (Rate Limiting):** Dù đã chặn payload quá lớn (`413`), vẫn chưa có rate limit theo IP cho số lượng request/phút.
4. **CSDL SQLite đơn tệp & chưa có sao lưu tự động:** Phù hợp quy mô công ty vừa/nhỏ, nhưng chưa có lịch backup định kỳ cho `server/data.db` và chưa tối ưu cho tải ghi đồng thời rất cao.

### Quyết định phát hành
- **Quyết định:** **CHO LÊN MẠNG NỘI BỘ CÓ ĐIỀU KIỆN (Conditional Go — Internal Launch Only)** sau khi toàn bộ 5/5 phép kiểm trong `npm run release-gate` và bộ test nền đều đạt `PASS`.
- **Điều kiện bắt buộc khi vận hành:**
  1. Chỉ mở trong **mạng nội bộ / VPN công ty** (không mở công khai ra Internet khi chưa có đăng nhập).
  2. Triển khai sau **reverse proxy có HTTPS** và bật **backup hằng ngày** cho tệp `server/data.db`.
  3. Chạy `npm run release-gate` bắt buộc trước mỗi lần cập nhật phiên bản mới.
