import { NextRequest, NextResponse } from "next/server";
import { denyUnlessInternal } from "@/lib/internal-auth";
import { readResultsFor } from "@/lib/wayback-db";
import { readAssessmentsFor } from "@/lib/ahrefs-db";
import { isValidDomain } from "@/lib/rating-engine";
import { waybackVerdict, capRating } from "@/lib/wayback-verdict";
import { isBlockedByViettel } from "@/lib/vn-dns-block";

export const dynamic = "force-dynamic";

/**
 * GET /api/check?domain=example.com — tra lịch sử 1 domain, CHỈ ĐỌC, cho dịch vụ nội bộ (PBN).
 *
 * Gọi trong mạng Docker "web": http://dashboard:3000/api/check?domain=…
 * Header: Authorization: Bearer <DOMAIN_CHECK_TOKEN> (khoá riêng, không dùng N8N_API_TOKEN
 * vì khoá đó ghi được dữ liệu). Request đi qua Cloudflare (từ Internet) bị trả 404.
 *
 * KHÔNG bao giờ kích hoạt quét / gọi API tốn tiền. Tên chưa từng quét → status "unknown".
 */

export async function GET(request: NextRequest) {
  const denied = denyUnlessInternal(request, "DOMAIN_CHECK_TOKEN");
  if (denied) return denied;

  const domain = (request.nextUrl.searchParams.get("domain") ?? "")
    .trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/^www\./, "").replace(/\.$/, "");
  if (!isValidDomain(domain)) return NextResponse.json({ error: "domain không hợp lệ" }, { status: 400 });

  try {
    const [rows, assessments, blocked] = await Promise.all([
      readResultsFor([domain]), readAssessmentsFor([domain]), isBlockedByViettel(domain),
    ]);
    const row = rows[0] ?? null;
    const v = waybackVerdict(row);
    // Nhà mạng chặn = có vấn đề, nhưng không biết là gì → không cho "clean".
    const reasons = blocked ? [...v.reasons, "DNS Viettel đang chặn tên miền này"] : v.reasons;
    return NextResponse.json({
      domain,
      status: blocked && v.status === "clean" ? "unknown" : v.status,
      betting: row ? row.hasBetting || v.badMilestones.some((m) => m.betting) : null,
      adult: row ? row.hasAdult || v.badMilestones.some((m) => m.adult) : null,
      reasons,
      notes: v.notes,
      bad_milestones: v.badMilestones,
      readable_since_2021: v.readableRecent,
      latest_readable: v.latestReadable,
      snapshot_count: row?.snapshotCount ?? null,
      rating: capRating(assessments[0]?.rating ?? null, v.status === "bad"),
      viettel_blocked: blocked,
      checked_at: row?.checkedAt ?? null,
    });
  } catch (err) {
    console.error("[api/check]", err);
    return NextResponse.json({ error: "Không đọc được dữ liệu" }, { status: 500 });
  }
}
