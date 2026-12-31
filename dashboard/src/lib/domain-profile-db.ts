/** Hồ sơ domain: đọc DB, gọi AI phân loại, ghép thành JSON cho /api/profiles. */
import { supabase } from "./supabase";
import { readResultsFor, type WaybackRow } from "./wayback-db";
import { readAssessmentsFor } from "./ahrefs-db";
import { readAll as readInventory } from "./inventory-db";
import { waybackVerdict } from "./wayback-verdict";
import { readSettings, readGnameConfig } from "./settings";
import { listOwnedDomains, type GnameOwnedDomain } from "./gname";
import {
  AI_PROMPT, AI_SCHEMA, aiInput, anchorShares, decidePurpose, evidenceLinks, ownershipStatus, outdatedProfile, scannerVersion, toDerived, topicSummary,
  type AiProfile, type Derived, type PageSample, type Purpose, type TopicSummary,
} from "./domain-profile";

const PROFILES = "domain_profiles";
const ANCHORS = "domain_anchors";
const MODEL = "gpt-4o-mini";
const REGISTRATION_TTL_MS = 86_400_000;

type Registration = Omit<GnameOwnedDomain, "domain">;
interface ProfileRow {
  domain: string; derived: Derived | null; purpose: Purpose | null; source_checked_at: string | null;
  registration: Registration | null; registration_at: string | null; updated_at: string;
}
interface AnchorRow { domain: string; anchors: { text: string; weight: number }[]; source: string; checked_at: string }

/** Đọc theo danh sách domain, chia nhỏ để URL không quá dài và không vượt trần 1000 dòng của PostgREST. */
async function readIn<T>(table: string, column: string, domains: string[], select = "*", chunk = 150): Promise<T[]> {
  const parts: string[][] = [];
  for (let i = 0; i < domains.length; i += chunk) parts.push(domains.slice(i, i + chunk));
  const res = await Promise.all(parts.map((c) => supabase().from(table).select(select).in(column, c)));
  return res.flatMap(({ data, error }) => {
    if (error) throw new Error(`${table}: ${error.message}`);
    return (data ?? []) as T[];
  });
}
const byDomain = <T>(rows: T[], key: (r: T) => string) => new Map(rows.map((r) => [key(r), r]));
const sameTime = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && Date.parse(a) === Date.parse(b);

/** Giữ lại anchor đã lấy lúc chấm rating (không tốn thêm unit). */
export async function saveAnchors(domain: string, anchors: { text: string; weight: number }[], source: "ahrefs" | "dataforseo"): Promise<void> {
  if (!anchors.length) return;
  const { error } = await supabase().from(ANCHORS)
    .upsert({ domain, anchors, source, checked_at: new Date().toISOString() }, { onConflict: "domain" });
  if (error) throw new Error(`${ANCHORS}: ${error.message}`);
}

async function classify(apiKey: string, input: string): Promise<{ ai: AiProfile; tokensIn: number; tokensOut: number }> {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL, temperature: 0, max_tokens: 1500,
      response_format: { type: "json_schema", json_schema: { name: "domain_profile", strict: true, schema: AI_SCHEMA } },
      messages: [{ role: "system", content: AI_PROMPT }, { role: "user", content: input }],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
  const data = (await res.json()) as {
    choices?: { finish_reason?: string; message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = data.choices?.[0];
  if (choice?.finish_reason !== "stop" || !choice.message?.content) throw new Error("OpenAI trả lời dở dang");
  return { ai: JSON.parse(choice.message.content) as AiProfile, tokensIn: data.usage?.prompt_tokens ?? 0, tokensOut: data.usage?.completion_tokens ?? 0 };
}

export interface RefreshResult { classified: number; remaining: number; registrations: number; tokensIn: number; tokensOut: number; errors: string[] }

/**
 * Phân loại các tên đang giữ không dính cờ bạc / người lớn (sạch hoặc chưa rõ, có mốc đọc được)
 * mà chưa có hồ sơ, hồ sơ kiểu cũ, hoặc vừa quét lại.
 * Khoảng 0,001 USD/tên. Chạy trong tick định kỳ nên giới hạn số tên mỗi lần.
 */
export async function refreshProfiles(opts: { limit?: number; pages?: Map<string, PageSample[]> } = {}): Promise<RefreshResult> {
  const out: RefreshResult = { classified: 0, remaining: 0, registrations: 0, tokensIn: 0, tokensOut: 0, errors: [] };
  const held = (await readInventory()).filter((e) => !e.soldAt).map((e) => e.domain);
  if (!held.length) return out;
  const [scans, profiles] = await Promise.all([readResultsFor(held), readIn<ProfileRow>(PROFILES, "domain", held)]);
  const known = byDomain(profiles, (p) => p.domain);

  const verdictOf = new Map(scans.map((w) => [w.targetDomain, waybackVerdict(w)]));
  const pending = scans.filter((w) => {
    const p = known.get(w.targetDomain), v = verdictOf.get(w.targetDomain)!;
    return v.status !== "bad" && !!v.latestReadable && (!sameTime(p?.source_checked_at, w.checkedAt) || outdatedProfile(p?.derived));
  });
  const todo = pending.slice(0, opts.limit ?? 10);
  out.remaining = pending.length - todo.length;

  if (todo.length) {
    const { openaiApiKey } = await readSettings();
    if (!openaiApiKey) out.errors.push("Thiếu OpenAI API key");
    else {
      let cursor = 0;
      const worker = async () => {
        while (cursor < todo.length) {
          const w = todo[cursor++];
          try {
            const r = await classify(openaiApiKey, aiInput(w.targetDomain, w.contentHistory, opts.pages?.get(w.targetDomain)));
            const derived = toDerived(r.ai);
            const { error } = await supabase().from(PROFILES).upsert({
              domain: w.targetDomain, derived, purpose: decidePurpose(verdictOf.get(w.targetDomain)!.status, r.ai, derived),
              source_checked_at: w.checkedAt, updated_at: new Date().toISOString(),
            }, { onConflict: "domain" });
            if (error) throw new Error(error.message);
            out.classified++; out.tokensIn += r.tokensIn; out.tokensOut += r.tokensOut;
          } catch (e) { out.errors.push(`${w.targetDomain}: ${e instanceof Error ? e.message : e}`); }
        }
      };
      await Promise.all(Array.from({ length: 5 }, worker));
    }
  }

  // Nơi đăng ký, ngày hết hạn, nhóm trên Gname: đọc lại mỗi ngày (backorder có thể vừa về) hoặc khi có tên mới.
  const stale = held.some((d) => { const at = known.get(d)?.registration_at; return !at || Date.now() - Date.parse(at) > REGISTRATION_TTL_MS; });
  if (stale) {
    try {
      const { accounts } = await readGnameConfig();
      const owned = byDomain((await Promise.all(accounts.map((a) => listOwnedDomains(a)))).flat(), (o) => o.domain);
      const now = new Date().toISOString();
      const rows = held.map((domain) => {
        const o = owned.get(domain);
        return { domain, registration: o ? { registrar: o.registrar, expiresAt: o.expiresAt, group: o.group } : null, registration_at: now };
      });
      const { error } = await supabase().from(PROFILES).upsert(rows, { onConflict: "domain" });
      if (error) throw new Error(error.message);
      out.registrations = rows.filter((r) => r.registration).length;
    } catch (e) { out.errors.push(`Gname: ${e instanceof Error ? e.message : e}`); }
  }
  return out;
}

/** Chủ đề theo thời gian của các tên đã phân loại. Quét lại sau lần phân loại → bỏ qua tới khi có hồ sơ mới. */
export async function readTopics(scans: WaybackRow[]): Promise<Map<string, TopicSummary>> {
  const profiles = byDomain(await readIn<Pick<ProfileRow, "domain" | "derived" | "source_checked_at">>(
    PROFILES, "domain", scans.map((w) => w.targetDomain), "domain,derived,source_checked_at"), (p) => p.domain);
  const out = new Map<string, TopicSummary>();
  for (const w of scans) {
    const p = profiles.get(w.targetDomain);
    const topics = sameTime(p?.source_checked_at, w.checkedAt) ? topicSummary(p!.derived) : null;
    if (topics) out.set(w.targetDomain, topics);
  }
  return out;
}

const date = (s: string | null | undefined) => (s ? s.slice(0, 10) : null);
const latest = (...times: (string | null | undefined)[]) => new Date(Math.max(0, ...times.map((t) => (t ? Date.parse(t) || 0 : 0)))).toISOString();

/** Ghép hồ sơ. Không gọi mạng ngoài, không tốn tiền. domains = null → mọi tên đang giữ (includeSold: cả tên đã bán). */
export async function readProfiles(domains: string[] | null, includeSold = false) {
  const inventory = byDomain(await readInventory(), (e) => e.domain);
  const names = (domains ?? [...inventory.values()].filter((e) => includeSold || !e.soldAt).map((e) => e.domain)).sort();
  if (!names.length) return [];
  const [scans, profiles, anchors, assessments, dr, refs] = await Promise.all([
    readResultsFor(names),
    readIn<ProfileRow>(PROFILES, "domain", names),
    readIn<AnchorRow>(ANCHORS, "domain", names),
    readAssessmentsFor(names),
    readIn<{ domain: string; dr: number; checked_at: string }>("domain_dr", "domain", names),
    // Tối đa 100 ref/tên → 8 tên mỗi lượt để không chạm trần 1000 dòng.
    readIn<{ target_domain: string; ref_domain: string; domain_rating: number | null; checked_at: string | null }>(
      "ahrefs_results", "target_domain", names, "target_domain,ref_domain,domain_rating,checked_at", 8),
  ]);
  const scanOf = byDomain(scans, (w) => w.targetDomain), profileOf = byDomain(profiles, (p) => p.domain);
  const anchorOf = byDomain(anchors, (a) => a.domain), assessOf = byDomain(assessments, (a) => a.domain), drOf = byDomain(dr, (d) => d.domain);
  const refsOf = new Map<string, typeof refs>();
  for (const r of refs) (refsOf.get(r.target_domain) ?? refsOf.set(r.target_domain, []).get(r.target_domain)!).push(r);

  return names.map((domain) => {
    const own = inventory.get(domain), w: WaybackRow | undefined = scanOf.get(domain), p = profileOf.get(domain);
    const v = waybackVerdict(w), history = w?.contentHistory ?? [];
    // Đã quét lại sau lần phân loại → phần suy ra không còn khớp, coi như chưa có.
    const fresh = !!p?.derived && sameTime(p.source_checked_at, w?.checkedAt);
    const derived = fresh ? p!.derived : null;
    const group = p?.registration?.group ?? null;
    const badGroup = !!group && /^(bad|porn)$/i.test(group);
    const decided = v.status === "clean" && fresh ? p!.purpose! : decidePurpose(v.status, null, null);
    // Người giữ tên đã xếp vào nhóm xấu trên Gname → không gợi ý dùng, dù máy quét ra sạch.
    const purpose: Purpose = badGroup && decided.suggestion !== "none"
      ? { ...decided, suggestion: "review", reasons: [`Đang ở nhóm "${group}" trên Gname`, ...decided.reasons] } : decided;
    const usedBy = group && /pbn/i.test(group) ? `PBN (nhóm Gname "${group}")` : null;
    const top = (refsOf.get(domain) ?? []).sort((a, b) => (b.domain_rating ?? 0) - (a.domain_rating ?? 0));
    const a = anchorOf.get(domain), rating = assessOf.get(domain), d = drOf.get(domain);

    const warnings: string[] = [];
    if (own && !own.soldAt && p?.registration_at && !p.registration) warnings.push("Không thấy trong tài khoản Gname nào");
    if (badGroup) warnings.push(`Đang ở nhóm "${group}" trên Gname`);
    if (derived?.topic_changed) warnings.push("Domain từng đổi chủ đề");
    if (scannerVersion(history) === "old") warnings.push("Kết quả từ máy quét cũ, cần quét lại trước khi dựng site");
    if (v.status === "clean") warnings.push(...v.notes);
    if (!a) warnings.push("Chưa xem anchor chi tiết");

    return {
      domain,
      updated_at: latest(p?.updated_at, w?.checkedAt, own?.updatedAt, a?.checked_at),
      ownership: {
        status: ownershipStatus(own, p?.registration_at ? !!p.registration : null),
        registrar: p?.registration?.registrar ?? null, expires_at: p?.registration?.expiresAt ?? null,
        purchased_at: date(own?.purchasedAt), purchase_price_usd: own?.purchasePrice ?? null, used_by_project: usedBy,
      },
      history: {
        status: v.status, reasons: v.reasons, scanner_version: scannerVersion(history), checked_at: date(w?.checkedAt),
        snapshot_count: w?.snapshotCount ?? null, latest_readable: v.latestReadable, derived, evidence: evidenceLinks(domain, history),
      },
      backlinks: {
        dr: d?.dr ?? null, dr_checked_at: date(d?.checked_at), ref_domains_total: null,
        ref_domains_dr70_plus: top.length ? top.filter((r) => (r.domain_rating ?? 0) >= 70).length : null,
        refs_checked_at: date(top[0]?.checked_at),
        top_refs: top.slice(0, 20).map((r) => ({ domain: r.ref_domain, dr: r.domain_rating, anchor: null, target_url: null })),
        anchors: a ? anchorShares(a.anchors) : null, anchors_checked_at: date(a?.checked_at),
        rating: rating?.rating?.replace(/^[^\p{L}]+/u, "") ?? null, anchor_label: rating?.category ?? null,
      },
      purpose, warnings,
    };
  });
}
