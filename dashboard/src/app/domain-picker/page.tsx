"use client";

import React, { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { Upload, Loader2, Copy, RotateCcw, Rocket, Send, ShoppingCart, RefreshCw, Ban, Eye, Trash2 } from "lucide-react";
import { GnameAccountSelect, useGnameAccount } from "@/components/gname-account-select";
import { PartnerCreditCards } from "@/components/partner-credits";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { WAYBACK_BATCH } from "@/lib/wayback-batch";
import { parseCsv, parseUnifiedCsv } from "@/lib/picker-csv";

// ─── Pipeline AUTO 5 bước ─────────────────────────────────────────────────────
// 1 Nhập → 2 Lọc mới (đã mua/flagged/no-snap/đã check Wayback·DFS·Ahrefs)
// → 3 RDAP mua được? + giá (chỉ giá ≤ $26 đi tiếp) → 4 Wayback (chỉ Clean)
// → 5 chấm rating Clean ngay trong webapp (Ahrefs/DataForSEO + OpenAI gpt-4o-mini). Tất cả tự chạy sau khi bấm 1 nút.

type Step = 1 | 2 | 3 | 4 | 5 | 6;
const STEPS: { id: Step; label: string }[] = [
  { id: 1, label: "Nhập" },
  { id: 2, label: "Lọc mới" },
  { id: 3, label: "Mua được? ≤$26" },
  { id: 4, label: "Wayback" },
  { id: 5, label: "DataForSEO" },
  { id: 6, label: "Đáng mua" },
];
const MAX_PRICE = 26;
const BACKORDER_CAP = 200; // số domain backorder tối đa mỗi lần chạy (tránh ngập Apify)

type RdapRow = { domain: string; status: string; dropEta: string | null };
type WaybackRow = { targetDomain: string; snapshotCount: number | null; hasBetting: boolean; hasAdult: boolean; errorReason: string | null };
type WaybackRun = { runId: string; status: string; targets: string[] };
type Price = { register: number | null; backorder: number | null; deposit: number | null };
// Trạng thái job gate (server-side) — khớp GET /api/picker/gate/status.
type GateJobStatus = {
  id: string; status: string; total: number; checked: number; available: number;
  backorder: number; registered: number; errored: number; cached: number;
  result: { available: string[]; premium: string[]; backorder: { domain: string; dropEta: string | null }[]; error: string[] };
  errorMsg: string | null; createdAt: string; updatedAt: string;
};

function parseDomains(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of text.split(/[\s,;]+/)) {
    const d = tok.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(d) && !seen.has(d)) { seen.add(d); out.push(d); }
  }
  return out;
}
const tldOf = (d: string) => d.split(".").pop() ?? "";
const DOMAIN_RE = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/;

// Watchlist entry (shape khớp /api/picker/watchlist). Định nghĩa local để không kéo
// lib server (supabase) vào bundle client.
interface WLEntry { domain: string; rating: string | null; category: string | null; detail: string | null; note: string | null; addedAt: string }

// Trích ref { domain, dr } từ chuỗi detail (ref-summary). KHÔNG dùng marker "DR>90:N"
// của N8N vì marker đếm cả ref spam bị blacklist — để đếm ref SẠCH phải quét ref list
// thật rồi lọc blacklist ở component (đồng bộ ĐK1 với Kho/Backlink DB).
function parseDetailRefs(detail: string | null | undefined): { domain: string; dr: number }[] {
  if (!detail) return [];
  const body = detail.includes("|") ? detail.slice(detail.indexOf("|") + 1) : detail;
  const out: { domain: string; dr: number }[] = [];
  for (const part of body.split(/[;\n]+/)) {
    const m = part.match(/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})\s*\(\s*DR\s*(\d+)/i);
    if (m) out.push({ domain: m[1].toLowerCase(), dr: Number(m[2]) });
  }
  return out;
}

// Kênh backorder Gname (Channel 2 = $26) — giá + deposit + TLD hỗ trợ.
type BoChannel = { price: number; deposit: number; tlds: string[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Có mua được không + giá, theo trạng thái Gname:
//   available  → đăng ký (giá register)   registered → backorder Channel 2 ($26)
function priceOf(
  status: string | undefined,
  tld: string,
  pricing: Record<string, Price>,
  bo: BoChannel | null,
): { acquirable: boolean; price: number | null; mode: "register" | "backorder" | "none" } {
  // available → đăng ký ngay (giá register).
  if (status === "available") {
    const reg = pricing[tld]?.register;
    return reg != null ? { acquirable: true, price: reg, mode: "register" } : { acquirable: false, price: null, mode: "none" };
  }
  // "registered/reserved" = đã có chủ → KHÔNG mua được (loại). Backorder LÀ KHÁC:
  // chỉ domain ĐANG RỚT (status "backorder") mới đặt được qua Channel 2 ($26).
  if (status === "backorder" && bo && bo.tlds.includes(tld)) {
    return { acquirable: true, price: bo.price, mode: "backorder" };
  }
  return { acquirable: false, price: null, mode: "none" };
}

function extractFromFileText(text: string): string[] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  if (firstLine.includes(",") || firstLine.includes(";") || firstLine.includes("\t")) {
    try {
      const rows = parseCsv(text);
      if (rows.length >= 2) {
        const header = rows[0].map((h) => h.trim().toLowerCase());
        let col = header.findIndex((h) => h === "name" || h === "domain");
        if (col < 0) {
          const sample = rows.slice(1, 300);
          const counts = rows[0].map((_, i) => sample.filter((r) => DOMAIN_RE.test((r[i] ?? "").trim().toLowerCase())).length);
          col = counts.indexOf(Math.max(...counts));
        }
        if (col >= 0) {
          const seen = new Set<string>(); const out: string[] = [];
          for (let r = 1; r < rows.length; r++) {
            const d = (rows[r][col] ?? "").trim().toLowerCase();
            if (DOMAIN_RE.test(d) && !seen.has(d)) { seen.add(d); out.push(d); }
          }
          if (out.length) return out;
        }
      }
    } catch { /* fall through */ }
  }
  return parseDomains(text);
}

function Stat({ l, v, c }: { l: string; v: number; c?: string }) {
  return (
    <div className="rounded-lg border px-3 py-2"><p className="text-[11px] text-muted-foreground uppercase">{l}</p><p className={cn("text-xl font-bold", c)}>{v}</p></div>
  );
}

export default function DomainPickerPage() {
  const [step, setStep] = useState<Step>(1);
  const [done, setDone] = useState<Set<Step>>(new Set());
  const [running, setRunning] = useState(false);

  const [pasteText, setPasteText] = useState("");
  const [raw, setRaw] = useState<string[]>([]);
  const [b2, setB2] = useState<{ bought: string[]; flagged: string[]; nosnap: string[]; checked: string[] }>({ bought: [], flagged: [], nosnap: [], checked: [] });
  const [afterExclude, setAfterExclude] = useState<string[]>([]); // domain MỚI
  const [gated, setGated] = useState<string[]>([]);               // mua được + giá ≤ $26
  const fileRef = useRef<HTMLInputElement>(null);

  const [owned, setOwned] = useState<Set<string>>(new Set());
  // Ref Domain Blacklist (user) — để lọc ref spam khi tính ĐK1 (đồng bộ Kho/Backlink DB).
  const [blacklistSet, setBlacklistSet] = useState<Set<string>>(new Set());
  useEffect(() => {
    fetch("/api/ref-blacklist").then((r) => r.json()).then((d) => {
      setBlacklistSet(new Set((Array.isArray(d) ? d : []).map((e: { domain?: string }) => (e.domain ?? "").toLowerCase())));
    }).catch(() => {});
  }, []);
  const [excluded, setExcluded] = useState<Set<string>>(new Set()); // domain đã bấm "Loại trừ" ở Bước 6
  const [wbFlagged, setWbFlagged] = useState<Set<string>>(new Set());
  const [wbNoSnap, setWbNoSnap] = useState<Set<string>>(new Set());
  const [wbChecked, setWbChecked] = useState<Set<string>>(new Set());
  const [pricing, setPricing] = useState<Record<string, Price>>({});
  const [boChannel, setBoChannel] = useState<BoChannel | null>(null);
  const [gateSplit, setGateSplit] = useState({ avail: 0, boTotal: 0, boUsed: 0 });
  const [gatingDone, setGatingDone] = useState(false); // đã check Gname + gate HẾT chunk chưa (cuốn chiếu)
  // Tiến độ gate job (server-side): đã check N/total + phân loại. null = chưa chạy.
  const [gateProgress, setGateProgress] = useState<{ checked: number; total: number; available: number; backorder: number; registered: number; errored: number; cached: number } | null>(null);
  const [gateErrors, setGateErrors] = useState<string[]>([]); // domain check Gname lỗi → cho "Chạy lại domain lỗi"

  const [rdap, setRdap] = useState<Record<string, RdapRow>>({});
  const [wbResults, setWbResults] = useState<WaybackRow[]>([]);
  const [wbRuns, setWbRuns] = useState<WaybackRun[]>([]);
  const [wbStarted, setWbStarted] = useState(false);

  const [webhookStatus, setWebhookStatus] = useState<"idle" | "sending" | "ok" | "error">("idle");
  const [webhookMsg, setWebhookMsg] = useState("");
  const sentWbRef = useRef<Set<string>>(new Set()); // domain đã gửi DFS (cuốn chiếu — không gửi lại)
  const pollRef = useRef(0);

  // Bước 6 — Đáng mua
  const [ratings, setRatings] = useState<Record<string, string | null>>({});
  const [details, setDetails] = useState<Record<string, string | null>>({}); // ref-summary (DK1/DK2) từ rating engine
  // Ref thật (bảng ahrefs_results) trả về từ "Khôi phục từ DB". Rating mới ghi `detail` dạng
  // văn xuôi (không còn "domain (DR NN)") → parse detail ra 0 ref → ưu tiên map này.
  const [dbRefs, setDbRefs] = useState<Record<string, { domain: string; dr: number }[]>>({});
  const [categories, setCategories] = useState<Record<string, string | null>>({}); // phân loại (giống Kho Domain)
  const [loadingRatings, setLoadingRatings] = useState(false);
  const [selectedBuy, setSelectedBuy] = useState<Set<string>>(new Set());
  const [buying, setBuying] = useState(false);
  const gnameAcc = useGnameAccount();
  const [buyNote, setBuyNote] = useState<{ ok: boolean; msg: string } | null>(null);
  const [filterBuyRating, setFilterBuyRating] = useState<"all" | "tot" | "tb">("all");
  const [filterBuyDk, setFilterBuyDk] = useState<"all" | "dk1" | "dk2">("all");
  const [filterBuyMode, setFilterBuyMode] = useState<"all" | "register" | "backorder">("all"); // Mua ngay / Backorder
  const [filterBuyHist, setFilterBuyHist] = useState<"all" | "clean" | "unknown">("all"); // lịch sử Wayback
  const [sortBuyDr, setSortBuyDr] = useState<"none" | "desc" | "asc">("none");
  // Watchlist — domain "xem xét mua sau"
  const [watchlist, setWatchlist] = useState<WLEntry[]>([]);
  const [watchlistOpen, setWatchlistOpen] = useState(false);
  const [wlBusy, setWlBusy] = useState(false);
  const [uploadingResult, setUploadingResult] = useState(false);
  const [pollExhausted, setPollExhausted] = useState(false);
  const resultFileRef = useRef<HTMLInputElement>(null);

  const [toasts, setToasts] = useState<{ id: number; msg: string; err: boolean }[]>([]);
  const tid = useRef(0);
  const toast = useCallback((msg: string, err = false) => {
    const id = ++tid.current;
    setToasts((p) => [...p, { id, msg, err }]);
    setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 4000);
  }, []);

  // ── Load giá + Kho + Wayback-checked (1 lần) ──
  useEffect(() => {
    fetch("/api/gname/pricing").then((r) => r.json()).then((d) => {
      const m: Record<string, Price> = {};
      for (const p of d.pricing ?? []) m[String(p.tld).toLowerCase()] = { register: p.register, backorder: p.backorder, deposit: p.deposit };
      setPricing(m);
    }).catch(() => {});
    // Kênh backorder (Channel 2) — cần ngay từ đầu: "Khôi phục từ DB" không chạy pipeline,
    // thiếu boChannel thì domain BO hiện giá "—" và nút Backorder bị khoá.
    fetch("/api/gname/channels").then((r) => r.json()).then((ch) => {
      const c2 = (ch.channels ?? []).find((c: { channel_name: string }) => c.channel_name === "Channel 2");
      if (c2) setBoChannel({ price: c2.price, deposit: c2.deposit, tlds: c2.tlds });
    }).catch(() => {});
    fetch("/api/inventory").then((r) => r.json()).then((d) => {
      setOwned(new Set((Array.isArray(d) ? d : []).map((e: { domain: string }) => String(e.domain).toLowerCase())));
    }).catch(() => {});
    fetch("/api/wayback/checked").then((r) => r.json()).then((d) => {
      const fl = new Set<string>(), ns = new Set<string>(), ch = new Set<string>();
      for (const c of d.checked ?? []) { const dm = String(c.domain).toLowerCase(); ch.add(dm); if (c.flagged) fl.add(dm); else if (c.noSnapshot) ns.add(dm); }
      setWbFlagged(fl); setWbNoSnap(ns); setWbChecked(ch);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    let payload: { domains?: unknown; ts?: number } | null = null;
    try { payload = JSON.parse(localStorage.getItem("dompicker.transfer") || "null"); } catch { /* ignore */ }
    try { localStorage.removeItem("dompicker.transfer"); } catch { /* ignore */ }
    if (!payload || !Array.isArray(payload.domains) || (payload.ts && Date.now() - payload.ts > 10 * 60_000)) return;
    // Đọc localStorage SAU khi mount là cố ý: trang render sẵn trên server (không có
    // localStorage), đọc lúc khởi tạo state sẽ lệch nội dung server/client khi hydrate.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPasteText((payload.domains as string[]).join("\n"));
  }, []);

  const onFile = (f: File | null) => {
    if (!f) return;
    f.text().then((t) => {
      const doms = extractFromFileText(t);
      if (!doms.length) { toast("File không có domain hợp lệ", true); return; }
      setPasteText((p) => (p.trim() ? p.trim() + "\n" : "") + doms.join("\n"));
      toast(`✅ Đọc ${doms.length} domain từ file`);
    });
  };

  // ── Gname check (mua được?): trả về map (không dựa state để tránh stale) ──
  const loadWb = useCallback(async () => {
    try {
      const [r1, r2] = await Promise.all([fetch("/api/wayback/results"), fetch("/api/wayback/runs")]);
      setWbResults((await r1.json()).rows ?? []);
      setWbRuns((await r2.json()).runs ?? []);
    } catch { /* ignore */ }
  }, []);
  const startWayback = useCallback(async (targets: string[]) => {
    if (!targets.length) return;
    // Apify tài khoản giới hạn 32 CONCURRENT run → tạo >32 là bị TỪ CHỐI (không phải
    // xếp hàng). Quét SÂU (maxSnapshots cao) → batch phải NHỎ để 1 run không timeout.
    // WAYBACK_BATCH + THROTTLE (chỉ tạo khi run đang chạy < 30) + RETRY. Domain nào vẫn lỗi
    // → reconciler nền tự gửi lại (không mất domain âm thầm).
    const BATCH = WAYBACK_BATCH, CAP = 30;
    const batches: string[][] = [];
    for (let i = 0; i < targets.length; i += BATCH) batches.push(targets.slice(i, i + BATCH));
    const getActive = async (): Promise<number> => {
      try { return (await (await fetch("/api/wayback/active")).json()).active ?? 0; } catch { return 0; }
    };
    let failedDomains = 0, drLow = 0, drUnknown = 0, minDr = 5;
    for (const batch of batches) {
      // throttle: chờ Apify còn slot (Apify tự nhả khi run xong)
      for (let w = 0; w < 120 && (await getActive()) >= CAP; w++) await sleep(10000);
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        try {
          const r = await fetch("/api/wayback/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targets: batch }) });
          ok = r.ok;
          if (ok) {
            const sk = (await r.json().catch(() => ({}))).skipped as { drLow?: string[]; drUnknown?: string[]; minDr?: number } | undefined;
            drLow += sk?.drLow?.length ?? 0; drUnknown += sk?.drUnknown?.length ?? 0; if (sk?.minDr) minDr = sk.minDr;
          }
        } catch { /* retry */ }
        if (!ok) await sleep(1500 * (attempt + 1));
      }
      if (!ok) failedDomains += batch.length;
    }
    if (failedDomains) toast(`⚠️ ${failedDomains} domain chưa tạo được Wayback run — bấm "Chạy lại" hoặc chờ rồi thử lại`, true);
    if (drLow) toast(`Bỏ ${drLow} domain DR < ${minDr} (Ahrefs) — không quét Wayback`);
    if (drUnknown) toast(`⚠️ ${drUnknown} domain chưa lấy được DR từ Ahrefs — pipeline nền sẽ thử lại`, true);
    await loadWb();
  }, [loadWb, toast]);
  // Thu gom Wayback: POST /api/wayback/sweep poll+ingest HẾT run pending (không giới
  // hạn 20), trả stillPending. Sau đó loadWb refresh results → effect cuốn chiếu gửi
  // clean qua DFS. Trả về số run còn pending (-1 nếu lỗi mạng).
  const sweepWb = useCallback(async (): Promise<number> => {
    try {
      const r = await fetch("/api/wayback/sweep", { method: "POST" });
      const d = await r.json();
      await loadWb();
      return typeof d.stillPending === "number" ? d.stillPending : -1;
    } catch { return -1; }
  }, [loadWb]);
  // Sweep mỗi 12s ở step 4–6 (KHÔNG dừng khi rời step 4 như bug cũ). Ngừng khi 2 lần
  // liên tiếp hết run pending (chịu được việc gate cuốn chiếu thêm run mới sau đó).
  useEffect(() => {
    if (step < 4 || step > 6 || !wbStarted) return;
    let cancelled = false, zeros = 0;
    const loop = async () => {
      while (!cancelled) {
        const pending = await sweepWb();
        if (pending === 0) { if (++zeros >= 2) break; } else zeros = 0;
        await sleep(12000);
      }
    };
    loop();
    return () => { cancelled = true; };
  }, [step, wbStarted, sweepWb]);

  const wbByDomain = useMemo(() => { const m = new Map<string, WaybackRow>(); for (const r of wbResults) m.set(r.targetDomain, r); return m; }, [wbResults]);
  const inFlightWb = useMemo(() => { const s = new Set<string>(); for (const r of wbRuns) if (r.status === "READY" || r.status === "RUNNING") for (const d of r.targets) s.add(d); return s; }, [wbRuns]);
  const cleanDomains = useMemo(() => gated.filter((d) => { const wb = wbByDomain.get(d); return !!wb && !wb.hasBetting && !wb.hasAdult && (wb.snapshotCount ?? 0) > 0; }), [gated, wbByDomain]);
  // Ref SẠCH (đã lọc blacklist) cho mỗi domain — nguồn duy nhất cho ĐK1 + cột Ref.
  const cleanRefsByDomain = useMemo(() => {
    const m = new Map<string, { domain: string; dr: number }[]>();
    for (const d of new Set([...Object.keys(details), ...Object.keys(dbRefs)])) {
      const base = dbRefs[d]?.length ? dbRefs[d] : parseDetailRefs(details[d]);
      m.set(d, base.filter((r) => !blacklistSet.has(r.domain)).sort((a, b) => b.dr - a.dr));
    }
    return m;
  }, [details, dbRefs, blacklistSet]);
  // Phân hạng ref SẠCH: ĐK1 = có ref DR≥90 (mua được ngay); ĐK2 = ref mạnh nhất DR 70–89
  // (cần kiểm traffic ≥1M trước khi mua); null = 0 ref sạch DR≥70 (rating dựa ref spam → loại).
  const dkTier = useCallback((d: string): "DK1" | "DK2" | null => {
    const refs = cleanRefsByDomain.get(d) ?? [];
    if (refs.some((r) => r.dr >= 90)) return "DK1";
    if (refs.some((r) => r.dr >= 70)) return "DK2";
    return null;
  }, [cleanRefsByDomain]);
  // Bước 6: giữ domain Tốt/Trung bình VÀ có ≥1 ref SẠCH DR≥70 (ĐK1 hoặc ĐK2).
  const buyList = useMemo(() => {
    // Yêu cầu ≥1 ref SẠCH DR≥70 — KỂ CẢ domain TỐT: rating có thể sai (AI đếm free-host
    // spam là mạnh); 0 ref sạch DR≥70 thì KHÔNG cho vào đáng-mua (case vrtulex/reflectz).
    const isGood = (d: string) => {
      const r = ratings[d] ?? "";
      if (!r.includes("TỐT") && !r.includes("TRUNG BÌNH")) return false;
      return dkTier(d) !== null;
    };
    const base = cleanDomains.length ? cleanDomains : Object.keys(ratings);
    return base.filter((d) => isGood(d) && !owned.has(d) && !excluded.has(d));   // ẩn đã mua + đã loại trừ
  }, [cleanDomains, ratings, dkTier, owned, excluded]);
  // DR (Ahrefs) của chính domain đáng mua — /api/domain-dr đọc cache domain_dr, thiếu mới gọi Ahrefs.
  const [buyDr, setBuyDr] = useState<Record<string, number | null>>({});
  const buyDrKey = buyList.filter((d) => !(d in buyDr)).sort().join(",");
  useEffect(() => {
    if (step !== 6 || !buyDrKey) return;
    const domains = buyDrKey.split(",");
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/domain-dr", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains }) });
        const data = await res.json();
        if (cancelled) return;
        const got = (data.dr ?? {}) as Record<string, number | null>;
        setBuyDr((p) => { const m = { ...p }; for (const d of domains) m[d] = got[d] ?? null; return m; });
      } catch { /* giữ "…" — lần sau thử lại */ }
    })();
    return () => { cancelled = true; };
  }, [step, buyDrKey]);
  // Lịch sử Wayback có đủ căn cứ gọi là sạch không ("chưa rõ" = có bản lưu đáng ngờ hoặc chưa đọc được).
  const [verdicts, setVerdicts] = useState<Record<string, { status: "clean" | "bad" | "unknown"; reasons: string[]; notes?: string[] }>>({});
  const verdictKey = buyList.filter((d) => !(d in verdicts)).sort().join(",");
  useEffect(() => {
    if (step !== 6 || !verdictKey) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/wayback/verdict", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains: verdictKey.split(",") }) });
        const data = await res.json();
        if (!cancelled && res.ok) setVerdicts((p) => ({ ...p, ...data.verdicts }));
      } catch { /* giữ "…" */ }
    })();
    return () => { cancelled = true; };
  }, [step, verdictKey]);
  // Bảng Bước 6 lọc theo Rating (buyList chỉ có TỐT/TB).
  const displayBuyList = useMemo(() => {
    const list = buyList.filter((d) => {
      if (filterBuyRating !== "all") {
        const r = ratings[d] ?? "";
        if (filterBuyRating === "tot" ? !r.includes("TỐT") : !r.includes("TRUNG BÌNH")) return false;
      }
      if (filterBuyDk !== "all") {
        const t = dkTier(d);
        if (filterBuyDk === "dk1" ? t !== "DK1" : t !== "DK2") return false;
      }
      if (filterBuyMode !== "all" && priceOf(rdap[d]?.status, tldOf(d), pricing, boChannel).mode !== filterBuyMode) return false;
      if (filterBuyHist !== "all" && (verdicts[d]?.status === "clean" ? "clean" : "unknown") !== filterBuyHist) return false;
      return true;
    });
    if (sortBuyDr === "none") return list;
    // DR chưa có (null/đang lấy) luôn xuống cuối, bất kể chiều sort.
    const val = (d: string) => buyDr[d] ?? null;
    return [...list].sort((a, b) => {
      const va = val(a), vb = val(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return sortBuyDr === "desc" ? vb - va : va - vb;
    });
  }, [buyList, filterBuyRating, filterBuyDk, filterBuyMode, filterBuyHist, verdicts, sortBuyDr, buyDr, rdap, pricing, boChannel, ratings, dkTier]);
  // Bảng trạng thái (step ≥ 3): ẩn domain Gname trả "registered" (đã đăng ký /
  // reserved — không mua được) khỏi view. Vẫn giữ available/backorder/premium,
  // domain đang check (status chưa có) và domain lỗi để còn theo dõi.
  // Chỉ hiện domain ĐÃ phân loại & mua được/đáng chú ý (available/backorder/premium/error).
  // Ẩn "registered" (đã đăng ký) lẫn domain chưa check xong (gate 6000+ domain → tránh
  // hàng nghìn dòng "…"). Tiến độ tổng xem ở thanh "Tiến trình gate".
  const tableRows = useMemo(
    () => afterExclude.filter((d) => { const s = rdap[d]?.status; return !!s && s !== "registered"; }),
    [afterExclude, rdap],
  );
  // Đã gửi chấm rating nhưng CHƯA có rating về (phần dư chấm nền) → số domain còn đang chờ.
  const dfsPending = useMemo(
    () => cleanDomains.filter((d) => !(d in ratings)).length,
    [cleanDomains, ratings],
  );
  const wbStats = useMemo(() => {
    let clean = 0, flagged = 0, nosnap = 0, pending = 0;
    for (const d of gated) {
      const wb = wbByDomain.get(d);
      if (!wb) { pending++; continue; }
      if (wb.hasBetting || wb.hasAdult) flagged++;
      else if ((wb.snapshotCount ?? 0) === 0) nosnap++;
      else clean++;
    }
    return { clean, flagged, nosnap, pending };
  }, [gated, wbByDomain]);

  const sendWebhook = useCallback(async (domains: string[]) => {
    setWebhookStatus("sending");
    try {
      const res = await fetch("/api/picker/dataforseo", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains }) });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error);
      setWebhookStatus("ok"); const msg = `Đã chấm rating ${d.sent} domain${d.queued ? ` · ${d.queued} domain xếp hàng chấm nền` : ""}`; setWebhookMsg(msg); toast(`✅ ${msg}`);
      setDone((p) => new Set(p).add(5)); setStep(6); // auto sang Bước 6 → tự poll kết quả
    } catch (e) {
      setWebhookStatus("error"); setWebhookMsg(e instanceof Error ? e.message : "Lỗi");
      toast(`⚠️ Chấm rating lỗi: ${e instanceof Error ? e.message : "lỗi"}`, true);
    }
  }, [toast]);

  // ── Bước 6: lấy rating (rating engine ghi vào target_assessment) ──
  const loadRatings = useCallback(async (domains: string[]) => {
    if (!domains.length) return;
    setLoadingRatings(true);
    try {
      const res = await fetch("/api/picker/ratings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains }) });
      const d = await res.json();
      setRatings((prev) => {
        const m = { ...prev };
        for (const a of d.assessments ?? []) m[String(a.domain).toLowerCase()] = a.rating;
        return m;
      });
      setDetails((prev) => {
        const m = { ...prev };
        for (const a of d.assessments ?? []) m[String(a.domain).toLowerCase()] = a.detail ?? null;
        return m;
      });
      setCategories((prev) => {
        const m = { ...prev };
        for (const a of d.assessments ?? []) m[String(a.domain).toLowerCase()] = a.category ?? null;
        return m;
      });
    } catch { /* ignore */ } finally { setLoadingRatings(false); }
  }, []);

  // Bỏ đánh dấu "đã check" (xóa rating/ref) cho danh sách domain → re-checkable (dùng khi dev).
  const uncheckDomains = useCallback(async (domains: string[]) => {
    if (!domains.length) return;
    if (!confirm(`Bỏ đánh dấu "đã check" cho ${domains.length} domain (xóa rating/ref để chạy lại)?`)) return;
    try {
      const res = await fetch("/api/picker/uncheck", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains }) });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error);
      toast(`✅ Bỏ đánh dấu ${d.cleared} domain — chạy lại để re-check`);
    } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "lỗi"}`, true); }
  }, [toast]);

  // Upload file kết quả Ahrefs/DataForSEO (có cột rating) → ghi target_assessment → lọc Tốt/TB.
  const uploadResult = useCallback((f: File | null) => {
    if (!f) return;
    f.text().then(async (text) => {
      let parsed: ReturnType<typeof parseUnifiedCsv> = [];
      try { parsed = parseUnifiedCsv(text); } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "parse lỗi"}`, true); return; }
      if (!parsed.length) { toast("File không có dữ liệu (cần cột target_domain + rating)", true); return; }
      const assessments = parsed.filter((u) => u.rating || u.category || u.detail)
        .map((u) => ({ targetDomain: u.targetDomain, rating: u.rating || null, category: u.category || null, detail: u.detail || null, excludedAt: null }));
      const rows: { targetDomain: string; refDomain: string; domainRating: number }[] = [];
      for (const u of parsed) for (const r of u.refs) rows.push({ targetDomain: u.targetDomain, refDomain: r.domain, domainRating: r.dr });
      setUploadingResult(true);
      try {
        const CHUNK = 3000;
        const chunks: (typeof rows)[] = [];
        for (let i = 0; i < rows.length; i += CHUNK) chunks.push(rows.slice(i, i + CHUNK));
        if (!chunks.length) chunks.push([]);
        for (let i = 0; i < chunks.length; i++) {
          const res = await fetch("/api/ahrefs-results/db/add", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows: chunks[i], assessments: i === 0 ? assessments : [] }) });
          if (!res.ok) throw new Error((await res.json()).error ?? "upload lỗi");
        }
        // cập nhật rating cục bộ ngay (không cần chờ loadRatings)
        setRatings((prev) => { const m = { ...prev }; for (const u of parsed) m[u.targetDomain] = u.rating || null; return m; });
        const goods = parsed.filter((u) => (u.rating || "").includes("TỐT") || (u.rating || "").includes("TRUNG BÌNH")).length;
        toast(`✅ Upload ${assessments.length} rating (${goods} Tốt/TB) · ${rows.length} ref`);
      } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "lỗi upload"}`, true); }
      finally { setUploadingResult(false); }
    });
  }, [toast]);

  const buyDomains = useCallback(async (domains: string[]) => {
    if (!domains.length) return;
    const modeOf = (d: string) => priceOf(rdap[d]?.status, tldOf(d), pricing, boChannel).mode === "backorder" ? "backorder" as const : "register" as const;
    const nBo = domains.filter((d) => modeOf(d) === "backorder").length;
    if (!confirm(`⚡ MUA THẬT ${domains.length} domain qua Gname${gnameAcc.label ? ` [${gnameAcc.label}]` : ""} (${domains.length - nBo} đăng ký + ${nBo} backorder)? Tiền/deposit sẽ bị trừ từ số dư tài khoản Gname này.`)) return;
    setBuying(true); setBuyNote(null);
    try {
      const meta: Record<string, { rating: string | null; mode: "register" | "backorder" }> = {};
      for (const d of domains) meta[d] = { rating: ratings[d] ?? null, mode: modeOf(d) };
      const res = await fetch("/api/gname/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains, meta, accountId: gnameAcc.accountId }) });
      const text = await res.text();
      let data: { error?: string; results?: { domain: string; ok: boolean; msg: string }[]; totalCharged?: number };
      try { data = JSON.parse(text); } catch {
        // Trang lỗi HTML (Cloudflare/tunnel mất kết nối, timeout) — không biết đơn đã tới Gname chưa.
        throw new Error(`Mất kết nối tới máy chủ (HTTP ${res.status}) — có thể tunnel đang khởi động lại. Kiểm tra Kho Domain xem đã mua chưa rồi mới bấm lại.`);
      }
      if (!res.ok) throw new Error(data.error);
      const results: { domain: string; ok: boolean; msg: string }[] = data.results ?? [];
      const okList = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      const insufficient = failed.some((r) => /insufficient|balance|not enough|不足|余额/i.test(r.msg || ""));
      if (okList.length) toast(`✅ Mua ${okList.length} domain · tổng $${(data.totalCharged ?? 0).toFixed(2)} · đã lưu Kho`);
      if (insufficient) setBuyNote({ ok: false, msg: `⚠️ KHÔNG ĐỦ TIỀN trong tài khoản Gname — nạp thêm rồi mua lại (${failed.length} domain chưa mua).` });
      else if (failed.length) setBuyNote({ ok: false, msg: `${failed.length} domain lỗi: ${(failed[0].msg || "").slice(0, 90)}` });
      else setBuyNote({ ok: true, msg: `Đã mua hết ${okList.length} domain, lưu vào Kho.` });
      setSelectedBuy(new Set());
      setOwned((prev) => { const n = new Set(prev); for (const r of okList) n.add(r.domain); return n; });
    } catch (e) {
      setBuyNote({ ok: false, msg: e instanceof Error ? e.message : "Lỗi mua" });
    } finally { setBuying(false); }
  }, [ratings, rdap, pricing, boChannel, toast, gnameAcc.accountId, gnameAcc.label]);

  // Loại trừ thủ công domain đã chọn ở Bước 6 → đánh dấu excluded (target_assessment)
  // để biến mất khỏi danh sách + không quay lại ở lần chạy pipeline sau.
  const excludeDomains = useCallback(async (domains: string[]) => {
    if (!domains.length) return;
    if (!confirm(`Loại trừ ${domains.length} domain khỏi danh sách đáng mua?`)) return;
    try {
      const res = await fetch("/api/ahrefs-results/db/exclude", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targets: domains }) });
      if (!res.ok) throw new Error((await res.json()).error ?? "lỗi");
      setExcluded((prev) => { const n = new Set(prev); for (const d of domains) n.add(d); return n; });
      setSelectedBuy(new Set());
      toast(`✅ Đã loại trừ ${domains.length} domain`);
    } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "lỗi loại trừ"}`, true); }
  }, [toast]);

  // ── CUỐN CHIẾU: actor Wayback nào xong trước → gửi clean của actor đó qua DFS NGAY ──
  // (không chờ tất cả actor). Mỗi vòng poll (~10s) gom domain clean MỚI rồi gửi 1 lô.
  useEffect(() => {
    if (step < 4 || step > 6 || !wbStarted || !gated.length) return;
    const newClean = gated.filter((d) => {
      if (sentWbRef.current.has(d)) return false;
      const wb = wbByDomain.get(d);
      return !!wb && !wb.hasBetting && !wb.hasAdult && (wb.snapshotCount ?? 0) > 0;
    });
    if (newClean.length) {
      newClean.forEach((d) => sentWbRef.current.add(d));
      // Effect này phản ứng với kết quả Wayback đổ về qua poll để chuyển bước + gửi lô DFS.
      // Dời vào handler poll = viết lại luồng pipeline → giữ nguyên, chỉ tắt luật ở đây.
      setDone((p) => new Set(p).add(4));
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (step === 4) setStep(5);
      sendWebhook(newClean); // sendWebhook tự sang Bước 6 (poll rating). Gọi nhiều lần = gửi nhiều lô.
    }
  }, [step, wbStarted, gated, wbByDomain, sendWebhook]);

  // ── Wayback xong HẾT mà 0 clean nào → sang Bước 6 (hiện "0 đáng mua") + báo ──
  useEffect(() => {
    if (step < 4 || step >= 6 || !wbStarted || !gatingDone || !gated.length || sentWbRef.current.size > 0) return;
    const running = gated.some((d) => inFlightWb.has(d) && !wbByDomain.has(d));
    const engaged = gated.some((d) => wbByDomain.has(d) || inFlightWb.has(d));
    // Cùng lý do với effect trên: chuyển bước khi Wayback xong hết (dữ liệu từ poll).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!running && engaged) { setDone((p) => new Set(p).add(4).add(5)); setStep(6); setWebhookStatus("idle"); toast("Không có domain Clean để gửi", true); }
  }, [step, wbStarted, gatingDone, gated, wbByDomain, inFlightWb, toast]);

  // ── Bước 6 AUTO-POLL: phần chấm nền xong ghi rating → tự lấy (mỗi 15s, tối đa ~10 phút) ──
  useEffect(() => {
    if (step !== 6 || !cleanDomains.length) return;
    pollRef.current = 0;
    // Bắt đầu một vòng poll rating mới → xoá cờ "hết lượt poll" của vòng trước. Bước 6 được
    // vào từ nhiều nơi trong luồng pipeline nên reset tại đây là gọn nhất.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPollExhausted(false);
    loadRatings(cleanDomains);
    const id = setInterval(() => {
      pollRef.current += 1;
      if (pollRef.current >= 40) { clearInterval(id); setPollExhausted(true); return; }
      loadRatings(cleanDomains);
    }, 15000);
    return () => clearInterval(id);
  }, [step, cleanDomains, loadRatings]);

  // ── Nhận ĐỦ rating → toast 1 lần cho mỗi lô (reset khi có lô mới/chờ tiếp) ──
  const dfsDoneRef = useRef(false);
  useEffect(() => {
    if (!cleanDomains.length) { dfsDoneRef.current = false; return; }
    const pending = cleanDomains.filter((d) => !(d in ratings)).length;
    if (pending > 0) { dfsDoneRef.current = false; return; }   // còn chờ → cho phép báo lại khi xong
    if (!dfsDoneRef.current) {
      dfsDoneRef.current = true;
      toast(`✅ Đã nhận đủ kết quả rating (${cleanDomains.length} domain)`);
    }
  }, [cleanDomains, ratings, toast]);

  // ── GATE (Bước 3) chạy NỀN server-side ──
  // Tạo job check Gname trên VPS rồi POLL tiến độ. Domain "mua được & giá ≤ $26"
  // xuất hiện tới đâu → gửi Wayback tới đó (cuốn chiếu). Không phụ thuộc tab mở /
  // proxy timeout. Trả { gated, done, boTotal, boUsed, errored }.
  const runGateJob = useCallback(async (
    fresh: string[],
    pr: Record<string, Price>,
    bo: BoChannel | null,
  ): Promise<{ gated: string[]; done: boolean; boTotal: number; boUsed: number; errored: number }> => {
    setGateProgress({ checked: 0, total: fresh.length, available: 0, backorder: 0, registered: 0, errored: 0, cached: 0 });
    setGateErrors([]);
    let jobId = "";
    try {
      const r = await fetch("/api/picker/gate/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains: fresh }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      jobId = d.jobId;
    } catch (e) {
      toast(`❌ Không tạo được job gate: ${e instanceof Error ? e.message : "lỗi"}`, true);
      return { gated: [], done: false, boTotal: 0, boUsed: 0, errored: 0 };
    }

    // lọc theo giá ≤ $26 (job chỉ phân loại status; giá do priceOf quyết định)
    const eligible = (d: string, status: "available" | "backorder") => {
      const info = priceOf(status, tldOf(d), pr, bo);
      return info.acquirable && info.price != null && info.price <= MAX_PRICE;
    };

    const sentAvail = new Set<string>();
    const gatedAcc: string[] = [];
    let enteredWb = false;
    const enterWb = () => { if (!enteredWb) { enteredWb = true; setWbStarted(true); setStep(4); setDone((p) => new Set(p).add(3)); } };

    let lastUpdatedAt = "", stalled = 0, slowNotified = false;
    for (;;) {
      await sleep(2500);
      let job: GateJobStatus;
      try {
        const r = await fetch(`/api/picker/gate/status?jobId=${jobId}`);
        job = await r.json();
        if (!r.ok) throw new Error((job as unknown as { error?: string }).error);
      } catch { continue; }   // lỗi mạng tạm → poll lại

      setGateProgress({ checked: job.checked, total: job.total, available: job.available, backorder: job.backorder, registered: job.registered, errored: job.errored, cached: job.cached });

      // set rdap cho domain đáng chú ý (badge + priceStr + bảng)
      const patch: Record<string, RdapRow> = {};
      for (const d of job.result.available) patch[d] = { domain: d, status: "available", dropEta: null };
      for (const d of job.result.premium) patch[d] = { domain: d, status: "premium", dropEta: null };
      for (const b of job.result.backorder) patch[b.domain] = { domain: b.domain, status: "backorder", dropEta: b.dropEta };
      for (const d of job.result.error) patch[d] = { domain: d, status: "error", dropEta: null };
      if (Object.keys(patch).length) setRdap((prev) => ({ ...prev, ...patch }));

      // cuốn chiếu: available (giá ≤ $26) MỚI → gửi Wayback ngay
      const newAvail = job.result.available.filter((d) => eligible(d, "available") && !sentAvail.has(d));
      if (newAvail.length) {
        newAvail.forEach((d) => sentAvail.add(d));
        enterWb();
        gatedAcc.push(...newAvail);
        setGated((prev) => Array.from(new Set([...prev, ...newAvail])));   // APPEND (giữ gated cũ khi chạy lại lô lỗi)
        await startWayback(newAvail);
      }
      const boEligible = job.result.backorder.map((b) => b.domain).filter((d) => eligible(d, "backorder"));
      setGateSplit({ avail: sentAvail.size, boTotal: boEligible.length, boUsed: Math.min(boEligible.length, BACKORDER_CAP) });

      if (job.updatedAt === lastUpdatedAt) stalled++; else { stalled = 0; lastUpdatedAt = job.updatedAt; }

      if (job.status === "done") {
        const backAll = boEligible.slice(0, BACKORDER_CAP);
        if (backAll.length) { enterWb(); gatedAcc.push(...backAll); setGated((prev) => Array.from(new Set([...prev, ...backAll]))); await startWayback(backAll); }
        setGateErrors(job.result.error);
        return { gated: gatedAcc, done: true, boTotal: boEligible.length, boUsed: backAll.length, errored: job.result.error.length };
      }
      if (job.status === "error") {
        toast(`❌ Job gate lỗi: ${job.errorMsg ?? "unknown"}`, true);
        setGateErrors(job.result.error);
        return { gated: gatedAcc, done: false, boTotal: boEligible.length, boUsed: 0, errored: job.result.error.length };
      }
      // Gname rate-limit có thể làm tiến độ giật cục (60-90s không nhích) — KHÔNG bỏ
      // cuộc vì server vẫn chạy nền. Chỉ nhắc 1 lần khi chậm, và chỉ dừng nếu ĐỨNG
      // HẲN ~5 phút (server nhiều khả năng đã restart).
      if (stalled === 24 && !slowNotified) { slowNotified = true; toast("⏳ Gate đang chậm (Gname rate-limit) — vẫn chạy nền, cứ chờ…"); }
      if (stalled >= 120) {   // ~5 phút không nhích → server có thể restart
        toast("⚠️ Job gate đứng hẳn ~5 phút (server restart?) — chạy lại pipeline để tiếp tục.", true);
        return { gated: gatedAcc, done: false, boTotal: boEligible.length, boUsed: 0, errored: job.result.error.length };
      }
    }
  }, [startWayback, toast]);

  // ── ORCHESTRATOR ──
  const runPipeline = useCallback(async () => {
    const parsed = parseDomains(pasteText);
    if (!parsed.length) { toast("Không có domain hợp lệ", true); return; }
    setRunning(true); sentWbRef.current = new Set(); setWbStarted(false); setWebhookStatus("idle");
    setRaw(parsed); setRdap({}); setGated([]);

    // B2: lọc mới (bounded query DFS/Ahrefs)
    let seoSet = new Set<string>();
    try {
      const res = await fetch("/api/ahrefs-results/db/checked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains: parsed }) });
      seoSet = new Set(((await res.json()).targets ?? []).map((x: string) => String(x).toLowerCase()));
    } catch { /* ignore */ }
    const bought: string[] = [], flagged: string[] = [], nosnap: string[] = [], checked: string[] = [], fresh: string[] = [];
    for (const dm of parsed) {
      if (owned.has(dm)) bought.push(dm);
      else if (wbFlagged.has(dm)) flagged.push(dm);
      else if (wbNoSnap.has(dm)) nosnap.push(dm);
      else if (wbChecked.has(dm) || seoSet.has(dm)) checked.push(dm);
      else fresh.push(dm);
    }
    setB2({ bought, flagged, nosnap, checked }); setAfterExclude(fresh);
    setDone((p) => new Set(p).add(1).add(2));
    if (!fresh.length) { setStep(2); toast("Không có domain mới", true); setRunning(false); return; }

    // đảm bảo có bảng giá
    let pr = pricing;
    if (!Object.keys(pr).length) {
      try { const d = await (await fetch("/api/gname/pricing")).json(); pr = {}; for (const p of d.pricing ?? []) pr[String(p.tld).toLowerCase()] = { register: p.register, backorder: p.backorder, deposit: p.deposit }; setPricing(pr); } catch { /* ignore */ }
    }
    // đảm bảo có kênh backorder (Channel 2 = $26) cho domain registered
    let bo = boChannel;
    if (!bo) {
      try {
        const ch = await (await fetch("/api/gname/channels")).json();
        const c2 = (ch.channels ?? []).find((c: { channel_name: string }) => c.channel_name === "Channel 2");
        if (c2) { bo = { price: c2.price, deposit: c2.deposit, tlds: c2.tlds }; setBoChannel(bo); }
      } catch { /* ignore */ }
    }

    // B3-4: gate chạy NỀN server-side (runGateJob) — check Gname 6000+ domain không
    // phụ thuộc tab mở / proxy timeout. Domain "mua được & giá ≤ $26" xuất hiện tới
    // đâu → cuốn chiếu gửi Wayback tới đó.
    setStep(3); setGatingDone(false); sentWbRef.current = new Set();
    const g = await runGateJob(fresh, pr, bo);
    setDone((p) => new Set(p).add(3).add(4));
    setGatingDone(true);   // gate xong → effect được phép gửi DFS khi Wayback xong
    if (!g.gated.length) {
      setStep(3);
      toast(g.done ? "Không domain nào mua được & giá ≤ $26" : "Gate chưa xong — chạy lại để tiếp tục", true);
      setRunning(false);
      return;
    }
    if (g.done && g.boTotal > g.boUsed) toast(`Backorder: chạy ${g.boUsed}/${g.boTotal} (cap ${BACKORDER_CAP}/lần) — chạy lại để lấy tiếp`, false);
    if (g.done && g.errored > 0) toast(`⚠️ ${g.errored} domain check Gname lỗi — bấm "Chạy lại domain lỗi"`, false);
    setRunning(false); // Wayback chạy async → effect tự gửi webhook khi xong
  }, [pasteText, owned, wbFlagged, wbNoSnap, wbChecked, pricing, boChannel, runGateJob, toast]);

  // Chạy lại CHỈ các domain check Gname lỗi (timeout / rate-limit) — gom từ job trước.
  const retryGateErrors = useCallback(async () => {
    if (!gateErrors.length || running) return;
    const errs = [...gateErrors];
    setRunning(true);
    try {
      const g = await runGateJob(errs, pricing, boChannel);
      setGatingDone(true);
      if (g.done && g.errored > 0) toast(`⚠️ Vẫn còn ${g.errored} domain lỗi`, true);
      else if (g.done) toast("✅ Đã chạy lại xong domain lỗi");
    } finally { setRunning(false); }
  }, [gateErrors, running, runGateJob, pricing, boChannel, toast]);

  const reset = () => { setStep(1); setDone(new Set()); setRaw([]); setAfterExclude([]); setGated([]); setGateSplit({ avail: 0, boTotal: 0, boUsed: 0 }); setGatingDone(false); setGateProgress(null); setGateErrors([]); setB2({ bought: [], flagged: [], nosnap: [], checked: [] }); setRdap({}); setWbStarted(false); setWebhookStatus("idle"); sentWbRef.current = new Set(); setRatings({}); setDetails({}); setDbRefs({}); setCategories({}); setSelectedBuy(new Set()); setExcluded(new Set()); setBuyNote(null); };

  // Khôi phục Bước 6 từ DB: dựng lại state (gated + wbResults-clean + rdap + rating)
  // cho các domain "mua được + clean" gần đây → dùng khi tab bị đóng/reload giữa chừng.
  const [resuming, setResuming] = useState(false);
  const resumeFromDb = useCallback(async () => {
    setResuming(true);
    try {
      const r = await fetch("/api/picker/resume?hours=72", { cache: "no-store" });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      const cands: { domain: string; gnameStatus: "available" | "backorder"; dropEta: string | null; rating: string | null; category: string | null; detail: string | null; refs?: { domain: string; dr: number }[] }[] = d.candidates ?? [];
      if (!cands.length) { toast("Chưa có domain mua được nào để khôi phục (72h qua) — chờ chấm rating xong rồi bấm lại", true); return; }
      const doms = cands.map((c) => c.domain);
      setGated(doms);
      setWbResults(cands.map((c) => ({ targetDomain: c.domain, snapshotCount: 1, hasBetting: false, hasAdult: false, errorReason: null })));
      setRdap(Object.fromEntries(cands.map((c) => [c.domain, { domain: c.domain, status: c.gnameStatus, dropEta: c.dropEta }])));
      setRatings(Object.fromEntries(cands.map((c) => [c.domain, c.rating])));
      setDetails(Object.fromEntries(cands.map((c) => [c.domain, c.detail])));
      setDbRefs(Object.fromEntries(cands.map((c) => [c.domain, c.refs ?? []])));
      setCategories(Object.fromEntries(cands.map((c) => [c.domain, c.category])));
      sentWbRef.current = new Set(doms);   // đã gửi DFS rồi → effect cuốn chiếu không gửi lại
      setWbStarted(true); setGatingDone(true); setWebhookStatus("ok");
      setDone(new Set([1, 2, 3, 4, 5] as Step[]));
      setStep(6);
      toast(`✅ Khôi phục ${cands.length} domain đáng mua (ĐK1 DR≥90 + ĐK2 DR 70–89) — bấm lại để cập nhật khi có thêm rating`);
    } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "lỗi khôi phục"}`, true); }
    finally { setResuming(false); }
  }, [toast]);

  // ── Pipeline NỀN (reconciler trên VPS, chạy kể cả khi không mở trang) ────────
  // Các ô "Tiến trình pipeline" bên dưới chỉ phản ánh lô nhập TRONG TAB này; pipeline
  // nền thì xem ở đây: tồn đọng từng tầng + domain đáng mua nó đã tìm được (72h).
  const [bg, setBg] = useState<{
    lastTickAt: string | null; ageMin: number | null; healthy: boolean;
    backlog: { rating: number; gname: number; wayback: number };
    last: { ratingSent: number; gnameKicked: number; waybackDispatched: number; waybackActive?: number; ingestedResults: number };
    lastHour?: { wayback: number; gname: number; rated: number } | null;
  } | null>(null);
  const [bgBuyable, setBgBuyable] = useState<number | null>(null);
  useEffect(() => {
    const loadStatus = () => fetch("/api/pipeline/status?throughput=1", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null)).then((s) => { if (s && !s.error) setBg(s); }).catch(() => {});
    // Đếm domain đáng mua (giống tiêu chí Bước 6: Tốt/TB + ≥1 ref DR≥70). Query nặng hơn → 5 phút/lần.
    const loadBuyable = () => fetch("/api/picker/resume?hours=72", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null)).then((c) => {
        if (!c?.candidates) return;
        const cands = c.candidates as { rating: string | null; refs?: { dr: number }[] }[];
        setBgBuyable(cands.filter((x) => /TỐT|TRUNG BÌNH/.test(x.rating ?? "") && (x.refs ?? []).some((r) => r.dr >= 70)).length);
      }).catch(() => {});
    loadStatus(); loadBuyable();
    const a = setInterval(loadStatus, 60_000), b = setInterval(loadBuyable, 300_000);
    return () => { clearInterval(a); clearInterval(b); };
  }, []);

  // ── Watchlist (xem xét mua sau) ─────────────────────────────────────────────
  const loadWatchlist = useCallback(async () => {
    try {
      const r = await fetch("/api/picker/watchlist");
      const d = await r.json();
      if (r.ok) setWatchlist(d.entries ?? []);
    } catch { /* im lặng */ }
  }, []);
  // Lần tải đầu: chỉ setState khi dữ liệu về, bỏ qua nếu đã rời trang.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/picker/watchlist")
      .then(async (r) => ({ ok: r.ok, d: await r.json() }))
      .then(({ ok, d }) => { if (!cancelled && ok) setWatchlist(d.entries ?? []); })
      .catch(() => { /* im lặng */ });
    return () => { cancelled = true; };
  }, []);

  const addToWatchlist = useCallback(async (domains: string[]) => {
    if (!domains.length) return;
    setWlBusy(true);
    try {
      const entries = domains.map((d) => ({ domain: d, rating: ratings[d] ?? null, category: categories[d] ?? null, detail: details[d] ?? null }));
      const r = await fetch("/api/picker/watchlist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entries }) });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      await loadWatchlist();
      setSelectedBuy(new Set());
      toast(`👁 Đã thêm ${data.added} domain vào Watchlist (xem xét mua sau)`);
    } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "lỗi"}`, true); }
    finally { setWlBusy(false); }
  }, [ratings, categories, details, loadWatchlist, toast]);

  const removeFromWatchlist = useCallback(async (domains: string[]) => {
    if (!domains.length) return;
    setWlBusy(true);
    try {
      const r = await fetch("/api/picker/watchlist/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains }) });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      await loadWatchlist();
      toast(`Đã bỏ ${data.removed} domain khỏi Watchlist`);
    } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "lỗi"}`, true); }
    finally { setWlBusy(false); }
  }, [loadWatchlist, toast]);

  // Mua từ Watchlist: check Gname (status có thể đã đổi) → xác nhận → register thật.
  const buyFromWatchlist = useCallback(async (items: WLEntry[]) => {
    if (!items.length) return;
    setWlBusy(true);
    try {
      const doms = items.map((i) => i.domain);
      const chk = await (await fetch("/api/gname/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains: doms }) })).json();
      const stat = new Map<string, string>((chk.results ?? []).map((r: { domain: string; status: string }) => [r.domain.toLowerCase(), r.status]));
      const buyable = doms.filter((d) => { const s = stat.get(d); return s === "available" || s === "backorder"; });
      const skipped = doms.length - buyable.length;
      if (!buyable.length) { toast("❌ Không domain nào mua được (registered/premium/lỗi)", true); return; }
      const nBo = buyable.filter((d) => stat.get(d) === "backorder").length;
      if (!confirm(`⚡ MUA THẬT ${buyable.length} domain qua Gname${gnameAcc.label ? ` [${gnameAcc.label}]` : ""}: ${buyable.length - nBo} đăng ký + ${nBo} backorder${skipped ? ` · bỏ qua ${skipped}` : ""}.\nTrừ tiền/deposit từ số dư tài khoản Gname này. Xác nhận?`)) return;
      const byDom = new Map(items.map((i) => [i.domain, i]));
      const meta: Record<string, { rating: string | null; category: string | null; mode: "register" | "backorder" }> = {};
      for (const d of buyable) meta[d] = { rating: byDom.get(d)?.rating ?? null, category: byDom.get(d)?.category ?? null, mode: stat.get(d) === "backorder" ? "backorder" : "register" };
      const res = await fetch("/api/gname/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domains: buyable, meta, accountId: gnameAcc.accountId }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const okList: string[] = (data.results ?? []).filter((r: { ok: boolean }) => r.ok).map((r: { domain: string }) => r.domain);
      if (okList.length) { await removeFromWatchlist(okList); toast(`✅ Mua ${okList.length} domain · tổng $${(data.totalCharged ?? 0).toFixed(2)} · đã lưu Kho`); }
      else toast("⚠️ 0 domain mua được", true);
    } catch (e) { toast(`❌ ${e instanceof Error ? e.message : "lỗi"}`, true); }
    finally { setWlBusy(false); }
  }, [removeFromWatchlist, toast, gnameAcc.accountId, gnameAcc.label]);

  const priceStr = (d: string): string => {
    const info = priceOf(rdap[d]?.status, tldOf(d), pricing, boChannel);
    if (info.price == null) return "—";
    return `$${info.price} ${info.mode === "register" ? "đăng ký" : "BO"}${info.price <= MAX_PRICE ? "" : " ✗"}`;
  };
  const rdapBadge = (d: string) => {
    const st = rdap[d]?.status;
    if (!st) return <span className="text-muted-foreground text-xs">…</span>;
    if (st === "available") return <span className="text-emerald-700 dark:text-emerald-300 font-bold text-xs">🟢 MUA ĐƯỢC</span>;
    if (st === "premium") return <span className="text-purple-600 dark:text-purple-400 text-xs" title="Domain premium — Gname không cho tự mua giá thường">⭐ Premium</span>;
    if (st === "backorder") return <span className="text-amber-600 dark:text-amber-400 font-bold text-xs" title="Đang rớt — backorder qua Gname Channel 2 ($26, deposit $3 hoàn lại nếu không bắt được)">🟠 BACKORDER{rdap[d]?.dropEta ? ` · ${rdap[d]?.dropEta}` : ""}</span>;
    if (st === "registered") return <span className="text-muted-foreground text-xs" title="Đã có chủ / reserved — không mua được">⚪ đã đăng ký</span>;
    return <span className="text-orange-500 text-xs" title="Gname check lỗi (IP chưa whitelist / rate-limit / mạng) — bấm 'Làm lại' để thử lại.">⚠️ Gname lỗi</span>;
  };
  const wbBadge = (d: string) => {
    if (!gated.includes(d)) return <span className="text-muted-foreground text-xs">— loại</span>;
    if (inFlightWb.has(d)) return <span className="text-blue-600 dark:text-blue-400 text-xs inline-flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" />chạy</span>;
    const wb = wbByDomain.get(d);
    if (!wb) return <span className="text-muted-foreground text-xs">—</span>;
    if (wb.hasBetting || wb.hasAdult) return <span className="text-rose-600 dark:text-rose-400 text-xs">🚨 flagged</span>;
    if ((wb.snapshotCount ?? 0) === 0) return <span className="text-amber-600 dark:text-amber-400 text-xs">no snap</span>;
    return <span className="text-emerald-600 dark:text-emerald-400 text-xs font-medium">✓ clean</span>;
  };

  const copyClean = useCallback(async () => {
    try { await navigator.clipboard.writeText(cleanDomains.join("\n")); } catch { /* ignore */ }
    toast(`✅ Copy ${cleanDomains.length} domain Clean`);
  }, [cleanDomains, toast]);

  return (
    <div className="flex flex-col gap-5 p-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Domain Picker</h1>
        <p className="text-sm text-muted-foreground mt-1">Pipeline tự động: nhập → lọc mới → mua được?+giá (≤${MAX_PRICE}) → Wayback → chấm rating Clean (Ahrefs/DataForSEO + OpenAI gpt-4o-mini).</p>
      </div>

      <PartnerCreditCards />

      {/* Stepper */}
      <div className="flex items-center gap-1 flex-wrap">
        {STEPS.map((s, i) => {
          const active = s.id === step && running;
          return (
            <React.Fragment key={s.id}>
              <div className={cn("flex items-center gap-2 px-3 py-1.5 rounded-md text-sm",
                s.id === step ? "bg-foreground text-background font-medium" : done.has(s.id) ? "text-emerald-700 dark:text-emerald-300" : "text-muted-foreground")}>
                <span className={cn("h-5 w-5 rounded-full grid place-items-center text-xs border",
                  s.id === step ? "border-background" : done.has(s.id) ? "bg-emerald-600 text-white border-emerald-600" : "border-current")}>
                  {active ? <Loader2 className="h-3 w-3 animate-spin" /> : done.has(s.id) ? "✓" : s.id}
                </span>
                {s.label}
              </div>
              {i < STEPS.length - 1 && <span className="text-muted-foreground">›</span>}
            </React.Fragment>
          );
        })}
        <Button size="sm" variant="ghost" onClick={resumeFromDb} disabled={resuming} className="ml-auto gap-1.5 text-xs" title="Hiện lại domain mua được + clean gần đây từ DB (khi tab bị đóng/reload giữa chừng)">
          {resuming ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}Khôi phục từ DB
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setWatchlistOpen((v) => !v)} className={cn("gap-1.5 text-xs", watchlistOpen && "bg-violet-100 dark:bg-violet-950/40 text-violet-700 dark:text-violet-300")} title="Danh sách domain để xem xét mua sau">
          <Eye className="h-3.5 w-3.5" />Watchlist{watchlist.length > 0 ? ` (${watchlist.length})` : ""}
        </Button>
        <Button size="sm" variant="ghost" onClick={reset} className="gap-1.5 text-xs"><RotateCcw className="h-3.5 w-3.5" />Làm lại</Button>
      </div>

      {/* ── Watchlist panel (xem xét mua sau) ─────────────────────────────────── */}
      {watchlistOpen && (
        <div className="rounded-xl border bg-card p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <Eye className="h-4 w-4 text-violet-600 dark:text-violet-400" />
              <span className="text-sm font-medium">Watchlist — xem xét mua sau</span>
              <span className="text-xs text-muted-foreground">({watchlist.length} domain)</span>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={loadWatchlist} className="gap-1.5 text-xs"><RefreshCw className="h-3.5 w-3.5" />Tải lại</Button>
              <GnameAccountSelect accounts={gnameAcc.accounts} value={gnameAcc.accountId} onChange={gnameAcc.setAccountId} disabled={wlBusy} />
              <Button size="sm" disabled={wlBusy || watchlist.length === 0} onClick={() => buyFromWatchlist(watchlist)} className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white">
                {wlBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShoppingCart className="h-4 w-4" />}Mua tất cả ({watchlist.length})
              </Button>
            </div>
          </div>
          {watchlist.length === 0 ? (
            <p className="text-sm text-muted-foreground py-2 text-center">Chưa có domain nào. Ở Bước 6, chọn domain rồi bấm <b>👁 Watchlist</b> để lưu xem sau.</p>
          ) : (
            <div className="rounded-lg border overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr><th className="px-3 py-2">Domain</th><th className="px-3 py-2">Rating</th><th className="px-3 py-2">Phân loại</th><th className="px-3 py-2">Ref (DK1/DK2)</th><th className="px-3 py-2">Thêm lúc</th><th className="px-3 py-2 w-24"></th></tr>
                </thead>
                <tbody>
                  {watchlist.map((w) => (
                    <tr key={w.domain} className="border-b last:border-0 hover:bg-muted/30">
                      <td className="px-3 py-1.5 font-medium"><a href={`https://${w.domain}`} target="_blank" rel="noreferrer" className="hover:underline">{w.domain}</a></td>
                      <td className="px-3 py-1.5 text-xs">{(w.rating ?? "").includes("TỐT") ? <span className="text-emerald-700 dark:text-emerald-300 font-medium">✅ TỐT</span> : (w.rating ?? "").includes("TRUNG BÌNH") ? <span className="text-amber-600 dark:text-amber-400">⚠️ TB</span> : <span className="text-muted-foreground">{w.rating ?? "—"}</span>}</td>
                      <td className="px-3 py-1.5 text-xs max-w-[180px] truncate" title={w.category ?? ""}>{w.category ?? "—"}</td>
                      <td className="px-3 py-1.5 text-xs text-muted-foreground max-w-[300px] truncate" title={w.detail ?? ""}>{w.detail ?? "—"}</td>
                      <td className="px-3 py-1.5 text-xs text-muted-foreground whitespace-nowrap">{new Date(w.addedAt).toLocaleDateString()}</td>
                      <td className="px-3 py-1.5">
                        <div className="flex items-center gap-1">
                          <Button size="sm" variant="ghost" disabled={wlBusy} onClick={() => buyFromWatchlist([w])} className="h-7 gap-1 text-xs text-emerald-700 dark:text-emerald-300" title="Mua thật qua Gname"><ShoppingCart className="h-3.5 w-3.5" />Mua</Button>
                          <Button size="sm" variant="ghost" disabled={wlBusy} onClick={() => removeFromWatchlist([w.domain])} className="h-7 w-7 p-0 text-rose-600 dark:text-rose-400" title="Bỏ khỏi watchlist"><Trash2 className="h-3.5 w-3.5" /></Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Bước 1: input + chạy */}
      {step === 1 && (
        <div className="rounded-xl border bg-card p-4 flex flex-col gap-3">
          <p className="text-sm font-medium">Dán hoặc upload danh sách domain (Spamzilla export / text)</p>
          <textarea value={pasteText} onChange={(e) => setPasteText(e.target.value)} rows={9}
            placeholder={"example.org\nanother-domain.com\n… mỗi dòng 1 domain"}
            className="w-full rounded-md border border-input bg-background p-3 text-sm font-mono" />
          <div className="flex items-center gap-2">
            <input ref={fileRef} type="file" accept=".txt,.csv,text/plain,text/csv" onChange={(e) => onFile(e.target.files?.[0] ?? null)} className="hidden" />
            <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()} className="gap-1.5"><Upload className="h-4 w-4" />Upload Spamzilla / file</Button>
            <span className="text-xs text-muted-foreground">{parseDomains(pasteText).length} domain</span>
            <Button size="sm" onClick={runPipeline} disabled={!parseDomains(pasteText).length || running} className="ml-auto gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white">
              {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Rocket className="h-4 w-4" />}Chạy pipeline
            </Button>
          </div>
        </div>
      )}

      {/* Pipeline nền (reconciler) — luôn hiện, độc lập với lô nhập trong tab */}
      {bg && (
        <div className="rounded-xl border bg-card p-4 flex flex-col gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium">Pipeline nền</p>
            <span className={cn("text-xs inline-flex items-center gap-1", bg.healthy ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400")}>
              {/* Chấm tĩnh: đây là nhịp tim cron, KHÔNG phải việc đang xử lý dở */}
              <span className={cn("h-2 w-2 rounded-full inline-block", bg.healthy ? "bg-emerald-500" : "bg-rose-500")} />
              {bg.healthy ? "Cron hoạt động" : "Cron đã dừng"} · tick gần nhất {bg.ageMin ?? "?"} phút trước (mỗi 20 phút)
            </span>
            {bgBuyable != null && bgBuyable > 0 && (
              <Button size="sm" variant="outline" onClick={resumeFromDb} disabled={resuming} className="ml-auto gap-1.5 h-7 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/40">
                {resuming ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}Xem {bgBuyable} domain đáng mua
              </Button>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {/* Số "xong trong 1 giờ" nhảy liên tục; số "chờ" là hàng đợi (vào ≈ ra nên gần như đứng yên). */}
            {([
              ["Wayback đang chạy", bg.last.waybackActive ?? bg.last.waybackDispatched, "text-blue-600 dark:text-blue-400", null],
              ["Wayback xong (1 giờ)", bg.lastHour?.wayback ?? null, "text-sky-600 dark:text-sky-400", `chờ ${bg.backlog.wayback.toLocaleString()}`],
              ["Check Gname (1 giờ)", bg.lastHour?.gname ?? null, "text-amber-600 dark:text-amber-400", `chờ ${bg.backlog.gname.toLocaleString()}`],
              ["Chấm rating (1 giờ)", bg.lastHour?.rated ?? null, "text-violet-600 dark:text-violet-400", `chờ ${bg.backlog.rating.toLocaleString()}`],
              ["Đáng mua (72h)", bgBuyable ?? 0, "text-emerald-600 dark:text-emerald-400", null],
            ] as const).map(([l, v, c, sub]) => (
              <div key={l} className="rounded-lg border px-3 py-2">
                <p className="text-[11px] text-muted-foreground uppercase">{l}</p>
                <p className={cn("text-xl font-bold", c)}>{v == null ? "—" : v.toLocaleString()}</p>
                {sub && <p className="text-[11px] text-muted-foreground">{sub}</p>}
              </div>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">Pipeline nền chạy trên VPS kể cả khi không mở trang. Tick trước: gửi Wayback {bg.last.waybackDispatched} · nhận {bg.last.ingestedResults} kết quả Wayback · đẩy {bg.last.gnameKicked} domain sang check Gname · chấm {bg.last.ratingSent} rating. “Chờ” là hàng đợi: Gname liên tục đưa domain mua được vào hàng chờ Wayback và check lại domain chờ quá 24h, nên số chờ gần như đứng yên — xem số “xong (1 giờ)” để biết pipeline có chạy. Các ô bên dưới chỉ tính lô bạn nhập trong trang này.</p>
        </div>
      )}

      {/* Panel tiến trình (step ≥ 2) */}
      {step >= 2 && (
        <div className="rounded-xl border bg-card p-4 flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium">Tiến trình pipeline</p>
            {running && <span className="text-xs text-blue-600 dark:text-blue-400 inline-flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" />đang chạy…</span>}
            {dfsPending > 0 && webhookStatus !== "error" && <span className="text-xs text-violet-600 dark:text-violet-400 inline-flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" />Đang chờ {dfsPending} kết quả rating…</span>}
          </div>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-3">
            <Stat l="Nhập" v={raw.length} />
            <Stat l="Đã xử lý (loại)" v={b2.bought.length + b2.flagged.length + b2.nosnap.length + b2.checked.length} c="text-rose-600 dark:text-rose-400" />
            <Stat l="✨ Mới" v={afterExclude.length} c="text-emerald-600 dark:text-emerald-400" />
            <Stat l={`≤$${MAX_PRICE} (Wayback)`} v={gated.length} c="text-sky-600 dark:text-sky-400" />
            <Stat l="✓ Clean" v={wbStats.clean} c="text-emerald-600 dark:text-emerald-400" />
            <Stat l="Gửi DFS" v={webhookStatus === "ok" ? cleanDomains.length : 0} c="text-violet-600 dark:text-violet-400" />
          </div>
          <p className="text-[11px] text-muted-foreground">Loại B2: đã mua {b2.bought.length} · flagged {b2.flagged.length} · no-snap {b2.nosnap.length} · đã check {b2.checked.length}. Gate ≤${MAX_PRICE}: 🟢 {gateSplit.avail} available + 🟠 {gateSplit.boUsed}/{gateSplit.boTotal} backorder (cap {BACKORDER_CAP}/lần). Wayback: flagged {wbStats.flagged} · no-snap {wbStats.nosnap} · đang chạy {wbStats.pending}.</p>

          {/* Tiến độ gate Gname (server-side) */}
          {gateProgress && (
            <div className="rounded-lg border bg-muted/30 p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 text-xs">
                  {gateProgress.checked < gateProgress.total
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600 dark:text-blue-400" />
                    : <span className="text-emerald-600 dark:text-emerald-400">✓</span>}
                  <span className="font-medium">Gate Gname: đã check {gateProgress.checked.toLocaleString()}/{gateProgress.total.toLocaleString()}</span>
                  <span className="text-muted-foreground">
                    · 🟢 {gateProgress.available} available · 🟠 {gateProgress.backorder} backorder · ⚪ {gateProgress.registered.toLocaleString()} đã đăng ký · ⚠️ {gateProgress.errored} lỗi{gateProgress.cached > 0 ? ` · ♻️ ${gateProgress.cached.toLocaleString()} cache` : ""}
                  </span>
                </div>
                {gateErrors.length > 0 && !running && (
                  <Button size="sm" variant="outline" onClick={retryGateErrors} className="gap-1.5 h-7 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-800 hover:bg-amber-50 dark:hover:bg-amber-950/40">
                    <RotateCcw className="h-3.5 w-3.5" />Chạy lại {gateErrors.length} domain lỗi
                  </Button>
                )}
              </div>
              <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                <div className="h-full bg-blue-500 transition-all" style={{ width: `${gateProgress.total ? Math.round((gateProgress.checked / gateProgress.total) * 100) : 0}%` }} />
              </div>
            </div>
          )}

          {step === 5 && (
            <div className="rounded-lg border bg-muted/30 p-3 flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm">
                {webhookStatus === "sending" && <><Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" />Đang chấm rating {cleanDomains.length} domain Clean…</>}
                {webhookStatus === "ok" && <span className="text-emerald-700 dark:text-emerald-300 font-medium">✅ {webhookMsg}</span>}
                {webhookStatus === "error" && <span className="text-rose-600 dark:text-rose-400">⚠️ Chấm rating lỗi: {webhookMsg}. Kiểm tra OpenAI key + Ahrefs/DataForSEO trong Cài đặt, hoặc Copy thủ công.</span>}
                {webhookStatus === "idle" && <span className="text-muted-foreground">Không có domain Clean.</span>}
              </div>
              {cleanDomains.length > 0 && (
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="outline" onClick={copyClean} className="gap-1.5"><Copy className="h-3.5 w-3.5" />Copy {cleanDomains.length} Clean</Button>
                  <Button size="sm" variant="outline" onClick={() => sendWebhook(cleanDomains)} disabled={webhookStatus === "sending"} className="gap-1.5"><Send className="h-3.5 w-3.5" />Chấm lại</Button>
                  <Button size="sm" onClick={() => { setDone((p) => new Set(p).add(5)); setStep(6); }} className="ml-auto gap-1.5 bg-foreground text-background">→ Đáng mua (Bước 6)</Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Bước 6 — Đáng mua */}
      {step === 6 && (
        <div className="rounded-xl border bg-card p-4 flex flex-col gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-medium">Bước 6 — Domain đáng mua (Tốt + Trung bình)</p>
            <input ref={resultFileRef} type="file" accept=".csv,text/csv" onChange={(e) => uploadResult(e.target.files?.[0] ?? null)} className="hidden" />
            <Button size="sm" variant="outline" onClick={() => resultFileRef.current?.click()} disabled={uploadingResult} className="ml-auto gap-1.5 h-8">
              {uploadingResult ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}Upload kết quả Ahrefs/DFS
            </Button>
            <Button size="sm" variant="outline" onClick={() => loadRatings(cleanDomains)} disabled={loadingRatings} className="gap-1.5 h-8">
              {loadingRatings ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}Lấy lại
            </Button>
            {raw.length > 0 && (
              <Button size="sm" variant="outline" onClick={() => uncheckDomains(raw)} className="gap-1.5 h-8 text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-800 hover:bg-rose-50 dark:hover:bg-rose-950/40" title="Xóa rating/ref của cả batch này để chạy lại (khi dev)">
                <RotateCcw className="h-3.5 w-3.5" />Bỏ đánh dấu đã check
              </Button>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">Rating chấm ngay trong webapp (tối đa 40 domain/lần); phần dư được điều phối tự lành chấm nền mỗi ~20 phút → Bước 6 <b>tự lấy (poll 15s)</b>. Hoặc Upload file kết quả thủ công.</p>

          {buyNote && <div className={cn("rounded-md px-3 py-2 text-sm border", buyNote.ok ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800" : "bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-rose-800")}>{buyNote.msg}</div>}

          {buyList.length === 0 ? (
            <div className="py-4 text-center text-sm flex items-center justify-center gap-2">
              {cleanDomains.length === 0 ? (
                <span className="text-muted-foreground">Chưa có domain — chạy pipeline hoặc upload file kết quả.</span>
              ) : cleanDomains.some((d) => !(d in ratings)) ? (
                pollExhausted ? (
                  <span className="text-rose-600 dark:text-rose-400">{`Hết thời gian chờ — còn ${cleanDomains.filter((d) => !(d in ratings)).length}/${cleanDomains.length} domain chưa có kết quả. Phần dư đang được chấm nền (mỗi ~20 phút) — bấm "Lấy lại" sau.`}</span>
                ) : (
                  <><Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" /><span className="text-muted-foreground">{`Đang chờ kết quả rating: còn ${cleanDomains.filter((d) => !(d in ratings)).length}/${cleanDomains.length} domain (tự cập nhật mỗi 15s)…`}</span></>
                )
              ) : (
                <span className="text-amber-600 dark:text-amber-400">Đã nhận kết quả tất cả {cleanDomains.length} domain — <b>0 domain đáng mua</b> (đều Rủi Ro / không đạt Tốt+Trung bình).</span>
              )}
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 flex-wrap">
                <label className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input type="checkbox" checked={displayBuyList.length > 0 && displayBuyList.every((d) => selectedBuy.has(d))} onChange={(e) => setSelectedBuy(e.target.checked ? new Set(displayBuyList) : new Set())} />
                  All ({displayBuyList.length})
                </label>
                <select
                  value={filterBuyRating}
                  onChange={(e) => setFilterBuyRating(e.target.value as "all" | "tot" | "tb")}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs cursor-pointer"
                  title="Lọc theo Rating"
                >
                  <option value="all">Mọi rating</option>
                  <option value="tot">✅ TỐT</option>
                  <option value="tb">⚠️ TRUNG BÌNH</option>
                </select>
                <select
                  value={filterBuyDk}
                  onChange={(e) => setFilterBuyDk(e.target.value as "all" | "dk1" | "dk2")}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs cursor-pointer"
                  title="Lọc theo ĐK1 (ref sạch DR≥90) / ĐK2 (DR 70–89)"
                >
                  <option value="all">Mọi ĐK</option>
                  <option value="dk1">ĐK1 · DR≥90</option>
                  <option value="dk2">ĐK2 · 70–89</option>
                </select>
                <select
                  value={filterBuyMode}
                  onChange={(e) => setFilterBuyMode(e.target.value as "all" | "register" | "backorder")}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs cursor-pointer"
                  title="Lọc theo cách mua: 🟢 Mua ngay (available) / 🟠 Backorder (đang rớt)"
                >
                  <option value="all">Mua ngay + BO</option>
                  <option value="register">🟢 Mua ngay</option>
                  <option value="backorder">🟠 Backorder</option>
                </select>
                <select
                  value={filterBuyHist}
                  onChange={(e) => setFilterBuyHist(e.target.value as "all" | "clean" | "unknown")}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs cursor-pointer"
                  title="Lọc theo lịch sử Wayback: sạch (không thấy gì xấu) / chưa rõ (có bản lưu đáng ngờ hoặc chưa đọc được)"
                >
                  <option value="all">Mọi lịch sử</option>
                  <option value="clean">Lịch sử sạch</option>
                  <option value="unknown">Lịch sử chưa rõ</option>
                </select>
                {(() => {
                  const sel = Array.from(selectedBuy);
                  const modeOf = (d: string) => priceOf(rdap[d]?.status, tldOf(d), pricing, boChannel).mode;
                  const availSel = sel.filter((d) => modeOf(d) === "register");
                  const boSel = sel.filter((d) => modeOf(d) === "backorder");
                  return (
                    <div className="ml-auto flex items-center gap-2">
                      <GnameAccountSelect accounts={gnameAcc.accounts} value={gnameAcc.accountId} onChange={gnameAcc.setAccountId} disabled={buying} />
                      <Button size="sm" disabled={buying || availSel.length === 0} onClick={() => buyDomains(availSel)} className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white">
                        {buying ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShoppingCart className="h-4 w-4" />}🟢 Mua Ngay ({availSel.length})
                      </Button>
                      <Button size="sm" disabled={buying || boSel.length === 0} onClick={() => buyDomains(boSel)} className="gap-1.5 bg-amber-500 hover:bg-amber-600 text-white">
                        {buying ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShoppingCart className="h-4 w-4" />}🟠 Backorder ({boSel.length})
                      </Button>
                      <Button size="sm" variant="outline" disabled={wlBusy || sel.length === 0} onClick={() => addToWatchlist(sel)} className="gap-1.5 text-violet-700 dark:text-violet-300 border-violet-200 dark:border-violet-800 hover:bg-violet-50 dark:hover:bg-violet-950/40" title="Lưu các domain đã chọn để xem xét mua sau">
                        {wlBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />}Watchlist ({sel.length})
                      </Button>
                      <Button size="sm" variant="outline" disabled={buying || sel.length === 0} onClick={() => excludeDomains(sel)} className="gap-1.5 text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-800 hover:bg-rose-50 dark:hover:bg-rose-950/40" title="Loại các domain đã chọn khỏi danh sách (không quay lại lần chạy sau)">
                        <Ban className="h-4 w-4" />Loại trừ ({sel.length})
                      </Button>
                    </div>
                  );
                })()}
              </div>
              <div className="rounded-lg border overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                    <tr><th className="px-3 py-2 w-8"></th><th className="px-3 py-2">Domain</th><th className="px-3 py-2 text-right" title="Domain Rating by Ahrefs — bấm để sắp xếp"><button type="button" onClick={() => setSortBuyDr((p) => p === "none" ? "desc" : p === "desc" ? "asc" : "none")} className="inline-flex items-center gap-0.5 hover:text-foreground cursor-pointer">DR<span className="text-[10px]">{sortBuyDr === "desc" ? "▼" : sortBuyDr === "asc" ? "▲" : "↕"}</span></button></th><th className="px-3 py-2" title="Lịch sử Wayback — rê chuột vào nhãn để xem lý do">Lịch sử</th><th className="px-3 py-2">Rating</th><th className="px-3 py-2">Phân loại</th><th className="px-3 py-2">Ref (DK1/DK2)</th><th className="px-3 py-2">Giá</th></tr>
                  </thead>
                  <tbody>
                    {displayBuyList.map((d) => (
                      <tr key={d} className="border-b last:border-0 hover:bg-muted/30">
                        <td className="px-3 py-1.5"><input type="checkbox" checked={selectedBuy.has(d)} onChange={() => setSelectedBuy((p) => { const n = new Set(p); if (n.has(d)) n.delete(d); else n.add(d); return n; })} /></td>
                        <td className="px-3 py-1.5 font-medium"><a href={`https://${d}`} target="_blank" rel="noreferrer" className="hover:underline">{d}</a></td>
                        <td className="px-3 py-1.5 text-xs text-right tabular-nums">{!(d in buyDr) ? <span className="text-muted-foreground">…</span> : buyDr[d] == null ? <span className="text-muted-foreground">—</span> : <span className={cn("font-medium", (buyDr[d] ?? 0) < 5 && "text-rose-600 dark:text-rose-400")}>{buyDr[d]}</span>}</td>
                        <td className="px-3 py-1.5 text-xs whitespace-nowrap" title={[...(verdicts[d]?.reasons ?? []), ...(verdicts[d]?.notes ?? [])].join("\n") || undefined}>{!verdicts[d] ? <span className="text-muted-foreground">…</span> : verdicts[d].status === "clean" ? <span className="text-emerald-700 dark:text-emerald-300">Sạch</span> : verdicts[d].status === "bad" ? <span className="text-rose-600 dark:text-rose-400 font-medium">Xấu</span> : <span className="text-amber-600 dark:text-amber-400 font-medium underline decoration-dotted cursor-help">Chưa rõ</span>}</td>
                        <td className="px-3 py-1.5 text-xs">{(ratings[d] ?? "").includes("TỐT") ? <span className="text-emerald-700 dark:text-emerald-300 font-medium">✅ TỐT</span> : <span className="text-amber-600 dark:text-amber-400">⚠️ TRUNG BÌNH</span>}</td>
                        <td className="px-3 py-1.5 text-xs max-w-[180px] truncate" title={categories[d] ?? ""}>{categories[d] ?? "—"}</td>
                        <td className="px-3 py-1.5 text-xs text-muted-foreground max-w-[340px]" title={(cleanRefsByDomain.get(d) ?? []).map((r) => `${r.domain} (DR ${r.dr})`).join("; ")}>
                          <div className="flex items-center gap-1.5">
                            {dkTier(d) === "DK2"
                              ? <span className="shrink-0 rounded bg-amber-100 dark:bg-amber-950/50 text-amber-700 dark:text-amber-400 px-1.5 py-0.5 text-[10px] font-medium" title="Ref sạch mạnh nhất DR 70–89 — cần kiểm traffic ≥1M (Ahrefs) trước khi mua">ĐK2 · kiểm traffic</span>
                              : <span className="shrink-0 rounded bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 px-1.5 py-0.5 text-[10px] font-medium" title="Có ref sạch DR≥90">ĐK1</span>}
                            <span className="truncate">{(() => { const cr = cleanRefsByDomain.get(d) ?? []; return cr.length ? cr.map((r) => `${r.domain} (DR ${r.dr})`).join("; ") : "—"; })()}</span>
                          </div>
                        </td>
                        <td className="px-3 py-1.5 tabular-nums text-xs">{priceStr(d)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-[11px] text-amber-600 dark:text-amber-400">⚠️ &quot;Mua&quot; gọi Gname API thật: 🟢 available → đăng ký (trừ giá); 🟠 backorder → đặt đơn Channel 2 (đóng băng deposit $3, hoàn nếu không bắt được). Cần IP đã whitelist (VPS).</p>
            </>
          )}
        </div>
      )}

      {/* Bảng domain (step ≥ 3) */}
      {step >= 3 && tableRows.length > 0 && (
        <div className="rounded-xl border bg-card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Domain</th>
                <th className="px-3 py-2">Mua được?</th>
                <th className="px-3 py-2">Giá (≤${MAX_PRICE})</th>
                <th className="px-3 py-2">Wayback</th>
              </tr>
            </thead>
            <tbody>
              {tableRows.map((d) => {
                const passedGate = gated.includes(d);
                return (
                  <tr key={d} className={cn("border-b last:border-0", !passedGate && step >= 4 ? "opacity-40" : "hover:bg-muted/30")}>
                    <td className="px-3 py-1.5 font-medium"><a href={`https://${d}`} target="_blank" rel="noreferrer" className="hover:underline">{d}</a></td>
                    <td className="px-3 py-1.5">{rdapBadge(d)}</td>
                    <td className="px-3 py-1.5 tabular-nums text-xs">{priceStr(d)}</td>
                    <td className="px-3 py-1.5">{wbBadge(d)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="fixed bottom-4 right-4 flex flex-col gap-2 z-50">
        {toasts.map((t) => (<div key={t.id} className={cn("rounded-md px-4 py-2 text-sm shadow-lg", t.err ? "bg-rose-600 text-white" : "bg-foreground text-background")}>{t.msg}</div>))}
      </div>
    </div>
  );
}
