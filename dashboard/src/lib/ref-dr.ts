/**
 * Ref domain UNMATCH (chưa có trong backlink_db → thiếu DR) → gọi Ahrefs lấy DR
 * (lookupDomainRatings: API trả phí chính, DR miễn phí dự phòng, cache domain_dr),
 * rồi bổ sung vào backlink_db (chỉ nâng DR, không hạ). Ref lấy được DR thì xoá khỏi
 * unmatched_refs; lỗi/hết unit → giữ lại, tick sau thử tiếp.
 */

import { lookupDomainRatings } from "./domain-dr";
import { mergeRefsKeepMax } from "./backlink-db";
import { readUnmatchedBatch, deleteUnmatchedRefs } from "./unmatched-refs-db";

export async function resolveRefDr(refs: string[], opts: { maxLookups?: number } = {}): Promise<{
  resolved: Map<string, number>; unresolved: string[]; ahrefsError: string | null;
}> {
  if (!refs.length) return { resolved: new Map(), unresolved: [], ahrefsError: null };
  const { dr, missing, ahrefsError } = await lookupDomainRatings(refs, opts);
  if (dr.size) await mergeRefsKeepMax([...dr].map(([domain, v]) => ({ domain, dr: v })));
  return { resolved: dr, unresolved: missing, ahrefsError };
}

export interface RefDrDrain { checked: number; resolved: number; remaining: number; error: string | null }

/** Cron: xử lý dần tồn đọng unmatched_refs (mỗi tick tối đa `limit` ref). */
export async function drainUnmatchedRefs(limit = 500): Promise<RefDrDrain> {
  const { domains, total } = await readUnmatchedBatch(limit);
  if (!domains.length) return { checked: 0, resolved: 0, remaining: 0, error: null };
  const r = await resolveRefDr(domains, { maxLookups: limit });
  const done = [...r.resolved.keys()];
  if (done.length) await deleteUnmatchedRefs(done);
  return { checked: domains.length, resolved: done.length, remaining: total - done.length, error: r.ahrefsError };
}
