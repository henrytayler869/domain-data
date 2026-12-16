/**
 * Dashboard Settings — stored in Supabase (table: app_settings, key="dataforseo").
 * Passwords/API keys are never returned to the client after being saved.
 *
 * Migrated off Apify KV Store. A one-time lazy fallback still reads the old
 * Apify KV record if Supabase is empty, and copies it into Supabase so the
 * credential survives the move without the user re-entering it. That legacy
 * fallback can be deleted once everyone has migrated.
 */

import { supabase } from "./supabase";

const TABLE = "app_settings";
const KEY = "dataforseo";

export interface Settings {
  dataforseoLogin: string;
  dataforseoPassword: string; // stored server-side only
  n8nWebhookUrl: string;      // webhook N8N nhận domain Clean → DataForSEO (legacy; rating giờ chạy trong webapp)
  openaiApiKey: string;       // stored server-side only — rating (OpenAI gpt-4o-mini) chạy thẳng trong webapp
  anthropicApiKey: string;    // legacy (rating trước đây dùng Claude Haiku) — giữ để lưu không mất, không còn dùng
  ahrefsToken1: string;       // MCP token Ahrefs #1 (ưu tiên) — server-side only
  ahrefsToken2: string;       // MCP token Ahrefs #2 (dự phòng) — server-side only
  ahrefsToken3: string;       // MCP token Ahrefs #3 (dự phòng) — server-side only
}

const envDefaults = (): Settings => ({
  dataforseoLogin: process.env.DATAFORSEO_LOGIN ?? "",
  dataforseoPassword: process.env.DATAFORSEO_PASSWORD ?? "",
  n8nWebhookUrl: process.env.N8N_WEBHOOK_URL ?? "",
  openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? "",
  ahrefsToken1: process.env.AHREFS_MCP_TOKEN_1 ?? "",
  ahrefsToken2: process.env.AHREFS_MCP_TOKEN_2 ?? "",
  ahrefsToken3: process.env.AHREFS_MCP_TOKEN_3 ?? "",
});

async function readFromSupabase(): Promise<Settings | null> {
  const sb = supabase();
  const { data, error } = await sb.from(TABLE).select("value").eq("key", KEY).maybeSingle();
  if (error) throw new Error(error.message);
  const v = (data?.value ?? null) as Partial<Settings> | null;
  if (!v || (!v.dataforseoLogin && !v.dataforseoPassword && !v.n8nWebhookUrl && !v.openaiApiKey && !v.anthropicApiKey && !v.ahrefsToken1 && !v.ahrefsToken2 && !v.ahrefsToken3)) return null;
  return {
    dataforseoLogin: v.dataforseoLogin ?? "",
    dataforseoPassword: v.dataforseoPassword ?? "",
    n8nWebhookUrl: v.n8nWebhookUrl ?? "",
    openaiApiKey: v.openaiApiKey ?? "",
    anthropicApiKey: v.anthropicApiKey ?? "",
    ahrefsToken1: v.ahrefsToken1 ?? "",
    ahrefsToken2: v.ahrefsToken2 ?? "",
    ahrefsToken3: v.ahrefsToken3 ?? "",
  };
}

async function writeToSupabase(s: Settings): Promise<void> {
  const sb = supabase();
  const { error } = await sb
    .from(TABLE)
    .upsert({ key: KEY, value: s, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(error.message);
}

// ─── Legacy: one-time read from the old Apify KV store ──────────────────────
const APIFY_TOKEN = process.env.APIFY_TOKEN;
const LEGACY_STORE_NAME = "dashboard-settings";
const LEGACY_STORE_KEY = "SETTINGS";
const APIFY_BASE = "https://api.apify.com/v2";

async function readLegacyApify(): Promise<Settings | null> {
  if (!APIFY_TOKEN) return null;
  try {
    const r = await fetch(`${APIFY_BASE}/key-value-stores?token=${APIFY_TOKEN}&limit=100`, { cache: "no-store" });
    const data = await r.json();
    const match = (data.data?.items ?? []).find(
      (s: { name: string; id: string }) => s.name === LEGACY_STORE_NAME,
    );
    if (!match) return null;
    const rr = await fetch(
      `${APIFY_BASE}/key-value-stores/${match.id}/records/${LEGACY_STORE_KEY}?token=${APIFY_TOKEN}`,
      { cache: "no-store" },
    );
    if (!rr.ok) return null;
    const v = await rr.json();
    if (!v?.dataforseoLogin && !v?.dataforseoPassword) return null;
    return {
      dataforseoLogin: v.dataforseoLogin ?? "",
      dataforseoPassword: v.dataforseoPassword ?? "",
      n8nWebhookUrl: "",
      openaiApiKey: "",
      anthropicApiKey: "",
      ahrefsToken1: "",
      ahrefsToken2: "",
      ahrefsToken3: "",
    };
  } catch {
    return null;
  }
}

export async function readSettings(): Promise<Settings> {
  // 1) Supabase (nguồn chính). Bọc try riêng để nếu bảng chưa tồn tại / lỗi
  //    thì vẫn rơi xuống legacy fallback chứ không gãy.
  try {
    const fromSb = await readFromSupabase();
    if (fromSb) return fromSb;
  } catch { /* table missing or transient error — fall through */ }

  // 2) Legacy Apify KV → trả về + auto-migrate sang Supabase (1 lần).
  const legacy = await readLegacyApify();
  if (legacy) {
    try { await writeToSupabase(legacy); } catch { /* bảng có thể chưa tạo — bỏ qua */ }
    return legacy;
  }

  // 3) Env fallback.
  return envDefaults();
}

export async function writeSettings(settings: Partial<Settings>): Promise<void> {
  const current = await readSettings();
  const merged: Settings = {
    dataforseoLogin: settings.dataforseoLogin ?? current.dataforseoLogin,
    dataforseoPassword:
      settings.dataforseoPassword?.trim()
        ? settings.dataforseoPassword
        : current.dataforseoPassword,
    n8nWebhookUrl: settings.n8nWebhookUrl ?? current.n8nWebhookUrl,
    // Chỉ ghi đè khi có giá trị mới (giống password) — lưu field khác không xoá key.
    openaiApiKey:
      settings.openaiApiKey?.trim()
        ? settings.openaiApiKey
        : current.openaiApiKey,
    anthropicApiKey:
      settings.anthropicApiKey?.trim()
        ? settings.anthropicApiKey
        : current.anthropicApiKey,
    ahrefsToken1:
      settings.ahrefsToken1?.trim() ? settings.ahrefsToken1 : current.ahrefsToken1,
    ahrefsToken2:
      settings.ahrefsToken2?.trim() ? settings.ahrefsToken2 : current.ahrefsToken2,
    ahrefsToken3:
      settings.ahrefsToken3?.trim() ? settings.ahrefsToken3 : current.ahrefsToken3,
  };
  await writeToSupabase(merged);
}

// ─── Apify (app_settings key="apify") ───────────────────────────────────────────
// Cho phép đổi tài khoản Apify khi hết credit mà KHÔNG cần sửa .env.local + redeploy.
// Đọc DB trước → fallback env (APIFY_TOKEN / APIFY_WAYBACK_ACTOR_ID).

const APIFY_KEY = "apify";
const DEFAULT_ACTOR = "henry_tayler_869~wayback-machine-actor";

export interface ApifySettings {
  apifyToken: string;      // token tài khoản ĐANG active (server-side only)
  apifyActorId: string;
}

// ─── Gói Apify: TỰ NHẬN Free / Trả phí ──────────────────────────────────────────
// Hỏi Apify (/users/me → plan.id, /users/me/limits → maxConcurrentActorJobs) nên
// không cần chọn tay: hạ xuống Free / nâng lên trả phí thì tick sau tự đổi giới hạn.
// Số run song song = min(giới hạn Apify của tài khoản, PAID_CAP).
export type ApifyPlan = "free" | "paid";
const PAID_CAP = 110;            // trần của app (chừa slot cho build/run thử, tránh nghẽn DB khi ingest)
const FREE_CAP_FALLBACK = 5;     // Apify Free cho 5 run song song
const PLAN_TTL_MS = 10 * 60 * 1000;
const normPlan = (p: unknown): ApifyPlan => (p === "free" ? "free" : "paid");
const capOf = (p: ApifyPlan) => (p === "free" ? FREE_CAP_FALLBACK : PAID_CAP);

export interface ApifyPlanInfo {
  plan: ApifyPlan;
  apifyPlanId: string | null;    // id gói phía Apify (FREE, STARTER, SCALE…)
  maxConcurrentRuns: number;     // số run Wayback app sẽ chạy song song
  detected: boolean;             // false = không hỏi được Apify → dùng gói đã nhận lần trước
}
const planCache = new Map<string, { at: number; info: ApifyPlanInfo }>();

/** Nhận gói của 1 token Apify (cache 10'). Lỗi mạng/token → gói đã lưu lần trước (mặc định trả phí). */
export async function detectApifyPlan(token: string, fallback?: ApifyPlan): Promise<ApifyPlanInfo> {
  const fb = normPlan(fallback);
  if (!token) return { plan: fb, apifyPlanId: null, maxConcurrentRuns: capOf(fb), detected: false };
  const hit = planCache.get(token);
  if (hit && Date.now() - hit.at < PLAN_TTL_MS) return hit.info;
  try {
    const get = (p: string) => fetch(`https://api.apify.com/v2${p}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(8000),
    });
    const [me, lim] = await Promise.all([get("/users/me"), get("/users/me/limits")]);
    if (!me.ok) throw new Error(`users/me ${me.status}`);
    const planId: string | null = (await me.json())?.data?.plan?.id ?? null;
    const plan: ApifyPlan = String(planId ?? "").toUpperCase() === "FREE" ? "free" : "paid";
    const L = lim.ok ? (await lim.json())?.data?.limits ?? {} : {};
    const apifyMax = Number(L.maxConcurrentActorJobs ?? L.actorMaxConcurrentRuns) || null;
    const info: ApifyPlanInfo = {
      plan, apifyPlanId: planId,
      maxConcurrentRuns: Math.max(1, Math.min(PAID_CAP, apifyMax ?? capOf(plan))),
      detected: true,
    };
    planCache.set(token, { at: Date.now(), info });
    return info;
  } catch {
    return { plan: fb, apifyPlanId: null, maxConcurrentRuns: capOf(fb), detected: false };
  }
}

/** Số run Wayback song song tối đa theo gói (tự nhận) của tài khoản Apify đang active. */
export async function apifyMaxConcurrentRuns(): Promise<number> {
  const cfg = await readApifyConfig();
  const active = cfg.accounts.find((a) => a.id === cfg.activeId) ?? cfg.accounts[0] ?? null;
  const token = active?.token || apifyEnvDefaults().apifyToken;
  const info = await detectApifyPlan(token, active?.plan);
  // Nhớ gói vừa nhận → lần sau Apify không trả lời vẫn dùng đúng gói.
  if (info.detected && active && active.plan !== info.plan) {
    active.plan = info.plan;
    try { await writeApifyConfig(cfg); } catch { /* không chặn dispatch */ }
  }
  return info.maxConcurrentRuns;
}

export interface ApifyAccount {
  id: string;
  label: string;
  token: string;           // server-side only
  actorId: string;
  plan?: ApifyPlan;        // gói TỰ NHẬN lần gần nhất (không chọn tay)
}

export interface ApifyConfig {
  accounts: ApifyAccount[];
  activeId: string | null;
}

const apifyEnvDefaults = (): ApifySettings => ({
  apifyToken: process.env.APIFY_TOKEN ?? "",
  apifyActorId: process.env.APIFY_WAYBACK_ACTOR_ID ?? DEFAULT_ACTOR,
});

/** Config đầy đủ (raw token — server only). Tự migrate shape cũ + seed token ENV. */
export async function readApifyConfig(): Promise<ApifyConfig> {
  const env = apifyEnvDefaults();
  try {
    const sb = supabase();
    const { data, error } = await sb.from(TABLE).select("value").eq("key", APIFY_KEY).maybeSingle();
    if (error) throw new Error(error.message);
    const v = (data?.value ?? null) as (Partial<ApifyConfig> & Partial<ApifySettings>) | null;
    if (v && Array.isArray(v.accounts)) {
      const accounts = v.accounts.filter((a): a is ApifyAccount => !!a && !!a.id)
        .map((a) => ({ ...a, plan: normPlan(a.plan) }));
      return { accounts, activeId: v.activeId ?? accounts[0]?.id ?? null };
    }
    // Migrate shape cũ { apifyToken, apifyActorId } → 1 tài khoản
    if (v && v.apifyToken) {
      const acc: ApifyAccount = { id: "acc1", label: "Tài khoản 1", token: v.apifyToken, actorId: v.apifyActorId || DEFAULT_ACTOR };
      return { accounts: [acc], activeId: acc.id };
    }
    // Chưa có row (data null) + có token ENV → seed 1 lần thành "Tài khoản (ENV)" active,
    // để UI hiện đúng tài khoản pipeline đang chạy. Sau khi có row (kể cả rỗng) thì KHÔNG re-seed.
    if (data === null && env.apifyToken) {
      const acc: ApifyAccount = { id: crypto.randomUUID(), label: "Tài khoản (ENV)", token: env.apifyToken, actorId: env.apifyActorId };
      const cfg: ApifyConfig = { accounts: [acc], activeId: acc.id };
      try { await writeApifyConfig(cfg); } catch { /* bảng chưa có — bỏ qua */ }
      return cfg;
    }
  } catch { /* bảng chưa có / lỗi tạm — trả rỗng, resolver dùng env */ }
  return { accounts: [], activeId: null };
}

export async function writeApifyConfig(cfg: ApifyConfig): Promise<void> {
  const sb = supabase();
  const { error } = await sb
    .from(TABLE)
    .upsert({ key: APIFY_KEY, value: cfg, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(error.message);
}

/** Token/actor của tài khoản ĐANG ACTIVE → fallback env. apify-wayback dùng hàm này. */
export async function readApifySettings(): Promise<ApifySettings> {
  const cfg = await readApifyConfig();
  const active = cfg.accounts.find((a) => a.id === cfg.activeId) ?? cfg.accounts[0] ?? null;
  const env = apifyEnvDefaults();
  return {
    apifyToken: active?.token || env.apifyToken,
    apifyActorId: active?.actorId || env.apifyActorId || DEFAULT_ACTOR,
  };
}

// ─── Mutators (dùng bởi /api/settings/apify) ────────────────────────────────────
export async function apifyAddAccount(label: string, token: string, actorId: string): Promise<void> {
  const cfg = await readApifyConfig();
  const id = crypto.randomUUID();
  cfg.accounts.push({
    id,
    label: label.trim() || `Tài khoản ${cfg.accounts.length + 1}`,
    token: token.trim(),
    actorId: actorId.trim() || DEFAULT_ACTOR,
  });
  if (!cfg.activeId) cfg.activeId = id;   // tài khoản đầu tiên → active luôn
  await writeApifyConfig(cfg);
}

export async function apifyUpdateAccount(id: string, patch: { label?: string; token?: string; actorId?: string }): Promise<void> {
  const cfg = await readApifyConfig();
  const a = cfg.accounts.find((x) => x.id === id);
  if (!a) return;
  if (patch.label?.trim()) a.label = patch.label.trim();
  if (patch.token?.trim()) a.token = patch.token.trim();
  if (patch.actorId?.trim()) a.actorId = patch.actorId.trim();
  await writeApifyConfig(cfg);
}

export async function apifySetActive(id: string): Promise<void> {
  const cfg = await readApifyConfig();
  if (cfg.accounts.some((a) => a.id === id)) {
    cfg.activeId = id;
    await writeApifyConfig(cfg);
  }
}

export async function apifyDeleteAccount(id: string): Promise<void> {
  const cfg = await readApifyConfig();
  cfg.accounts = cfg.accounts.filter((a) => a.id !== id);
  if (cfg.activeId === id) cfg.activeId = cfg.accounts[0]?.id ?? null;
  await writeApifyConfig(cfg);
}

// ─── Auto-failover: tự đổi account khi active hết credit ─────────────────────────
const APIFY_API = "https://api.apify.com/v2";

/** true = còn dùng được · false = hết credit / token lỗi · null = không xác định (mạng). */
async function apifyAccountUsable(token: string): Promise<boolean | null> {
  if (!token) return false;
  try {
    const r = await fetch(`${APIFY_API}/users/me/limits?token=${token}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (r.status === 401 || r.status === 403) return false;      // token sai
    if (!r.ok) return null;
    const L = (await r.json())?.data ?? {};
    const usage = L.current?.monthlyUsageUsd ?? L.currentUsageCycle?.usageUsd ?? null;
    const max = L.limits?.maxMonthlyUsageUsd ?? null;
    if (usage == null || max == null) return true;               // không có trần → coi như dùng được
    return usage < max;                                          // dưới trần = còn credit
  } catch {
    return null;                                                 // lỗi mạng → không kết luận
  }
}

/** Account Apify ĐANG ACTIVE còn dùng được không (false = chắc chắn hết credit / token lỗi, null = chưa rõ). */
export async function activeApifyUsable(): Promise<boolean | null> {
  const { apifyToken } = await readApifySettings();
  return apifyAccountUsable(apifyToken);
}

/**
 * Nếu account ĐANG ACTIVE hết credit / token lỗi → tự đổi sang account khác CÒN credit.
 * Bảo thủ: chỉ đổi khi active CHẮC CHẮN hỏng (false) VÀ có account khác CHẮC CHẮN tốt (true)
 * → tránh flapping vì lỗi mạng. Trả về thông tin đã đổi để reconciler log.
 */
export async function ensureUsableApifyAccount(): Promise<{ switched: boolean; from?: string; to?: string; reason?: string }> {
  const cfg = await readApifyConfig();
  if (cfg.accounts.length <= 1) return { switched: false };      // không có account khác để đổi
  const active = cfg.accounts.find((a) => a.id === cfg.activeId) ?? cfg.accounts[0] ?? null;
  if (!active) return { switched: false };
  const activeUsable = await apifyAccountUsable(active.token);
  if (activeUsable !== false) return { switched: false };        // còn dùng được / chưa rõ → giữ nguyên
  for (const acc of cfg.accounts) {
    if (acc.id === active.id) continue;
    if ((await apifyAccountUsable(acc.token)) === true) {
      cfg.activeId = acc.id;
      await writeApifyConfig(cfg);
      return { switched: true, from: active.label, to: acc.label, reason: "hết credit / token lỗi" };
    }
  }
  return { switched: false, reason: "tất cả account Apify đều hết credit / lỗi" };
}

// ─── Gname (app_settings key="gname") ───────────────────────────────────────────
// Nhiều tài khoản Gname (appid + appkey), 1 tài khoản MẶC ĐỊNH:
//   - check / dropcatch / kênh backorder (đọc) luôn dùng tài khoản mặc định;
//   - mua (register / backorder) dùng tài khoản user chọn, không chọn → mặc định.
// Lần đầu (chưa có row) mà ENV có GNAME_APPID/GNAME_APPKEY → seed thành 1 tài khoản.

const GNAME_KEY = "gname";

export interface GnameAccount {
  id: string;
  label: string;
  appid: string;
  appkey: string;          // server-side only
}

export interface GnameConfig {
  accounts: GnameAccount[];
  defaultId: string | null;
}

/** Config đầy đủ (raw appkey — server only). */
export async function readGnameConfig(): Promise<GnameConfig> {
  const envAppid = process.env.GNAME_APPID ?? "";
  const envAppkey = process.env.GNAME_APPKEY ?? "";
  try {
    const sb = supabase();
    const { data, error } = await sb.from(TABLE).select("value").eq("key", GNAME_KEY).maybeSingle();
    if (error) throw new Error(error.message);
    const v = (data?.value ?? null) as Partial<GnameConfig> | null;
    if (v && Array.isArray(v.accounts)) {
      const accounts = v.accounts.filter((a): a is GnameAccount => !!a && !!a.id);
      const defaultId = accounts.some((a) => a.id === v.defaultId) ? v.defaultId! : accounts[0]?.id ?? null;
      return { accounts, defaultId };
    }
    if (data === null && envAppid && envAppkey) {
      const acc: GnameAccount = { id: crypto.randomUUID(), label: "Tài khoản (ENV)", appid: envAppid, appkey: envAppkey };
      const cfg: GnameConfig = { accounts: [acc], defaultId: acc.id };
      try { await writeGnameConfig(cfg); } catch { /* bảng chưa có — bỏ qua */ }
      return cfg;
    }
  } catch {
    // bảng chưa có / lỗi tạm → vẫn chạy được bằng ENV (không ghi DB)
    if (envAppid && envAppkey) {
      return { accounts: [{ id: "env", label: "Tài khoản (ENV)", appid: envAppid, appkey: envAppkey }], defaultId: "env" };
    }
  }
  return { accounts: [], defaultId: null };
}

export async function writeGnameConfig(cfg: GnameConfig): Promise<void> {
  const sb = supabase();
  const { error } = await sb
    .from(TABLE)
    .upsert({ key: GNAME_KEY, value: cfg, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(error.message);
}

/**
 * Tài khoản dùng cho 1 call Gname: `id` có → đúng tài khoản đó (không có → lỗi, KHÔNG
 * lặng lẽ rơi về mặc định vì đây có thể là lệnh tiêu tiền); `id` trống → mặc định.
 */
export async function resolveGnameAccount(id?: string | null): Promise<GnameAccount> {
  const cfg = await readGnameConfig();
  if (id) {
    const a = cfg.accounts.find((x) => x.id === id);
    if (!a) throw new Error("Không tìm thấy tài khoản Gname đã chọn — tải lại trang rồi chọn lại");
    return a;
  }
  const a = cfg.accounts.find((x) => x.id === cfg.defaultId) ?? cfg.accounts[0];
  if (!a) throw new Error("Gname chưa được cấu hình. Thêm tài khoản Gname trong Settings");
  return a;
}

// ─── Mutators (dùng bởi /api/settings/gname) ────────────────────────────────────
export async function gnameAddAccount(label: string, appid: string, appkey: string): Promise<void> {
  const cfg = await readGnameConfig();
  const id = crypto.randomUUID();
  cfg.accounts.push({
    id,
    label: label.trim() || `Gname ${cfg.accounts.length + 1}`,
    appid: appid.trim(),
    appkey: appkey.trim(),
  });
  if (!cfg.defaultId) cfg.defaultId = id;   // tài khoản đầu tiên → mặc định luôn
  await writeGnameConfig(cfg);
}

export async function gnameUpdateAccount(id: string, patch: { label?: string; appid?: string; appkey?: string }): Promise<void> {
  const cfg = await readGnameConfig();
  const a = cfg.accounts.find((x) => x.id === id);
  if (!a) return;
  if (patch.label?.trim()) a.label = patch.label.trim();
  if (patch.appid?.trim()) a.appid = patch.appid.trim();
  if (patch.appkey?.trim()) a.appkey = patch.appkey.trim();   // trống = giữ appkey cũ
  await writeGnameConfig(cfg);
}

export async function gnameSetDefault(id: string): Promise<void> {
  const cfg = await readGnameConfig();
  if (cfg.accounts.some((a) => a.id === id)) {
    cfg.defaultId = id;
    await writeGnameConfig(cfg);
  }
}

export async function gnameDeleteAccount(id: string): Promise<void> {
  const cfg = await readGnameConfig();
  cfg.accounts = cfg.accounts.filter((a) => a.id !== id);
  if (cfg.defaultId === id) cfg.defaultId = cfg.accounts[0]?.id ?? null;
  await writeGnameConfig(cfg);
}
