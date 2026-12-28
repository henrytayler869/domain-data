import { NextRequest, NextResponse } from "next/server";
import { readResultsFor } from "@/lib/wayback-db";
import { waybackVerdict } from "@/lib/wayback-verdict";
import { readTopics } from "@/lib/domain-profile-db";

export const dynamic = "force-dynamic";

/**
 * POST /api/wayback/verdict { domains } → { verdicts: { [domain]: { status, reasons, notes, topics } } }
 * topics: chủ đề cũ / gần nhất của site, chỉ có khi lịch sử không xấu và tên đã được phân loại.
 * Bước 6 dùng để gắn nhãn "chưa rõ". Chỉ đọc, không kích hoạt quét.
 */
export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as { domains?: string[] };
    const domains = [...new Set((Array.isArray(body.domains) ? body.domains : []).map((d) => String(d).trim().toLowerCase()).filter(Boolean))];
    const scans = await readResultsFor(domains);
    const byDomain = new Map(scans.map((r) => [r.targetDomain, r]));
    // Chủ đề chỉ là phần thêm: đọc lỗi thì vẫn trả xếp loại.
    const topicsOf = await readTopics(scans).catch(() => new Map());
    const verdicts = Object.fromEntries(domains.map((d) => {
      const { status, reasons, notes } = waybackVerdict(byDomain.get(d));
      return [d, { status, reasons, notes, topics: status === "bad" ? null : topicsOf.get(d) ?? null }];
    }));
    return NextResponse.json({ verdicts });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Unknown error" }, { status: 500 });
  }
}
