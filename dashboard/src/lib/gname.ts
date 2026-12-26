/**
 * Gname registrar API client (server-only).
 *
 * Auth scheme (https://www.gname.com/domain/api/rule/anquan):
 *   1. Sort params by ASCII key order, trim values.
 *   2. Build "k1=v1&k2=v2" with URL-encoded values.
 *   3. Append APPKEY, MD5, uppercase → gntoken.
 *
 * Credentials: nhiều tài khoản trong Settings (app_settings key="gname"), xem
 * readGnameConfig. Mỗi hàm nhận `account` tuỳ chọn (id hoặc object đã resolve);
 * bỏ trống → tài khoản mặc định. ENV GNAME_APPID + GNAME_APPKEY chỉ để seed lần đầu.
 * (+ optional GNAME_API_BASE).
 */

import { createHash } from "node:crypto";
import { resolveGnameAccount, type GnameAccount } from "./settings";

const API_BASE = process.env.GNAME_API_BASE ?? "https://api.gname.com";

/** id tài khoản, tài khoản đã resolve, hoặc trống (= mặc định). */
export type GnameAccountRef = string | GnameAccount | null | undefined;

// Gate/check gọi Gname hàng trăm lần liên tiếp → cache tài khoản mặc định 30s
// để khỏi đọc Supabase mỗi domain.
let defaultCache: { acc: GnameAccount; at: number } | null = null;
const DEFAULT_TTL_MS = 30_000;

/** Gọi sau khi sửa tài khoản trong Settings để call kế tiếp đọc lại mặc định. */
export function clearGnameAccountCache(): void {
  defaultCache = null;
}

export async function resolveAccount(ref: GnameAccountRef): Promise<GnameAccount> {
  if (ref && typeof ref === "object") return ref;
  if (ref) return resolveGnameAccount(ref);
  if (defaultCache && Date.now() - defaultCache.at < DEFAULT_TTL_MS) return defaultCache.acc;
  const acc = await resolveGnameAccount(null);
  defaultCache = { acc, at: Date.now() };
  return acc;
}

function sign(params: Record<string, string>, appkey: string): string {
  const stringA = Object.keys(params)
    .sort()
    .map((k) => `${k}=${encodeURIComponent(params[k].trim())}`)
    .join("&");
  return createHash("md5").update(stringA + appkey).digest("hex").toUpperCase();
}

interface GnameEnvelope {
  code: number;
  msg: string;
  data: unknown;
}

async function gnamePost(
  path: string,
  params: Record<string, string>,
  timeoutMs = 30_000,
  account?: GnameAccountRef,
): Promise<GnameEnvelope> {
  const { appid, appkey } = await resolveAccount(account);
  if (!appid || !appkey) throw new Error("Tài khoản Gname thiếu appid/appkey");
  const full: Record<string, string> = {
    ...params,
    appid,
    gntime: String(Math.floor(Date.now() / 1000)),
  };
  full.gntoken = sign(full, appkey);

  const body = new URLSearchParams(full);
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    // Check/dropcatch (read) dùng timeout ngắn để worker không nghẽn 30s khi request
    // treo; reg/backorder (tiêu tiền) giữ 30s cho chắc.
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Gname HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return (await res.json()) as GnameEnvelope;
}

export interface GnameOwnedDomain { domain: string; registrar: string | null; expiresAt: string | null; group: string | null }

/** Mọi domain đang có trong 1 tài khoản Gname (đọc từng trang 100 tên). */
export async function listOwnedDomains(account: GnameAccountRef): Promise<GnameOwnedDomain[]> {
  const out: GnameOwnedDomain[] = [];
  for (let page = 1; page <= 100; page++) {
    const r = await gnamePost("/api/domain/list", { page: String(page), limit: "100" }, 30_000, account);
    if (r.code !== 1) throw new Error(`Gname domain/list: ${r.msg}`);
    const rows = (Array.isArray(r.data) ? r.data : []) as { ym?: string; zcs?: string; dqsj?: string; fzstr?: string }[];
    for (const x of rows) if (x.ym) out.push({ domain: x.ym.toLowerCase(), registrar: x.zcs || null, expiresAt: x.dqsj?.slice(0, 10) || null, group: x.fzstr || null });
    if (rows.length < 100) return out;
    await new Promise((res) => setTimeout(res, 1200));   // Gname giới hạn tần suất
  }
  throw new Error("Gname domain/list: quá 100 trang");
}

export interface GnameRegisterResult {
  domain: string;
  ok: boolean;
  /** Amount Gname froze/charged (USD) when ok. */
  price: number | null;
  /** Premium domain — needs manual confirmation on Gname, not auto-bought. */
  premium: boolean;
  code: number;
  msg: string;
}

export interface GnameCheckResult {
  domain: string;
  /** Gname có thể ĐĂNG KÝ NGAY (available) hay không. */
  available: boolean;
  /** Domain premium — Gname không cho tự mua giá thường. */
  premium: boolean;
  /** Gọi check LỖI (IP chưa whitelist / mạng / rate-limit) — khác với "registered". */
  error: boolean;
  /** registered + đang RỚT → có trong Gname dropcatch (is_backorder=1) → đặt backorder được. */
  backorderable: boolean;
  /** Ngày drop dự kiến (từ dropcatch) khi backorderable. */
  deletionDate: string | null;
  code: number;
  msg: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Trạng thái gate rút gọn dùng chung (route check + gate job + cache). */
export type GnameStatus = "available" | "premium" | "backorder" | "registered" | "error";

/** Map GnameCheckResult → status gate (khớp shape /api/gname/check). */
export function statusOf(c: GnameCheckResult): GnameStatus {
  return c.error ? "error" : c.premium ? "premium" : c.available ? "available" : c.backorderable ? "backorder" : "registered";
}

export interface GnameBackorderChannel {
  channel_name: string;
  price: number;
  deposit: number;
  tlds: string[];
}

/**
 * Check 1 domain CÓ BACKORDER ĐƯỢC qua Gname không (`/api/dropcatch/list`).
 * Gname là thẩm quyền: domain đang RỚT + is_backorder=1 mới có trong list.
 * Onsale / có-chủ / không-rớt → count 0 → không backorder được. (KHÔNG suy từ RDAP.)
 */
export async function checkBackorderable(
  domain: string,
  account?: GnameAccountRef,
): Promise<{ ok: boolean; deletionDate: string | null }> {
  const ym = domain.toLowerCase().trim();
  try {
    const r = await gnamePost("/api/dropcatch/list", { inc_value: ym, page: "1", pagesize: "10" }, 15_000, account);
    if (r.code === 1 && Array.isArray(r.data)) {
      const hit = (r.data as Record<string, unknown>[]).find(
        (x) => String(x.domain ?? "").toLowerCase() === ym && (x.is_backorder === 1 || x.is_backorder === "1"),
      );
      if (hit) return { ok: true, deletionDate: hit.deletion_date ? String(hit.deletion_date) : null };
    }
    return { ok: false, deletionDate: null };
  } catch {
    return { ok: false, deletionDate: null };
  }
}

/** Call thô `/api/backorder/channel` (để Settings test tài khoản thấy msg lỗi của Gname). */
export async function getBackorderChannelsRaw(account?: GnameAccountRef): Promise<{ code: number; msg: string; data: unknown }> {
  return gnamePost("/api/backorder/channel", {}, 15_000, account);
}

/** Danh sách kênh backorder của Gname (`/api/backorder/channel`) — giá + deposit + TLD. */
export async function getBackorderChannels(account?: GnameAccountRef): Promise<GnameBackorderChannel[]> {
  const r = await gnamePost("/api/backorder/channel", {}, 30_000, account);
  if (r.code !== 1 || !Array.isArray(r.data)) return [];
  return (r.data as Record<string, unknown>[]).map((ch) => ({
    channel_name: String(ch.channel_name ?? ch.channel ?? ch.name ?? ""),
    price: parseFloat(String(ch.price ?? 0)) || 0,
    deposit: parseFloat(String(ch.deposit ?? 0)) || 0,
    tlds: Array.isArray(ch.tlds) ? (ch.tlds as unknown[]).map((t) => String(t).toLowerCase().replace(/^\./, "")) : [],
  }));
}

/**
 * Gname trả code -1 cho CẢ "registered" LẪN lỗi (rate-limit, IP). Phân loại theo msg:
 *   registered — "...has been registered or reserved"
 *   ratelimit  — "requests are too frequent / try again later" (tạm thời → retry)
 *   iperror    — IP chưa whitelist / chưa ủy quyền
 */
function classifyMsg(msg: string): "registered" | "ratelimit" | "iperror" | "other" {
  const m = msg.toLowerCase();
  if (/registered|reserved|已注册|已被注册|已被预留/.test(m)) return "registered";
  if (/frequent|too many|try again|rate.?limit|频繁|请稍|稍后/.test(m)) return "ratelimit";
  if (/\bip\b|whitelist|白名单|授权|unauthor|forbidden/.test(m)) return "iperror";
  return "other";
}

/**
 * Check 1 domain qua Gname `/api/domain/check` (có retry cho rate-limit).
 *   code 1  = available (mua được ngay) · code -3 = premium
 *   code -1 + msg "registered/reserved" = registered (chưa mua được)
 *   rate-limit / IP / lỗi khác → error=true (UI hiện ⚠️, không nhầm là registered).
 */
export async function checkDomain(domain: string, retries = 3, account?: GnameAccountRef): Promise<GnameCheckResult> {
  const ym = domain.toLowerCase().trim();
  const base = { domain: ym, available: false, premium: false, error: false, backorderable: false, deletionDate: null as string | null };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await gnamePost("/api/domain/check", { domain: ym }, 15_000, account);
      if (r.code === 1) {
        const data = (r.data && typeof r.data === "object") ? (r.data as Record<string, unknown>) : {};
        const premium = data.premium === true || data.premium === 1 || String(data.premium ?? "") === "1";
        return { ...base, available: true, premium, code: r.code, msg: r.msg };
      }
      if (r.code === -3) return { ...base, available: true, premium: true, code: r.code, msg: r.msg };
      const kind = classifyMsg(String(r.msg ?? ""));
      if (kind === "registered") {
        // "registered" → có BACKORDER được không? Hỏi Gname dropcatch (thẩm quyền), KHÔNG suy từ RDAP.
        const bo = await checkBackorderable(ym, account);
        return { ...base, available: false, backorderable: bo.ok, deletionDate: bo.deletionDate, code: r.code, msg: r.msg };
      }
      if (kind === "ratelimit" && attempt < retries) { await sleep(1200 * (attempt + 1)); continue; }
      return { ...base, error: true, code: r.code, msg: r.msg };   // iperror / other / hết retry
    } catch (err) {
      if (attempt < retries) { await sleep(1200 * (attempt + 1)); continue; }
      return { ...base, error: true, code: -999, msg: err instanceof Error ? err.message : "Unknown error" };
    }
  }
  return { ...base, error: true, code: -998, msg: "retries exhausted" };
}

/** Check nhiều domain — concurrency THẤP + giãn nhịp để tránh rate-limit Gname. */
export async function checkDomainsMany(
  domains: string[],
  concurrency = 2,
  account?: GnameAccountRef,
): Promise<GnameCheckResult[]> {
  // Resolve 1 lần cho cả batch (lỗi cấu hình → mọi domain error, như trước).
  let acc: GnameAccountRef = account;
  try { acc = await resolveAccount(account); } catch { /* để checkDomain trả error từng domain */ }
  const out: GnameCheckResult[] = new Array(domains.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < domains.length) {
      const i = cursor++;
      out[i] = await checkDomain(domains[i], 3, acc);
      await sleep(350);   // giãn nhịp giữa các call của cùng worker
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, domains.length) }, () => worker()));
  return out;
}

/**
 * Submit a registration order for one domain.
 * code 1 = accepted (data = frozen amount). code -3 = premium (skipped — we
 * never auto-confirm premium pricing).
 */
export async function registerDomain(domain: string, account?: GnameAccountRef): Promise<GnameRegisterResult> {
  const ym = domain.toLowerCase().trim();
  try {
    const r = await gnamePost("/api/domain/reg", { ym }, 30_000, account);
    if (r.code === 1) {
      const price = typeof r.data === "number" ? r.data : parseFloat(String(r.data));
      return { domain: ym, ok: true, price: Number.isFinite(price) ? price : null, premium: false, code: r.code, msg: r.msg };
    }
    if (r.code === -3) {
      const p = (r.data as { price?: string } | null)?.price;
      return { domain: ym, ok: false, price: p ? parseFloat(p) : null, premium: true, code: r.code, msg: r.msg };
    }
    return { domain: ym, ok: false, price: null, premium: false, code: r.code, msg: r.msg };
  } catch (err) {
    return {
      domain: ym,
      ok: false,
      price: null,
      premium: false,
      code: -999,
      msg: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

/** Channel 2 = $26 (deposit $3), phủ com/net/org… — dùng cho backorder mặc định. */
export const BACKORDER_CHANNEL_TD = 2;

export interface GnameBackorderResult {
  domain: string;
  ok: boolean;
  /** Số tiền deposit Gname đóng băng khi đặt backorder thành công (USD). */
  amount: number | null;
  code: number;
  msg: string;
}

/**
 * Đặt backorder (抢注) 1 domain qua Gname `/api/backorder/add`.
 *   ym = domain, td = channel (2 = Channel 2 $26). code 1 = thành công (data = deposit đóng băng).
 */
export async function placeBackorder(
  domain: string,
  td: number = BACKORDER_CHANNEL_TD,
  account?: GnameAccountRef,
): Promise<GnameBackorderResult> {
  const ym = domain.toLowerCase().trim();
  try {
    const r = await gnamePost("/api/backorder/add", { ym, td: String(td) }, 30_000, account);
    if (r.code === 1) {
      const amt = typeof r.data === "number" ? r.data : parseFloat(String(r.data));
      return { domain: ym, ok: true, amount: Number.isFinite(amt) ? amt : null, code: r.code, msg: r.msg };
    }
    return { domain: ym, ok: false, amount: null, code: r.code, msg: r.msg };
  } catch (err) {
    return { domain: ym, ok: false, amount: null, code: -999, msg: err instanceof Error ? err.message : "Unknown error" };
  }
}
