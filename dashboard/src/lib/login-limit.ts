/**
 * Giới hạn đăng nhập sai: 5 lần sai trong 15 phút từ một IP → khoá IP đó 15 phút.
 * Lưu trong bộ nhớ (dashboard chạy 1 container); khởi động lại là xoá bộ đếm.
 */
export const MAX_FAILS = 5;
export const WINDOW_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 10_000; // chặn phình bộ nhớ khi bị dò từ rất nhiều IP

// until = lúc bản ghi hết hạn: cuối cửa sổ đếm, hoặc cuối thời gian khoá khi đã đủ số lần sai.
const attempts = new Map<string, { fails: number; until: number }>();

/** IP người dùng. Trang chỉ vào được qua Cloudflare Tunnel nên cf-connecting-ip là IP thật. */
export function clientKey(headers: Headers): string {
  const ip = (headers.get("cf-connecting-ip") ?? headers.get("x-forwarded-for")?.split(",")[0] ?? "").trim();
  if (!ip) return "unknown";
  if (!ip.includes(":") || ip.includes(".")) return ip;
  // IPv6: một nhà mạng cấp cả dải /64 cho một máy → gộp theo /64, đổi đuôi IP không thoát khoá.
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

function current(key: string, now: number) {
  const a = attempts.get(key);
  if (a && a.until <= now) { attempts.delete(key); return undefined; }
  return a;
}

/** Số giây còn bị khoá; 0 = được thử. */
export function lockedSeconds(key: string, now = Date.now()): number {
  const a = current(key, now);
  return a && a.fails >= MAX_FAILS ? Math.ceil((a.until - now) / 1000) : 0;
}

/** Ghi 1 lần sai, trả số lần còn được thử (0 = vừa bị khoá). */
export function recordFail(key: string, now = Date.now()): number {
  const a = current(key, now) ?? { fails: 0, until: now + WINDOW_MS };
  a.fails++;
  if (a.fails >= MAX_FAILS) a.until = now + WINDOW_MS;
  if (!attempts.has(key) && attempts.size >= MAX_ENTRIES) {
    for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
    if (attempts.size >= MAX_ENTRIES) attempts.delete(attempts.keys().next().value!);
  }
  attempts.set(key, a);
  return Math.max(0, MAX_FAILS - a.fails);
}

export function clearFails(key: string): void {
  attempts.delete(key);
}
