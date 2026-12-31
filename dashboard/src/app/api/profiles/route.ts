import { NextRequest, NextResponse } from "next/server";
import { denyUnlessInternal } from "@/lib/internal-auth";
import { readProfiles } from "@/lib/domain-profile-db";
import { isValidDomain } from "@/lib/rating-engine";

export const dynamic = "force-dynamic";

/**
 * GET /api/profiles — hồ sơ domain trong Kho, CHỈ ĐỌC, cho Niche Builder.
 *   ?domain=example.com       → 1 hồ sơ (tên ngoài Kho hoặc không có trên Gname: ownership.status = "not_held")
 *   ?purpose=rebuild          → lọc theo gợi ý ("rebuild" và "brand" gồm cả "both"); bỏ tên backorder và tên không có trên Gname
 *   ?status=clean             → lọc theo lịch sử
 *   ?updated_since=<ISO>      → chỉ hồ sơ đổi từ mốc này
 *   ?include_sold=1            → thêm cả tên đã bán (mặc định chỉ tên đang giữ)
 *   ?limit=200&offset=0       → tối đa 200 hồ sơ mỗi lần
 *
 * Gọi trong VPS: http://127.0.0.1:3010/api/profiles (hoặc http://dashboard:3000 trong mạng Docker "web").
 * Header: Authorization: Bearer <DOMAIN_PROFILE_TOKEN>. Không bao giờ quét hay gọi API tốn tiền.
 */
const PURPOSES = ["rebuild", "brand", "both", "none", "review"];
const STATUSES = ["clean", "bad", "unknown"];
const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

export async function GET(request: NextRequest) {
  const denied = denyUnlessInternal(request, "DOMAIN_PROFILE_TOKEN");
  if (denied) return denied;

  const q = request.nextUrl.searchParams;
  const domain = q.get("domain")?.trim().toLowerCase();
  const purpose = q.get("purpose"), status = q.get("status"), since = q.get("updated_since");
  const limit = Number(q.get("limit") ?? 200), offset = Number(q.get("offset") ?? 0);
  if (domain !== undefined && !isValidDomain(domain)) return bad("domain không hợp lệ");
  if (purpose && !PURPOSES.includes(purpose)) return bad(`purpose phải là: ${PURPOSES.join(", ")}`);
  if (status && !STATUSES.includes(status)) return bad(`status phải là: ${STATUSES.join(", ")}`);
  if (since && Number.isNaN(Date.parse(since))) return bad("updated_since phải là thời gian ISO");
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return bad("limit từ 1 đến 200");
  if (!Number.isInteger(offset) || offset < 0) return bad("offset không hợp lệ");

  try {
    if (domain) return NextResponse.json((await readProfiles([domain]))[0]);
    const all = (await readProfiles(null, q.get("include_sold") === "1")).filter((p) =>
      (!purpose || p.purpose.suggestion === purpose || (p.purpose.suggestion === "both" && (purpose === "rebuild" || purpose === "brand")))
      // Gợi ý chỉ có nghĩa với tên thật sự có trong tay: bỏ tên đang backorder hoặc không có trên Gname.
      && (!purpose || p.ownership.status === "held" || p.ownership.status === "sold")
      && (!status || p.history.status === status)
      && (!since || Date.parse(p.updated_at) >= Date.parse(since)));
    const next = offset + limit;
    return NextResponse.json({ total: all.length, next_offset: next < all.length ? next : null, profiles: all.slice(offset, next) });
  } catch (err) {
    console.error("[api/profiles]", err);
    return NextResponse.json({ error: "Không đọc được dữ liệu" }, { status: 500 });
  }
}
