import { NextRequest, NextResponse } from "next/server";
import { readResultsFor } from "@/lib/wayback-db";
import { waybackVerdict } from "@/lib/wayback-verdict";

export const dynamic = "force-dynamic";

/**
 * POST /api/wayback/verdict { domains } → { verdicts: { [domain]: { status, reasons } } }
 * Bước 6 dùng để gắn nhãn "chưa rõ". Chỉ đọc, không kích hoạt quét.
 */
export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as { domains?: string[] };
    const domains = [...new Set((Array.isArray(body.domains) ? body.domains : []).map((d) => String(d).trim().toLowerCase()).filter(Boolean))];
    const byDomain = new Map((await readResultsFor(domains)).map((r) => [r.targetDomain, r]));
    const verdicts = Object.fromEntries(domains.map((d) => {
      const { status, reasons } = waybackVerdict(byDomain.get(d));
      return [d, { status, reasons }];
    }));
    return NextResponse.json({ verdicts });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Unknown error" }, { status: 500 });
  }
}
