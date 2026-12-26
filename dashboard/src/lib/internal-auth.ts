import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

const sha = (s: string) => createHash("sha256").update(s).digest();

/**
 * Chặn mọi request không phải của dịch vụ nội bộ. null = được phép.
 * Đi qua Cloudflare (từ Internet) → 404. Mỗi dịch vụ một khoá riêng trong biến môi trường `envName`.
 */
export function denyUnlessInternal(request: NextRequest, envName: string): NextResponse | null {
  if (request.headers.has("cf-connecting-ip") || request.headers.has("cf-ray")) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const expected = process.env[envName] ?? "";
  if (expected.length < 32) {
    return NextResponse.json({ error: `${envName} chưa cấu hình trên server` }, { status: 503 });
  }
  const token = /^bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1].trim() ?? "";
  return timingSafeEqual(sha(token), sha(expected)) ? null : NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
