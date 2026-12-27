// Giữ nhịp khi đọc archive.org: bị từ chối thì nghỉ dài dần thay vì gọi dồn, và có trần để không treo.

/** archive.org từ chối phục vụ (quá tải hoặc gọi quá nhanh), khác với lỗi của chính trang được lưu. */
export const isRefusal = (status) => status === 429 || status === 498 || (status >= 500 && status <= 599);

const FIRST_PAUSE = 60_000;
const MAX_PAUSE = 180_000;

/**
 * Một bộ nhịp cho mỗi domain.
 *   refused(retryAfter) nghỉ 60s, 120s, 180s… (hoặc theo Retry-After); trả false khi đã hết tổng thời gian nghỉ.
 *   ok()                đọc được → lần bị từ chối sau bắt đầu lại từ 60s.
 *   gap(ms)             khoảng cách giữa hai mốc, giãn gấp đôi sau mỗi lần bị từ chối (tối đa 15s).
 */
export function createPacer({ sleep, budgetMs = 15 * 60_000 }) {
    let streak = 0;
    let used = 0;
    let slow = 1;
    return {
        get spent() { return used >= budgetMs; },
        get usedMs() { return used; },
        ok() { streak = 0; },
        async refused(retryAfter) {
            const asked = Number(retryAfter) > 0 ? Number(retryAfter) * 1000 : 0;
            const pause = Math.max(asked, Math.min(MAX_PAUSE, FIRST_PAUSE * 2 ** streak));
            streak++;
            slow = Math.min(slow * 2, 5);
            // Không gọi sớm hơn lúc archive.org yêu cầu: chờ không nổi thì thôi hẳn.
            if (used + pause > budgetMs) { used = budgetMs; return false; }
            used += pause;
            await sleep(pause);
            return true;
        },
        gap: (ms) => sleep(Math.min(ms * slow, Math.max(ms, 15_000))),
    };
}

/**
 * Đọc lần lượt các mốc. `read(item)` → { success, refused?, retryAfter? }. Mốc hỏng được để cuối đọc lại 1 lần.
 * `onDone(item, result)` gọi đúng 1 lần cho mỗi mốc; trả false để dừng sớm.
 */
export async function readAll(items, { read, onDone, pacer, tries = 2 }) {
    const queue = items.map((item) => ({ item, last: false }));
    for (let i = 0; i < queue.length; i++) {
        const { item, last } = queue[i];
        let result = { success: false };
        for (let n = 0; n < tries && !pacer.spent; n++) {
            result = await read(item);
            if (result.success) { pacer.ok(); break; }
            if (result.refused) await pacer.refused(result.retryAfter);
            else await pacer.gap(4000);
        }
        if (!result.success && !last && !pacer.spent) { queue.push({ item, last: true }); continue; }
        if (await onDone(item, result) === false) return;
    }
}

/** Bản ghi trùng nội dung được gộp theo thứ tự đọc (mới → cũ); đưa về mốc sớm nhất, các mốc sau nằm trong `seen`. */
export function inTimeOrder(history) {
    return history.map((h) => {
        const [first, ...seen] = [h.timestamp, ...h.seen].sort();
        return { ...h, timestamp: first, year: first.slice(0, 4), seen };
    }).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}
