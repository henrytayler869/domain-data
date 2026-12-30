/**
 * Xếp loại lịch sử Wayback của 1 domain: bad / clean / unknown ("chưa rõ").
 *
 * "Không thấy cờ bạc" KHÔNG đồng nghĩa "sạch": actor từng đưa nhầm trang của chính
 * Wayback Machine, trang lỗi, trang hết hạn cho AI chấm → AI trả "không có cờ bạc" →
 * domain lọt thành sạch (fmfada.com, tollboothmarket.com…). Ở đây các mốc đó bị coi là
 * KHÔNG ĐỌC ĐƯỢC.
 *
 * Wayback không phải lúc nào cũng có dữ liệu: khoảng trống, trang giữ chỗ, hết hạn, lỗi chỉ là
 * GHI CHÚ (notes), vẫn "clean". "unknown" dành cho chỗ CÓ bản lưu mà đáng ngờ hoặc máy quét chưa
 * đọc được: chuyển hướng không rõ đích, trang rác, chấm nhầm trang Wayback, chưa đọc mốc nào.
 *
 * Tính lúc đọc, không ghi vào DB → không làm bộ quét nền đưa domain vào hàng quét lại.
 */

/** Giai đoạn phải đọc được: domain thường bị spam sau khi chủ gốc bỏ. */
export const RECENT_FROM = "2021";
/** Khoảng trống tối đa giữa hai mốc đọc được liền nhau trong giai đoạn gần đây. */
export const MAX_GAP_MONTHS = 24;

export type Verdict = "clean" | "bad" | "unknown";
export type Unreadable = "archive" | "error" | "redirect" | "expired" | "parked" | "empty" | "spam";

export interface Milestone {
  timestamp: string;            // YYYYMMDDhhmmss
  summary?: string | null;
  hasBetting?: boolean;
  hasAdult?: boolean;
  /** Actor bản mới tự ghi loại trang; bản cũ không có → đoán từ summary. */
  pageType?: string | null;
  /** Đích chuyển hướng (actor bản mới), null = không biết. */
  redirectedTo?: string | null;
  /** Các mốc khác có nội dung y hệt (actor bản mới). */
  seen?: string[] | null;
}

export interface VerdictInput {
  snapshotCount: number | null;
  lastYear: string | null;
  hasBetting: boolean;
  hasAdult: boolean;
  contentHistory: Milestone[];
}

export interface VerdictResult {
  status: Verdict;
  /** Vì sao bad / unknown (clean → rỗng). */
  reasons: string[];
  /** Chỗ thiếu dữ liệu, không ảnh hưởng xếp loại. */
  notes: string[];
  /** Số mốc đọc được từ RECENT_FROM. */
  readableRecent: number;
  /** Mốc đọc được mới nhất (YYYY-MM-DD). */
  latestReadable: string | null;
  badMilestones: { date: string; betting: boolean; adult: boolean; summary: string }[];
}

const UNREADABLE_LABEL: Record<Unreadable, string> = {
  archive: "trang của Wayback Machine",
  error: "trang lỗi",
  redirect: "trang chuyển hướng",
  expired: "trang tên miền hết hạn",
  parked: "trang giữ chỗ",
  empty: "trang không có nội dung",
  spam: "trang rác",
};

// Tóm tắt do AI viết bằng tiếng Anh; thứ tự quan trọng (khớp đầu tiên thắng).
const PATTERNS: [Unreadable, RegExp][] = [
  ["archive", /wayback machine|internet archive|archived page/i],
  ["redirect", /\bredirect(s|ed|ing|ion|ions)?\b/i],
  ["expired", /\b(domain( name)?|website|site)\b[^.]{0,40}\b(expired|expiration)\b|\bexpired domain\b/i],
  ["error", /\berror (page|message)\b|\b404\b|\b403 forbidden\b|page not found|site is not found|cannot be displayed|(currently|temporarily) unavailable|website is unavailable|\bsuspended\b|suspension of a domain|server error/i],
  ["parked", /\bparked\b|coming soon|under construction|\bplaceholder\b|domain purchasing|domain(?: name)? (?:is )?(?:listed )?for sale|for-sale domain|domain (?:registration|sales?|purchase|auctions?|registrar)\b|cloudflare registrar|\bnamecheap\b/i],
  ["empty", /marked as '?n\/a|not available for analysis|could not determine|cannot be determined|absence of text|(content|text) is empty|does not contain any discernible|javascript (is required|needs to be enabled)|does not provide (any|sufficient) (information|content)|\bverification (message|page)\b/i],
];

/** Sàn bán tên miền: tên hết hạn trỏ về đây là chuyện bình thường, coi như trang giữ chỗ. */
const MARKETPLACES = ["hugedomains.com", "dropcatch.com", "namebright.com", "dan.com", "sedo.com", "afternic.com", "buydomains.com", "atom.com", "brandbucket.com", "forsale.godaddy.com"];
function toMarketplace(url: string | null | undefined): boolean {
  let host: string;
  try { host = new URL(url ?? "").hostname.toLowerCase(); } catch { return false; }
  return MARKETPLACES.some((m) => host === m || host.endsWith(`.${m}`));
}

/** null = đọc được nội dung thật của trang. */
export function unreadableKind(m: Milestone): Unreadable | null {
  if (m.hasBetting || m.hasAdult) return null;
  if (m.pageType === "redirect" && toMarketplace(m.redirectedTo)) return "parked";
  if (m.pageType) return m.pageType === "site" ? null : m.pageType in UNREADABLE_LABEL ? (m.pageType as Unreadable) : "error";
  const s = (m.summary ?? "").trim();
  if (!s) return "empty";
  return PATTERNS.find(([, re]) => re.test(s))?.[0] ?? null;
}

const day = (ts: string) => `${ts.slice(0, 4)}-${ts.slice(4, 6) || "01"}-${ts.slice(6, 8) || "01"}`;
const months = (ts: string) => Number(ts.slice(0, 4)) * 12 + (Number(ts.slice(4, 6)) || 1);

export function waybackVerdict(row: VerdictInput | null | undefined, now: Date = new Date()): VerdictResult {
  const history = (Array.isArray(row?.contentHistory) ? row!.contentHistory : [])
    .filter((m) => m && /^\d{4}/.test(String(m.timestamp ?? "")))
    .map((m) => ({ ...m, timestamp: String(m.timestamp) }));

  const readable = history.filter((m) => !unreadableKind(m))
    .flatMap((m) => [m.timestamp, ...(m.seen ?? []).map(String)]).sort();
  const latest = readable.at(-1) ?? null;
  const recent = readable.filter((ts) => ts >= RECENT_FROM);
  const badMilestones = history.filter((m) => m.hasBetting || m.hasAdult)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .map((m) => ({ date: day(m.timestamp), betting: !!m.hasBetting, adult: !!m.hasAdult, summary: (m.summary ?? "").slice(0, 300) }));
  const notes: string[] = [];
  const base = { notes, readableRecent: recent.length, latestReadable: latest && day(latest), badMilestones };

  if (!row) return { ...base, status: "unknown", reasons: ["Chưa từng quét Wayback"] };
  if (row.hasBetting || row.hasAdult || badMilestones.length) {
    const betting = row.hasBetting || badMilestones.some((m) => m.betting);
    const adult = row.hasAdult || badMilestones.some((m) => m.adult);
    return { ...base, status: "bad", reasons: [betting && "Từng có nội dung cờ bạc", adult && "Từng có nội dung người lớn"].filter((x): x is string => !!x) };
  }
  if (!(row.snapshotCount ?? 0)) return { ...base, status: "unknown", reasons: ["Wayback không có bản lưu nào"] };
  if (!latest) return { ...base, status: "unknown", reasons: ["Không đọc được mốc nào"] };

  const reasons: string[] = [];
  // Mốc không đọc được nằm trong giai đoạn gần đây = không biết trang lúc đó là gì.
  const blind = history.filter((m) => m.timestamp >= RECENT_FROM && unreadableKind(m));
  const redirect = blind.filter((m) => unreadableKind(m) === "redirect");
  const archive = blind.filter((m) => unreadableKind(m) === "archive");
  const tail = blind.filter((m) => m.timestamp > latest);
  // Chuyển hướng nêu đầu tiên: domain bị bỏ rồi trỏ sang nhà cái / trang người lớn thường lộ ra ở đây.
  if (redirect.length) {
    const at = [...new Set(redirect.map((m) => day(m.timestamp).slice(0, 7)))].sort();
    reasons.push(`Có ${UNREADABLE_LABEL.redirect} không rõ đích (${at.slice(0, 4).join(", ")}${at.length > 4 ? ` và ${at.length - 4} tháng khác` : ""})`);
  }
  const spam = history.filter((m) => unreadableKind(m) === "spam");
  if (spam.length) reasons.push(`${spam.length} mốc là ${UNREADABLE_LABEL.spam}`);
  if (archive.length) reasons.push(`${archive.length} mốc từ ${RECENT_FROM} chấm nhầm ${UNREADABLE_LABEL.archive}`);

  const lastYear = /^\d{4}$/.test(row.lastYear ?? "") ? row.lastYear! : null;
  if (!recent.length) {
    // Có bản lưu gần đây mà máy quét chưa xem được trang nào thì vẫn là chưa rõ.
    const seen = blind.some((m) => !["archive", "redirect", "spam"].includes(unreadableKind(m)!));
    if (lastYear && lastYear >= RECENT_FROM && !seen) reasons.push(`Có bản lưu tới ${lastYear} nhưng không đọc được mốc nào từ ${RECENT_FROM}`);
    else notes.push(`Không có nội dung nào từ ${RECENT_FROM} (mốc đọc được cuối: ${day(latest)})`);
  } else {
    // Khoảng trống giữa các mốc đọc được, tính cả từ mốc cuối trước RECENT_FROM.
    const before = readable.filter((ts) => ts < RECENT_FROM).at(-1);
    const chain = [...(before ? [before < `${RECENT_FROM}01` ? `${RECENT_FROM}01` : before] : []), ...recent];
    chain.push(`${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`);   // tới hôm nay
    for (let i = 1; i < chain.length; i++) {
      if (months(chain[i]) - months(chain[i - 1]) > MAX_GAP_MONTHS) {
        notes.push(`Không có dữ liệu từ ${day(chain[i - 1]).slice(0, 7)} đến ${i === chain.length - 1 ? "nay" : day(chain[i]).slice(0, 7)}`);
      }
    }
  }
  if (tail.length) {
    const last = tail.sort((a, b) => a.timestamp.localeCompare(b.timestamp)).at(-1)!;
    const kind = unreadableKind(last)!;
    // Chuyển hướng và trang rác đã nêu ở trên, không lặp lại.
    if (!["redirect", "spam", "archive"].includes(kind)) notes.push(`Mốc mới nhất (${day(last.timestamp)}) là ${UNREADABLE_LABEL[kind]}`);
  }
  return { ...base, status: reasons.length ? "unknown" : "clean", reasons };
}

/** Có cờ bạc / người lớn thì rating (chấm theo backlink) không được là TỐT / TRUNG BÌNH. */
export function capRating(rating: string | null, flagged: boolean): string | null {
  return flagged && rating && /TỐT|TRUNG BÌNH/.test(rating) ? "❌ XẤU" : rating;
}
