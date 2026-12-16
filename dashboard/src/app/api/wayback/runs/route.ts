import { NextRequest, NextResponse } from "next/server";
import { startWaybackRun } from "@/lib/apify-wayback";
import { createRun, listRecentRuns } from "@/lib/wayback-db";
import { filterByCandidateDr, MIN_CANDIDATE_DR } from "@/lib/domain-dr";

export const dynamic = "force-dynamic";   // runs cập nhật liên tục (reconciler) — không cache

/**
 * POST /api/wayback/runs
 *   Body: { targets: string[] }
 *   Triggers an async Apify run and persists the runId so the UI can poll.
 *
 * GET /api/wayback/runs
 *   Returns the 20 most recent runs (for resume-after-refresh).
 */

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as { targets?: string[] };
    const targets = (body.targets ?? [])
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (!targets.length) {
      return NextResponse.json({ error: "Cần ít nhất 1 target domain" }, { status: 400 });
    }
    // Chỉ quét Wayback domain có DR ứng viên ≥ MIN (Ahrefs). DR thấp → bỏ; chưa lấy
    // được DR → bỏ lần này, reconciler nền tự gửi khi có DR.
    const f = await filterByCandidateDr(targets);
    const skipped = { drLow: f.low, drUnknown: f.unknown, minDr: MIN_CANDIDATE_DR, ahrefsError: f.ahrefsError };
    if (!f.pass.length) return NextResponse.json({ ok: true, run: null, skipped });
    const run = await startWaybackRun(f.pass);
    await createRun(run.runId, f.pass, run.status, run.datasetId);
    return NextResponse.json({ ok: true, run, skipped });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}

export async function GET() {
  try {
    const runs = await listRecentRuns(20);
    return NextResponse.json({ runs });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}
