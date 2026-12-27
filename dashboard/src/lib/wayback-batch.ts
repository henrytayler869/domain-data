/**
 * Số domain mỗi Apify run (dùng chung cho server lẫn trang web, nên để file riêng).
 * Máy quét mới đọc thưa để archive.org không chặn: 1 domain mất 5–20 phút, gom nhiều
 * domain vào 1 run thì vượt timeout 60 phút và mất kết quả của các domain chưa tới lượt.
 */
export const WAYBACK_BATCH = 1;
