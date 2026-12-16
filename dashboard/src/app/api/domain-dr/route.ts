import { NextRequest, NextResponse } from "next/server";
import { filterByCandidateDr } from "@/lib/domain-dr";

export const dynamic = "force-dynamic";

/**
 * POST /api/domain-dr  Body: { domains: string[] }
 * DR của chính các domain: đọc cache `domain_dr`, domain chưa có thì lấy Ahrefs
 * (batch-analysis, ~2 unit/domain) rồi lưu cache 30 ngày.
 * Trả { dr: { [domain]: number | null }, ahrefsError } — null = chưa lấy được DR.
 */
export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as { domains?: string[] };
    const domains = (body.domains ?? []).map((d) => String(d).trim().toLowerCase()).filter(Boolean);
    if (!domains.length) return NextResponse.json({ dr: {}, ahrefsError: null });
    const r = await filterByCandidateDr(domains);
    const dr: Record<string, number | null> = {};
    for (const d of domains) dr[d] = r.dr.get(d) ?? null;
    return NextResponse.json({ dr, ahrefsError: r.ahrefsError });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Unknown error" }, { status: 500 });
  }
}
