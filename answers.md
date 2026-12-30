# Báo cáo Cổng kiểm trước khi đưa web lên mạng (Release Gate)

## 1. Lệnh chạy cổng kiểm (1 lệnh, không đụng dữ liệu thật)

```bash
npm run release-gate
```

Lệnh này chạy tuần tự:
1. `npm run build` (`vite build`)
2. Toàn bộ bộ test nền (`tests/date.test.js`, `tests/booking.api.test.js`, `tests/safety.api.test.js`)
3. Toàn bộ 5 phép kiểm trong `tests/release-gate.test.js` (mỗi nhóm khởi chạy server độc lập với CSDL SQLite tạm trong `os.tmpdir()`, hoàn toàn không đụng `server/data.db`).

Chi tiết thiết kế (lý do, cách chạy, thế nào là đạt) xem tại `docs/release-gate.md`.

---

## 2. Bảng theo dõi kết quả cổng kiểm qua từng mốc commit

| Phép kiểm trong cổng | Mốc gốc (`1fc9731`, chưa sửa) | Sau Commit sửa 1 (`4e99cb2`) | Sau Commit sửa 2 (`bc6b232`, `master`) | Nhánh nháp cố tình làm hỏng (`draft/break-release-gate` `07aefed`) |
|---|---|---|---|---|
| **Gate 1:** Máy chủ không tắt vì dữ liệu hỏng | **TRƯỢT** — gửi `roomId: [1]` làm sập tiến trình Node (`fetch failed` do lỗi SQLite binding không được bắt) | **ĐẠT** (2/2 pass) | **ĐẠT** (2/2 pass) | **ĐẠT** (2/2 pass) |
| **Gate 2:** Dữ liệu quá lớn bị từ chối | **TRƯỢT** — payload 64 KB `POST` trả `201`, 32 KB `PATCH` trả `200`, `title` 200 ký tự trả `201` (không có giới hạn body/độ dài) | **TRƯỢT** (0/3 pass) | **ĐẠT** (3/3 pass — trả `413` cho > 16 KB, `400` cho `title`/`owner` quá dài) | **ĐẠT** (3/3 pass) |
| **Gate 3:** Không phụ thuộc múi giờ máy chủ (`UTC`, `America/Los_Angeles`, `Asia/Tokyo`) | **ĐẠT** (2/2 pass) | **ĐẠT** (2/2 pass) | **ĐẠT** (2/2 pass) | **ĐẠT** (2/2 pass) |
| **Gate 4:** Dữ liệu người dùng không bị mất khi hủy hoặc sửa | **ĐẠT** (2/2 pass) | **ĐẠT** (2/2 pass) | **ĐẠT** (2/2 pass) | **TRƯỢT** — bắt đúng lỗi xóa dòng khi hủy (`Cancelled booking must NOT be deleted from database`) |
| **Gate 5:** Build production & chặn path traversal tĩnh | **ĐẠT** (1/1 pass) | **ĐẠT** (1/1 pass) | **ĐẠT** (1/1 pass) | **ĐẠT** (1/1 pass) |
| **Kết luận của cổng (`exit code`)** | **FAIL (`1`)** (`evidence/gate-initial-fail.txt`) | **FAIL (`1`)** | **PASS (`0`)** (`evidence/gate-final-pass.txt`) | **FAIL (`1`)** (`evidence/draft-branch-gate-fail.txt`) |

---

## 3. Các commit sửa từng phép kiểm trượt (mỗi lỗi một commit)

1. **`4e99cb2` — `fix: prevent server crash on malformed roomId and unhandled errors`**
   - Sửa Gate 1: Kiểm tra chặt `roomId` phải là số nguyên dương (từ chối mảng `[1]`, object...), chuẩn hóa thành `parsedRoomId` trước khi bind vào SQLite, và bọc `try/catch` tổng cho `createServer(async ...)` để không bao giờ chết tiến trình vì `unhandledRejection`.
2. **`bc6b232` — `fix: enforce request body size and field length limits`**
   - Sửa Gate 2: Bổ sung `readBody(request, 16 * 1024)` cho toàn bộ endpoint nhận JSON (`POST /api/bookings`, `PATCH/POST /cancel`, `PATCH /reschedule`) để ngắt đọc ngay và trả `413 Payload Too Large` khi vượt 16 KB; giới hạn `title <= 120` ký tự và `owner <= 60` ký tự (trả `400`).

---

## 4. Chứng minh cổng kiểm hoạt động trên nhánh nháp

- Tạo nhánh nháp `draft/break-release-gate` (commit `07aefed`), cố tình đổi câu lệnh hủy lịch trong `server/index.js` từ `UPDATE bookings SET status = 'cancelled' WHERE id = ?` sang `DELETE FROM bookings WHERE id = ?`.
- Chạy `npm run release-gate` -> cổng kiểm trả về `exit code = 1` (**CHƯA CHO LÊN**) và báo đúng lỗi ở Gate 4 (`Cancelled booking must NOT be deleted from database`).
- Bằng chứng đầy đủ lưu tại `evidence/draft-branch-gate-fail.txt`, và nhánh `draft/break-release-gate` được giữ nguyên trên GitHub để đối chiếu.

---

## 5. Rủi ro còn lại và Quyết định phát hành cho chị Linh

### Rủi ro còn lại
1. **Không có đăng nhập / phân quyền:** Ai vào được web cũng có thể đặt, đổi giờ hoặc hủy lịch của người khác (ứng dụng hiện cố định màn `Lịch của tôi` cho `Nam` theo `AGENTS.md`).
2. **Chưa có HTTPS và giới hạn truy cập mạng:** Node server đang chạy HTTP thuần, chưa có chứng chỉ TLS.
3. **Chưa có Rate Limiting:** Đã chặn payload lớn (`413`), nhưng chưa giới hạn số request/phút theo IP.
4. **CSDL SQLite đơn tệp & chưa có backup tự động:** Cần cơ chế sao lưu định kỳ `server/data.db` và theo dõi dung lượng.

### Quyết định
- **CHO LÊN MẠNG NỘI BỘ CÓ ĐIỀU KIỆN (Conditional Go — Internal Only).**
- **Lý do:** Web đã vượt qua toàn bộ 5/5 phép kiểm trong cổng `npm run release-gate` (không sập khi gặp dữ liệu hỏng, từ chối dữ liệu quá lớn, nhất quán trên 3 múi giờ khác nhau, không mất dữ liệu khi hủy/sửa, build sạch và chặn path traversal) cùng 27/27 test nền.
- **Điều kiện đi kèm trước khi gửi link cho toàn công ty:**
  1. Chỉ triển khai trong **mạng nội bộ / VPN công ty** (không mở public Internet khi chưa bổ sung đăng nhập).
  2. Đặt sau **reverse proxy có HTTPS** và cài **backup hằng ngày** cho `server/data.db`.
  3. Bắt buộc chạy `npm run release-gate` đạt `PASS` trước mỗi lần cập nhật mã mới.
