/**
 * Lọc DR của CHÍNH domain ứng viên trước khi quét Wayback (khâu tốn tiền nhất).
 * DR lấy từ Ahrefs (batch-analysis, ~2 unit/domain), cache trong bảng `domain_dr`
 * để không gọi lại. Domain DR < MIN_CANDIDATE_DR bị loại khỏi Wayback.
 *
 * Ahrefs lỗi / hết unit ở mọi token → domain là "unknown": KHÔNG gửi Wayback lần này,
 * reconciler tick sau tự thử lại (không coi là DR thấp, không mất domain).
 */

import { supabase } from "./supabase";
import { readSettings } from "./settings";
import { ahrefsDomainRatings, ahrefsDomainRatingsFree, AHREFS_QUOTA_RE } from "./ahrefs-mcp";

export const MIN_CANDIDATE_DR = 5;
const TABLE = "domain_dr";
const TTL_DAYS = 30;            // DR domain rớt ít đổi → cache 30 ngày
const AHREFS_BATCH = 100;      // batch-analysis (trả phí, nguồn CHÍNH)
const FREE_BATCH = 1000;       // public-domain-rating-free (miễn phí, DỰ PHÒNG)

export interface DrFilterResult {
  pass: string[];               // DR ≥ MIN → được quét Wayback
  low: string[];                // DR < MIN → loại
  unknown: string[];            // chưa lấy được DR (Ahrefs lỗi/hết unit) → để lần sau
  dr: Map<string, number>;
  ahrefsError: string | null;
}

async function readCached(domains: string[]): Promise<Map<string, number>> {
  const sb = supabase();
  const cutoff = new Date(Date.now() - TTL_DAYS * 86400 * 1000).toISOString();
  const out = new Map<string, number>();
  for (let i = 0; i < domains.length; i += 300) {
    const { data, error } = await sb.from(TABLE).select("domain,dr")
      .in("domain", domains.slice(i, i + 300)).gte("checked_at", cutoff);
    if (error) throw new Error(`domain_dr: ${error.message}`);
    for (const r of (data ?? []) as { domain: string; dr: number }[]) out.set(r.domain, Number(r.dr) || 0);
  }
  return out;
}

async function writeCache(dr: Map<string, number>): Promise<void> {
  if (!dr.size) return;
  const now = new Date().toISOString();
  const rows = [...dr].map(([domain, v]) => ({ domain, dr: v, checked_at: now }));
  const { error } = await supabase().from(TABLE).upsert(rows, { onConflict: "domain" });
  if (error) throw new Error(`domain_dr: ${error.message}`);
}

/**
 * Lấy DR (Ahrefs) cho danh sách domain bất kỳ — dùng chung cho lọc ứng viên và ref
 * unmatched. Cache `domain_dr` 30 ngày; API trả phí là CHÍNH, DR miễn phí DỰ PHÒNG.
 * `maxLookups` giới hạn số domain gọi Ahrefs mỗi lần (vượt → missing, lần sau làm tiếp).
 */
export async function lookupDomainRatings(domainsIn: string[], opts: { maxLookups?: number } = {}): Promise<{
  dr: Map<string, number>; missing: string[]; ahrefsError: string | null;
}> {
  const domains = [...new Set(domainsIn.map((d) => d.trim().toLowerCase()).filter(Boolean))];
  const dr = await readCached(domains);
  const notCached = domains.filter((d) => !dr.has(d));
  const toLookup = notCached.slice(0, opts.maxLookups ?? notCached.length);

  let ahrefsError: string | null = null;
  if (toLookup.length) {
    const s = await readSettings();
    const tokens = [s.ahrefsToken1, s.ahrefsToken2, s.ahrefsToken3].map((t) => t.trim()).filter(Boolean);
    if (!tokens.length) ahrefsError = "Chưa cấu hình Ahrefs MCP token (Cài đặt) — không lấy được DR";
    let ti = 0;
    for (let i = 0; i < toLookup.length && ti < tokens.length; ) {
      const batch = toLookup.slice(i, i + AHREFS_BATCH);
      try {
        const got = await ahrefsDomainRatings(tokens[ti], batch);
        await writeCache(got);
        for (const [d, v] of got) dr.set(d, v);
        i += AHREFS_BATCH;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        ahrefsError = `Ahrefs lấy DR lỗi: ${msg.slice(0, 200)}`;
        if (AHREFS_QUOTA_RE.test(msg)) { ti++; continue; }   // hết unit → token kế
        break;                                               // lỗi khác → sang dự phòng
      }
    }

    // DỰ PHÒNG: còn domain chưa có DR (API trả phí lỗi/hết unit mọi token) → endpoint DR
    // miễn phí (0 unit). Thử lần lượt từng token; lỗi hết → domain giữ "missing".
    const rest = toLookup.filter((d) => !dr.has(d));
    for (const tok of rest.length ? tokens : []) {
      try {
        for (let i = 0; i < rest.length; i += FREE_BATCH) {
          const got = await ahrefsDomainRatingsFree(tok, rest.slice(i, i + FREE_BATCH));
          await writeCache(got);
          for (const [d, v] of got) dr.set(d, v);
        }
        break;
      } catch (e) {
        ahrefsError = `${ahrefsError ?? "Ahrefs lỗi"}; DR miễn phí cũng lỗi: ${(e instanceof Error ? e.message : String(e)).slice(0, 150)}`;
      }
    }
  }
  const missing = domains.filter((d) => !dr.has(d));
  return { dr, missing, ahrefsError: missing.length ? ahrefsError : null };
}

/**
 * Chia domain theo DR. `maxLookups` giới hạn số domain gọi Ahrefs mỗi lần (domain vượt
 * giới hạn → unknown, lần sau xử lý tiếp) để 1 tick không treo lâu / đốt unit dồn dập.
 */
export async function filterByCandidateDr(domainsIn: string[], opts: { maxLookups?: number } = {}): Promise<DrFilterResult> {
  const domains = [...new Set(domainsIn.map((d) => d.trim().toLowerCase()).filter(Boolean))];
  const { dr, ahrefsError } = await lookupDomainRatings(domains, opts);
  const pass: string[] = [], low: string[] = [], unknown: string[] = [];
  for (const d of domains) {
    const v = dr.get(d);
    if (v == null) unknown.push(d);
    else if (v >= MIN_CANDIDATE_DR) pass.push(d);
    else low.push(d);
  }
  return { pass, low, unknown, dr, ahrefsError: unknown.length ? ahrefsError : null };
}
