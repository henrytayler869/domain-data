// content.js — logic tu dong + bang dieu khien noi tren trang SpamZilla.
(function () {
  "use strict";
  if (window.__SZ_AUTO_REVIEWED__) return;
  window.__SZ_AUTO_REVIEWED__ = true;

  // ---------- CAU HINH SELECTOR (theo cau truc SpamZilla / Kartik GridView) ----------
  const SEL = {
    selectAll: 'input.select-on-check-all, th input[name="selection_all"]',
    rowChk:    'input.kv-row-checkbox, td.kv-row-select input[type="checkbox"], input[name="selection[]"]',
    reviewedBtn: 'a.reviewed-button',
    next:      'ul.pagination li.next > a',
    nextLi:    'ul.pagination li.next',
    first:     'ul.pagination li.first > a',
    firstLi:   'ul.pagination li.first',
    prev:      'ul.pagination li.prev > a, ul.pagination li.previous > a',
    summary:   '.summary',
    grid:      '#expired-domains',
    domainCell: 'td[data-col-seq="1"]',  // o chua ten domain (ngay sau checkbox)
    // Dropdown "Saved Filter" cua SpamZilla: <select name="quick-filters">
    filterSelect: 'select[name="quick-filters"], select[name*="filter" i], select[id*="filter" i], select[name*="saved" i]'
  };

  const STORE_KEY = "sz_collected_domains";

  // ---------- TRANG THAI ----------
  const state = {
    running: false,
    processed: 0,        // so lan bam Reviewed
    domainsDone: 0,      // tong so domain da review (uoc luong)
    delay: 1200,         // ms nghi giua moi vong
    maxBatches: 0,       // 0 = khong gioi han
    seen: new Set(),     // chu ky cac batch da xu ly (chong lap vo han)
    collected: new Set() // TOAN BO domain da gom (qua moi trang / moi filter) -> luu TXT
  };

  // Trang thai "Tao Filter tu CSV" (tinh nang moi: nap CSV -> tao & luu filter).
  const fmState = {
    running: false,
    rawText: "",         // noi dung file da nap (de parse lai khi doi prefix/mau ten)
    filters: [],         // [{ name, domains:[...] }] — moi phan tu = 1 saved filter
    delay: 800,          // ms nghi giua moi lan luu
    done: 0, ok: 0, fail: 0, skipped: 0,
    updated: 0, created: 0,
    plan: null           // ke hoach chay hien tai (xem buildPlan)
  };

  // ---------- HELPER ----------
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const qsa = (s) => Array.from(document.querySelectorAll(s));
  const qs  = (s) => document.querySelector(s);

  function rowCheckboxes() { return qsa(SEL.rowChk); }
  function keySig() { return rowCheckboxes().map(c => c.value).join(","); }
  function summaryText() {
    const s = qs(SEL.summary);
    return s ? s.textContent.trim() : "";
  }
  function setAuto(on) {
    // bao cho inject.js (MAIN world) biet de tu dong dong confirm/alert
    window.dispatchEvent(new CustomEvent("SZ_AUTO_SET", { detail: !!on }));
  }

  // Cho toi khi mang "ranh" (inject.js phat SZ_NET_IDLE) hoac het gio.
  // Dung sau khi bam Reviewed de chac chan request da luu xong moi truy van lai trang.
  function waitNetworkIdle(timeout = 6000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (done) return; done = true; window.removeEventListener("SZ_NET_IDLE", onIdle); clearTimeout(t); resolve(ok); };
      const onIdle = () => finish(true);
      const t = setTimeout(() => finish(false), timeout);
      window.addEventListener("SZ_NET_IDLE", onIdle);
    });
  }

  // Chuan hoa domain -> chong trung: lowercase, tach dung token domain (bo DR/khoang
  // trang/xuong dong thua), bo "www." va dau "." cuoi. Tra "" neu khong phai domain.
  function normalizeDomain(raw) {
    const s = String(raw || "").toLowerCase().replace(/^https?:\/\//, "");
    const m = s.match(/[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+/);   // token domain dau tien
    if (!m) return "";
    return m[0].replace(/^www\./, "").replace(/\.$/, "");
  }

  // Lay ten domain (da chuan hoa, dedupe trong trang) cua tung dong tren trang hien tai
  function pageDomains(onlyChecked) {
    const seen = new Set();
    const out = [];
    rowCheckboxes().forEach(chk => {
      if (onlyChecked && !chk.checked) return;
      const tr = chk.closest("tr");
      if (!tr) return;
      let cell = tr.querySelector(SEL.domainCell);
      if (!cell) {                                  // du phong: o ngay sau o checkbox
        const chkTd = chk.closest("td");
        cell = chkTd ? chkTd.nextElementSibling : null;
      }
      if (!cell) return;
      const a = cell.querySelector("a");            // uu tien text trong <a> (ten domain)
      const d = normalizeDomain((a && a.textContent) || cell.textContent);
      if (d && !seen.has(d)) { seen.add(d); out.push(d); }
    });
    return out;
  }

  // ---------- BO NHO DOMAIN (persist qua reload / doi filter) ----------
  function persistCollected() {
    try { chrome.storage.local.set({ [STORE_KEY]: Array.from(state.collected) }); } catch (e) {}
  }
  function loadCollected() {
    try {
      chrome.storage.local.get(STORE_KEY, (r) => {
        const raw = (r && r[STORE_KEY]) || [];
        raw.forEach(d => {
          const n = normalizeDomain(d);            // chuan hoa + dedupe ca du lieu cu
          if (n) state.collected.add(n);
        });
        if (state.collected.size !== raw.length) persistCollected();   // co trung/rac -> ghi lai ban da lam sach
        refreshUI();
      });
    } catch (e) {}
  }
  function clearCollected() {
    if (state.collected.size && !confirm("Xoa " + state.collected.size + " domain trong bo nho?")) return;
    state.collected.clear();
    try { chrome.storage.local.remove(STORE_KEY); } catch (e) {}
    refreshUI();
    setStatus("Da xoa bo nho domain.", "warn");
  }
  // Gom domain trang hien tai vao bo nho. Tra ve so domain MOI them.
  function collectCurrentPage() {
    const before = state.collected.size;
    pageDomains(false).forEach(d => state.collected.add(d));
    const added = state.collected.size - before;
    if (added) persistCollected();
    return added;
  }
  function downloadTxt() {
    const list = Array.from(state.collected);
    if (!list.length) { setStatus("Chua co domain nao trong bo nho.", "warn"); return; }
    const blob = new Blob([list.join("\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const now = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const ts = "" + now.getFullYear() + p(now.getMonth() + 1) + p(now.getDate()) +
               "_" + p(now.getHours()) + p(now.getMinutes());
    const a = document.createElement("a");
    a.href = url;
    a.download = "spamzilla_domains_" + ts + ".txt";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    setStatus("Da luu " + list.length + " domain ra file .txt", "done");
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.focus(); ta.select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch (e2) {}
      ta.remove();
      return ok;
    }
  }

  async function copyDomains() {
    const list = pageDomains(false);   // toan bo domain trong trang
    if (list.length === 0) { setStatus("Khong tim thay domain nao trong trang.", "warn"); return; }
    const ok = await copyText(list.join("\n"));
    setStatus((ok ? "Da copy " : "Copy that bai (") + list.length +
              (ok ? " domain vao clipboard." : " domain)."), ok ? "done" : "warn");
  }

  // Tich "chon tat ca". Tra ve so domain duoc tich.
  async function selectAll() {
    const rows = rowCheckboxes();
    if (rows.length === 0) return 0;

    const sa = qs(SEL.selectAll);
    if (sa) {
      if (!sa.checked) sa.click();         // 1 click -> Kartik tich het + bat nut
      await sleep(150);
    }

    let checked = rowCheckboxes().filter(c => c.checked).length;
    if (checked < rows.length) {
      rows.forEach(c => {
        if (!c.checked) {
          c.checked = true;
          c.dispatchEvent(new Event("click",  { bubbles: true }));
          c.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
      await sleep(120);
      checked = rowCheckboxes().filter(c => c.checked).length;
    }
    return checked;
  }

  async function waitReviewedEnabled(timeout = 4000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const btn = qs(SEL.reviewedBtn);
      if (btn && !btn.classList.contains("disabled")) return btn;
      await sleep(120);
    }
    const btn = qs(SEL.reviewedBtn);
    if (btn) {
      btn.classList.remove("disabled");
      btn.removeAttribute("disabled");
    }
    return btn;
  }

  function clickReviewed(btn) {
    btn.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, view: window
    }));
  }

  async function waitGridUpdate(prevSig, timeout = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const rows = rowCheckboxes();
      if (rows.length === 0) return { empty: true };
      if (keySig() !== prevSig) return { changed: true };
      await sleep(250);
    }
    return { timeout: true };
  }

  async function goNextPage() {
    const li = qs(SEL.nextLi);
    const a  = qs(SEL.next);
    if (!a || (li && li.classList.contains("disabled"))) return false;
    const prev = keySig();
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    const res = await waitGridUpdate(prev, 15000);
    return !res.timeout;
  }

  // Ve TRANG 1 (pjax fetch lai) — dung de re-query sau khi Reviewed (domain reviewed bi loai).
  async function goFirstPage() {
    const firstLi = qs(SEL.firstLi);
    let link = (firstLi && firstLi.classList.contains("disabled")) ? null : qs(SEL.first);
    if (!link) link = qs(SEL.prev);                                  // du phong: nut Prev (tu trang 2 -> 1)
    if (!link) link = qsa("ul.pagination li a").find(a => a.textContent.trim() === "1");
    if (!link) return false;
    const prev = keySig();
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    const res = await waitGridUpdate(prev, 15000);
    return !res.timeout;
  }

  // ---------- SAVED FILTER (duyet qua tung filter) ----------
  function findSavedFilterControl() {
    // 1) Uu tien CHINH XAC select quick-filters cua SpamZilla (tranh bat nham
    //    cac select khac nhu loc niche "Adult/Gambling...").
    const exact = qs('select[name="quick-filters"]');
    if (exact && exact.options && exact.options.length > 1) return exact;
    // 2) Du phong: select co ten/id lien quan "filter/saved", uu tien cai NHIEU option nhat.
    const cands = qsa(SEL.filterSelect).filter(s => s.options && s.options.length > 1);
    if (cands.length) {
      cands.sort((a, b) => b.options.length - a.options.length);
      return cands[0];
    }
    const any = qsa("select").find(s => s.options && s.options.length > 1);
    return any || null;
  }
  function filterOptions(ctrl) {
    return Array.from(ctrl.options)
      .filter(o => o.value !== "" && !/^\s*(--|chọn|chon|select|all|tất cả|tat ca)/i.test(o.textContent))
      .map(o => ({ label: o.textContent.trim(), value: o.value }));
  }
  async function applyFilter(ctrl, opt) {
    const prev = keySig();
    ctrl.value = opt.value;                                  // cap nhat hien thi dropdown
    // Nho inject.js (MAIN world) goi dung handler SpamZilla: $(sel).val(v).trigger('change')
    window.dispatchEvent(new CustomEvent("SZ_APPLY_FILTER", { detail: { value: opt.value } }));
    ctrl.dispatchEvent(new Event("change", { bubbles: true }));   // du phong
    await waitNetworkIdle(8000);                             // cho request filter xong
    const res = await waitGridUpdate(prev, 20000);           // cho grid nap lai (PJAX)
    return !res.timeout;                                     // true = luoi da doi (filter da ap dung)
  }
  // In ung vien filter ra Console de dev chot selector neu auto-detect truot.
  function logFilterCandidates() {
    const selects = qsa("select").map(s => ({
      id: s.id, name: s.name, cls: s.className,
      options: Array.from(s.options).slice(0, 40).map(o => o.textContent.trim())
    }));
    const toggles = qsa("button, a, [data-toggle='dropdown'], .dropdown-toggle")
      .map(b => (b.textContent || "").trim())
      .filter(t => t && /filter|saved|bộ lọc|bo loc/i.test(t)).slice(0, 30);
    console.log("%c[SZ] <select> candidates:", "color:#4dabf7", selects);
    console.log("%c[SZ] toggles co chu filter:", "color:#4dabf7", toggles);
    setStatus("Da log ung vien filter ra Console (F12 → Console). Gui log cho dev.", "done");
  }

  // ---------- VONG LAP REVIEW 1 FILTER (tai su dung) ----------
  // Lap: gom domain -> chon tat ca -> Reviewed -> cho grid -> sang trang.
  // Ket thuc khi het domain / khong sang duoc trang. KHONG dung state.running lifecycle.
  // Filter co set "loai tru domain da reviewed": KHONG di tien len (se bi sot do domain
  // con lai don ve trang 1). Cach dung: review TRANG 1 -> re-query trang 1 (next roi first,
  // pjax fetch lai, reviewed da bi loai) -> 25 domain moi don len -> lap toi khi rong.
  async function reviewCurrentFilter() {
    let lastSig = null;
    while (state.running) {
      const rows = rowCheckboxes();
      if (rows.length === 0) { setStatus("Danh sach trong — filter nay xong.", "done"); return; }

      const sig = keySig();
      if (sig === lastSig) {
        setStatus("Trang 1 khong doi -> da het (hoac Reviewed chua kip luu: tang 'Nghi ms').", "done");
        return;
      }
      lastSig = sig;

      const added = collectCurrentPage();            // GOM domain truoc khi review
      refreshUI();
      setStatus("Gom +" + added + " (tong " + state.collected.size + ") · review trang 1...", "run");

      const picked = await selectAll();
      if (picked === 0) { setStatus("Khong tich duoc domain nao — dung.", "warn"); return; }

      const btn = await waitReviewedEnabled(4000);
      if (!btn) { setStatus("Khong tim thay nut Reviewed — dung.", "warn"); return; }

      clickReviewed(btn);
      state.processed += 1;
      state.domainsDone += picked;
      refreshUI();
      setStatus("Da Reviewed " + picked + " domain · cho luu xong...", "run");

      // Cho request Reviewed luu XONG (khong co auto-refresh) roi moi truy van lai.
      await waitNetworkIdle(7000);
      await sleep(Math.max(300, state.delay));

      // RE-QUERY trang 1: next -> first. Neu chi con 1 trang (next fail) thi thoi:
      // vong sau doc lai DOM cu, sig == lastSig -> ket thuc (domain da duoc Reviewed).
      const moved = await goNextPage();
      if (moved) await goFirstPage();

      if (state.maxBatches > 0 && state.processed >= state.maxBatches) {
        setStatus("Da dat gioi han " + state.maxBatches + " lan — dung.", "done");
        state.running = false;
        return;
      }
    }
  }

  // Chay 1 filter hien tai (nut "Bat dau")
  async function run() {
    state.running = true;
    setAuto(true);
    refreshUI();
    try {
      await reviewCurrentFilter();
    } catch (err) {
      console.error("[SZ Auto]", err);
      setStatus("Loi: " + (err && err.message ? err.message : err), "warn");
    } finally {
      state.running = false;
      setAuto(false);
      refreshUI();
    }
  }

  // Duyet TAT CA saved filter lan luot (nut "Duyet tat ca filter")
  async function runAllFilters() {
    const ctrl = findSavedFilterControl();
    if (!ctrl) {
      setStatus("Khong thay dropdown filter. Bam '🔎 Log filter' roi gui log; hoac chay tung filter thu cong.", "warn");
      logFilterCandidates();
      return;
    }
    const opts = filterOptions(ctrl);
    if (!opts.length) { setStatus("Dropdown filter rong / khong doc duoc option.", "warn"); return; }

    state.running = true;
    setAuto(true);
    refreshUI();
    try {
      for (let i = 0; i < opts.length; i++) {
        if (!state.running) break;
        const o = opts[i];
        setStatus("→ Filter " + (i + 1) + "/" + opts.length + ": " + o.label, "run");
        const applied = await applyFilter(ctrl, o);
        if (!applied) {
          setStatus("Filter '" + o.label + "' khong doi duoc luoi — bo qua (doi filter co the reload trang?).", "warn");
          await sleep(500);
          continue;
        }
        await sleep(600);
        await reviewCurrentFilter();
      }
      setStatus("Xong " + opts.length + " filter. Tong " + state.collected.size +
                " domain — bam '💾 Luu TXT'.", "done");
    } catch (err) {
      console.error("[SZ Auto]", err);
      setStatus("Loi: " + (err && err.message ? err.message : err), "warn");
    } finally {
      state.running = false;
      setAuto(false);
      refreshUI();
    }
  }

  function stop() {
    state.running = false;
    setAuto(false);
    setStatus("Da dung theo yeu cau.", "warn");
    refreshUI();
  }

  // ---------- TAO FILTER TU CSV ----------
  // Chuan hoa ten filter de so sanh trung (gom khoang trang thua, trim). Giu nguyen chu/hoa-thuong.
  function normName(s) { return String(s || "").replace(/\s+/g, " ").trim(); }

  // Doc ten cac filter DA CO tren trang (dropdown quick-filters, select user_filters trong modal
  // Save, bang trong modal Load) -> Set ten da chuan hoa. Dung de bo qua filter trung ten.
  function getExistingFilterNames() {
    const set = new Set();
    qsa('select[name="quick-filters"] option, select[name="user_filters"] option').forEach(o => {
      if (o.value === "") return;                    // bo option "Select a Filter"
      const nm = normName(o.textContent);
      if (nm) set.add(nm);
    });
    qsa('#load-filter-modal a.filtername').forEach(a => {
      const nm = normName(a.textContent);
      if (nm) set.add(nm);
    });
    return set;
  }

  // Doc danh sach filter DA CO kem ID tu 1 document (trang hien tai hoac HTML fetch lai).
  // Nguon: select user_filters (modal Save) -> quick-filters -> link trong modal Load.
  // Tra ve [{ id, name }] (dedupe theo id), giu thu tu xuat hien.
  function readFiltersFrom(doc) {
    const out = [], seen = new Set();
    const push = (id, rawName) => {
      id = String(id == null ? "" : id).trim();
      const raw = String(rawName == null ? "" : rawName).trim();
      const name = normName(raw);
      if (!id || !name || seen.has(id)) return;
      seen.add(id); out.push({ id, name, raw });
    };
    doc.querySelectorAll('select[name="user_filters"] option').forEach(o => push(o.value, o.textContent));
    doc.querySelectorAll('select[name="quick-filters"] option').forEach(o => push(o.value, o.textContent));
    doc.querySelectorAll('#load-filter-modal a.filtername').forEach(a => {
      let id = a.getAttribute("data-id") || a.getAttribute("data-filter-id") || "";
      if (!id) { const m = (a.getAttribute("href") || "").match(/(?:id|filter)[=\/](\d+)/i); if (m) id = m[1]; }
      push(id, a.textContent);
    });
    return out;
  }
  function getExistingFilters() { return readFiltersFrom(document); }

  // Tai lai trang (HTML) de lay danh sach ID filter MOI NHAT tu server -> kiem tra an toan
  // sau lan cap nhat dau tien (phat hien server tao filter moi thay vi ghi de).
  async function fetchServerFilterIds() {
    try {
      const html = await fetch(location.href, { credentials: "include" }).then(r => r.text());
      const doc = new DOMParser().parseFromString(html, "text/html");
      const list = readFiltersFrom(doc);
      return list.length ? new Set(list.map(f => f.id)) : null;
    } catch (e) { return null; }
  }

  const natCmp = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

  // Lap ke hoach: moi filter trong CSV -> 1 thao tac.
  //  mode "create": tao moi (bo qua trung ten neu tick).
  //  mode "byname": filter co san TRUNG TEN -> ghi de; khong trung -> tao moi (neu tick "Tao moi phan du").
  //  mode "order" : ghi de LAN LUOT cac filter co san (sap theo ten, tu nhien) bang cac batch CSV,
  //                 doi ten theo CSV; CSV du -> tao moi (neu tick); filter co san du -> bao "thua".
  // Tra ve { ops:[{type:'update'|'create'|'skip', f, target?, why?}], leftovers:[{id,name}], pool }
  function buildPlan() {
    const filters = fmState.filters;
    const mode = elFmMode ? elFmMode.value : "create";
    const createExtra = !elFmCreateExtra || elFmCreateExtra.checked;
    const kw = normName(elFmMatch ? elFmMatch.value : "").toLowerCase();
    const ops = [];
    let leftovers = [], pool = [];

    if (mode === "create") {
      const skipDup = !elFmSkipDup || elFmSkipDup.checked;
      const existing = skipDup ? getExistingFilterNames() : new Set();
      const seenNow = new Set();
      filters.forEach(f => {
        const key = normName(f.name);
        if (skipDup && (existing.has(key) || seenNow.has(key))) ops.push({ type: "skip", f, why: "trung ten" });
        else { ops.push({ type: "create", f }); seenNow.add(key); }
      });
      return { mode, ops, leftovers, pool };
    }

    pool = getExistingFilters().filter(x => !kw || x.name.toLowerCase().includes(kw));
    if (mode === "byname") {
      const byName = new Map();
      pool.forEach(x => { if (!byName.has(x.name)) byName.set(x.name, x); });
      const used = new Set();
      filters.forEach(f => {
        const t = byName.get(normName(f.name));
        if (t && !used.has(t.id)) { used.add(t.id); ops.push({ type: "update", f, target: t }); }
        else if (createExtra) ops.push({ type: "create", f });
        else ops.push({ type: "skip", f, why: "khong co filter trung ten" });
      });
      leftovers = pool.filter(x => !used.has(x.id));
    } else {                                   // "order"
      pool = pool.slice().sort((a, b) => natCmp(a.name, b.name));
      filters.forEach((f, i) => {
        if (i < pool.length) ops.push({ type: "update", f, target: pool[i] });
        else if (createExtra) ops.push({ type: "create", f });
        else ops.push({ type: "skip", f, why: "het filter co san" });
      });
      leftovers = pool.slice(filters.length);
    }
    return { mode, ops, leftovers, pool };
  }

  // Tach cac token domain trong 1 doan text (phan cach bang phay / khoang trang / cham phay).
  function extractDomains(s) {
    const out = [];
    String(s || "").split(/[\s,;]+/).forEach(tok => {
      const d = normalizeDomain(tok);
      if (d) out.push(d);
    });
    return out;
  }
  function chunk(arr, size) {
    const r = [];
    for (let i = 0; i < arr.length; i += size) r.push(arr.slice(i, i + size));
    return r;
  }

  // Phan tich file -> danh sach filter. Moi filter toi da 20 domain.
  //  - Neu file co dong tieu de kieu "===== ... =====": moi tieu de la 1 nhom, ten filter = dong
  //    tieu de nguyen van (khop convention saved-filter cua ban). Nhom >20 domain se tu tach.
  //  - Neu KHONG co tieu de (CSV thuong): gom het domain roi chia moi 20, dat ten theo "mau ten".
  function buildFilters(text, prefix, template) {
    const headerRe = /^\s*=+\s*(.+?)\s*=+\s*$/;   // ===== ten =====
    const lines = String(text || "").split(/\r?\n/);
    let raw = [];
    let cur = null;
    lines.forEach(line => {
      if (headerRe.test(line)) { cur = { name: line.trim(), domains: [] }; raw.push(cur); return; }
      const toks = extractDomains(line);
      if (!toks.length) return;
      if (!cur) { cur = { name: null, domains: [] }; raw.push(cur); }
      cur.domains.push(...toks);
    });

    // Dedupe trong tung nhom, bo nhom rong.
    raw = raw.map(g => {
      const seen = new Set(), ds = [];
      g.domains.forEach(d => { if (!seen.has(d)) { seen.add(d); ds.push(d); } });
      return { name: g.name, domains: ds };
    }).filter(g => g.domains.length);

    // Tach moi nhom thanh cac phan <=20 domain.
    const parts = [];
    raw.forEach(g => {
      const cks = chunk(g.domains, 20);
      cks.forEach((c, k) => parts.push({ rawName: g.name, part: cks.length > 1 ? (k + 1) : 0, domains: c }));
    });

    // Dat ten filter.
    const n = parts.length;
    const tpl = template || "{prefix} {i}/{n}";
    const pfx = prefix || "Batch";
    parts.forEach((p, idx) => {
      p.name = p.rawName
        ? (p.part ? (p.rawName + " (" + p.part + ")") : p.rawName)
        : tpl.replace(/\{prefix\}/g, pfx).replace(/\{i\}/g, idx + 1).replace(/\{n\}/g, n);
      delete p.rawName; delete p.part;
    });
    return parts;
  }

  // Ahrefs DR "tu" lay tu o "Ahrefs DR tu" (rong = khong dat). Mac dinh 6 = DR > 5.
  function getDrMin() {
    const v = elFmDrMin ? String(elFmDrMin.value).trim() : "";
    if (v === "") return "";
    const n = parseInt(v, 10);
    return isNaN(n) || n < 0 ? "" : String(n);
  }

  // Nho inject.js (MAIN world) dat field + luu 1 filter. Tra ve { ok, msg }.
  function saveFilterViaPage(id, name, domains, selectedFilter) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (d) => {
        if (settled) return; settled = true;
        window.removeEventListener("SZ_SAVE_FILTER_RESULT", onResult);
        clearTimeout(timer);
        resolve(d);
      };
      const onResult = (e) => {
        let d; try { d = JSON.parse(e.detail); } catch (err) { return; }
        if (!d || d.id !== id) return;
        done(d);
      };
      const timer = setTimeout(() => done({ ok: false, error: true, msg: "Timeout cho phan hoi tu trang." }), 20000);
      window.addEventListener("SZ_SAVE_FILTER_RESULT", onResult);
      window.dispatchEvent(new CustomEvent("SZ_SAVE_FILTER", {
        detail: JSON.stringify({ id, name, domains, selectedFilter: selectedFilter || "", drMin: getDrMin() })
      }));
    });
  }

  async function runFilterMaker() {
    if (fmState.running || state.running) return;
    if (!fmState.filters.length) { setStatus("Chua co filter nao — chon file & phan tich truoc.", "warn"); return; }

    const plan = buildPlan();
    const limit = Math.max(0, parseInt(elFmLimit && elFmLimit.value, 10) || 0);
    const ops = limit ? plan.ops.slice(0, limit) : plan.ops;
    const nUpd = ops.filter(o => o.type === "update").length;
    const nNew = ops.filter(o => o.type === "create").length;

    if (plan.mode !== "create") {
      if (!plan.pool.length) {
        setStatus("Khong doc duoc filter co san (hoac khong co filter nao khop 'Chi filter ten chua'). Reload trang roi thu lai.", "warn");
        return;
      }
      // Hoi truoc khi GHI DE (confirm that, chua bat che do tu dong dong confirm).
      const tg = ops.filter(o => o.type === "update").map(o => "  - " + o.target.name);
      const msg = "Se GHI DE " + nUpd + " filter co san" + (nNew ? " va TAO MOI " + nNew + " filter" : "") +
                  " theo file CSV.\nNoi dung cu cua cac filter bi ghi de se mat:\n" +
                  tg.slice(0, 20).join("\n") + (tg.length > 20 ? "\n  … +" + (tg.length - 20) + " filter" : "") +
                  "\n\nTiep tuc?";
      if (!confirm(msg)) { setStatus("Da huy.", "warn"); return; }
    }

    fmState.running = true;
    fmState.plan = plan;
    fmState.done = 0; fmState.ok = 0; fmState.fail = 0; fmState.skipped = 0;
    fmState.updated = 0; fmState.created = 0;
    fmState.total = ops.length;
    if (elFmLog) elFmLog.textContent = "";
    setAuto(true);   // phong khi co confirm() bung ra
    fmRefreshUI();

    const knownIds = new Set(getExistingFilters().map(x => x.id));
    let verified = plan.mode === "create";      // chi can kiem tra an toan khi ghi de

    try {
      for (let i = 0; i < ops.length; i++) {
        if (!fmState.running) { setStatus("Da dung.", "warn"); break; }
        const op = ops[i], f = op.f;

        if (op.type === "skip") {
          fmState.skipped += 1; fmState.done += 1;
          fmLog("⏭ " + f.name + " — " + (op.why || "bo qua"));
          fmRefreshUI();
          continue;
        }

        const isUpd = op.type === "update";
        const tgt = isUpd ? op.target.id : "";
        setStatus((isUpd ? "Cap nhat " : "Tao ") + (i + 1) + "/" + ops.length + ": " + f.name +
                  (isUpd && op.target.name !== normName(f.name) ? " (ghi de '" + op.target.name + "')" : "") +
                  " · " + f.domains.length + " domain...", "run");

        let res = await saveFilterViaPage("fm_" + Date.now() + "_" + i, f.name, f.domains, tgt);
        if (!res.ok && fmState.running) {                       // thu lai 1 lan
          await sleep(1000);
          res = await saveFilterViaPage("fm_" + Date.now() + "_r" + i, f.name, f.domains, tgt);
        }

        fmState.done += 1;
        if (res.ok) {
          fmState.ok += 1;
          if (isUpd) fmState.updated += 1; else fmState.created += 1;
        } else {
          fmState.fail += 1;
          fmLog("✗ " + f.name + " — " + (res.msg || res.error || "loi"));
        }
        fmRefreshUI();

        // KIEM TRA AN TOAN sau lan ghi de dau tien: neu server sinh ID filter moi -> ghi de khong
        // hoat dong (dang tao rac) -> dung ngay.
        if (isUpd && res.ok && !verified) {
          verified = true;
          setStatus("Kiem tra lan ghi de dau tien...", "run");
          const ids = await fetchServerFilterIds();
          if (ids) {
            const extra = Array.from(ids).filter(x => !knownIds.has(x));
            if (extra.length) {
              fmLog("⚠ Server tao filter MOI (ID " + extra.join(", ") + ") thay vi ghi de '" + op.target.name + "'. Da dung de tranh rac — xoa filter du nay & bao dev.");
              setStatus("DUNG: ghi de khong hoat dong (server tao filter moi). Xem log ben duoi.", "warn");
              fmState.running = false;
              break;
            }
            fmLog("✓ Ghi de OK (khong sinh filter moi) — chay tiep.");
          } else {
            fmLog("? Khong kiem tra duoc danh sach filter tu server — kiem tra tay sau khi chay.");
          }
        }
        await sleep(Math.max(200, fmState.delay));
      }
      if (fmState.running) {
        const left = plan.leftovers.length;
        setStatus("Xong: " + fmState.updated + " cap nhat, " + fmState.created + " tao moi, " +
                  fmState.skipped + " bo qua, " + fmState.fail + " loi / " + ops.length + "." +
                  (left && !limit ? " Con " + left + " filter co san khong dung toi (xem log)." : "") +
                  " Reload trang de thay thay doi.",
                  (fmState.fail ? "warn" : "done"));
        if (left && !limit) {
          fmLog("ℹ Filter co san KHONG duoc cap nhat (" + left + "): " +
                plan.leftovers.slice(0, 15).map(x => x.name).join(" | ") + (left > 15 ? " …" : ""));
        }
      }
    } catch (err) {
      console.error("[SZ FilterMaker]", err);
      setStatus("Loi: " + ((err && err.message) || err), "warn");
    } finally {
      fmState.running = false;
      setAuto(false);
      fmRefreshUI();
    }
  }

  // Nho inject.js nap 1 filter co san, sua vai o, luu de. Tra ve { ok, skipped?, msg }.
  function patchFilterViaPage(id, target, set, flags) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (d) => {
        if (settled) return; settled = true;
        window.removeEventListener("SZ_PATCH_FILTER_RESULT", onResult);
        clearTimeout(timer); resolve(d);
      };
      const onResult = (e) => {
        let d; try { d = JSON.parse(e.detail); } catch (err) { return; }
        if (d && d.id === id) done(d);
      };
      const timer = setTimeout(() => done({ ok: false, msg: "Timeout cho phan hoi tu trang." }), 25000);
      window.addEventListener("SZ_PATCH_FILTER_RESULT", onResult);
      window.dispatchEvent(new CustomEvent("SZ_PATCH_FILTER", { detail: JSON.stringify({
        id, filterId: target.id, name: target.raw || target.name,
        isDefault: !!flags.isDefault, sendEmail: !!flags.sendEmail, set, onlyIfLower: true
      }) }));
    });
  }

  // Co "mac dinh" / "gui email" hien tai cua tung filter (bang trong modal Load) -> giu nguyen khi luu de.
  function filterFlags(filterId) {
    const tr = qs('#load-filter-modal tr[data-id="' + filterId + '"]');
    return {
      isDefault: !!(tr && tr.querySelector('input[name="filter_is_default"]:checked')),
      sendEmail: !!(tr && tr.querySelector('input[name="filter_send_email"]:checked'))
    };
  }

  // Ap Ahrefs DR "tu" cho MOI filter co san (loc theo ten chua). Chi sua o DR, giu nguyen
  // Include Domains / Source / moi thiet lap khac. Filter da co DR tu >= nguong thi bo qua.
  async function runPatchDr() {
    if (fmState.running || state.running) return;
    const drMin = getDrMin();
    if (drMin === "") { setStatus("Nhap 'Ahrefs DR tu' truoc (vd 6 = DR > 5).", "warn"); return; }
    const kw = normName(elFmPatchMatch ? elFmPatchMatch.value : "").toLowerCase();
    const list = getExistingFilters().filter(x => !kw || x.name.toLowerCase().includes(kw));
    if (!list.length) { setStatus("Khong co filter nao khop. Reload trang roi thu lai.", "warn"); return; }

    const names = list.map(x => "  - " + x.name);
    if (!confirm("Dat Ahrefs DR tu = " + drMin + " cho " + list.length + " filter" +
                 (kw ? " (ten chua '" + kw + "')" : " (TAT CA)") + ".\n" +
                 "Chi sua o DR; filter da co DR tu >= " + drMin + " se bo qua.\n" +
                 names.slice(0, 20).join("\n") + (names.length > 20 ? "\n  … +" + (names.length - 20) + " filter" : "") +
                 "\n\nTiep tuc?")) { setStatus("Da huy.", "warn"); return; }

    fmState.running = true;
    fmState.done = 0; fmState.total = list.length;
    let ok = 0, skip = 0, fail = 0;
    if (elFmLog) elFmLog.textContent = "";
    setAuto(true);
    fmRefreshUI();
    const knownIds = new Set(getExistingFilters().map(x => x.id));
    let verified = false;
    const set = { "Filter[ahrefs_dr_from]": drMin };

    try {
      for (let i = 0; i < list.length; i++) {
        if (!fmState.running) { setStatus("Da dung.", "warn"); break; }
        const t = list[i];
        setStatus("DR " + (i + 1) + "/" + list.length + ": " + t.name + "...", "run");
        let res = await patchFilterViaPage("pd_" + Date.now() + "_" + i, t, set, filterFlags(t.id));
        if (!res.ok && fmState.running) {
          await sleep(1000);
          res = await patchFilterViaPage("pd_" + Date.now() + "_r" + i, t, set, filterFlags(t.id));
        }
        fmState.done += 1;
        if (res.ok && res.skipped) { skip += 1; fmLog("⏭ " + t.name + " — " + res.msg); }
        else if (res.ok) ok += 1;
        else { fail += 1; fmLog("✗ " + t.name + " — " + (res.msg || "loi")); }
        fmRefreshUI();

        // An toan: sau lan luu de dau tien, kiem tra server khong sinh filter moi.
        if (res.ok && !res.skipped && !verified) {
          verified = true;
          const ids = await fetchServerFilterIds();
          if (ids) {
            const extra = Array.from(ids).filter(x => !knownIds.has(x));
            if (extra.length) {
              fmLog("⚠ Server tao filter MOI (ID " + extra.join(", ") + ") thay vi ghi de '" + t.name + "'. Da dung.");
              setStatus("DUNG: luu de khong hoat dong (server tao filter moi). Xem log.", "warn");
              fmState.running = false;
              break;
            }
            fmLog("✓ Luu de OK (khong sinh filter moi) — chay tiep.");
          }
        }
        await sleep(Math.max(200, fmState.delay));
      }
      if (fmState.running) {
        setStatus("Xong DR >= " + drMin + ": " + ok + " cap nhat, " + skip + " bo qua (da co), " + fail +
                  " loi / " + list.length + ". Reload trang de thay thay doi.", fail ? "warn" : "done");
      }
    } catch (err) {
      console.error("[SZ PatchDR]", err);
      setStatus("Loi: " + ((err && err.message) || err), "warn");
    } finally {
      fmState.running = false;
      setAuto(false);
      fmRefreshUI();
    }
  }

  function fmLog(msg) {
    if (!elFmLog) return;
    const line = document.createElement("div");
    line.textContent = msg;
    elFmLog.appendChild(line);
    elFmLog.scrollTop = elFmLog.scrollHeight;
  }

  // Doc lai file da nap + rebuild danh sach filter theo prefix/mau ten hien tai.
  function fmReparse() {
    if (!fmState.rawText) return;
    fmState.filters = buildFilters(
      fmState.rawText,
      (elFmPrefix && elFmPrefix.value.trim()) || "",
      (elFmTpl && elFmTpl.value.trim()) || ""
    );
    fmRenderInfo();
    fmRefreshUI();
  }

  function fmRenderInfo() {
    if (!elFmInfo) return;
    const fs = fmState.filters;
    if (!fs.length) { elFmInfo.textContent = fmState.rawText ? "Khong tim thay domain nao trong file." : "Chua chon file."; return; }
    const total = fs.reduce((s, f) => s + f.domains.length, 0);
    const plan = buildPlan();
    const cnt = (t) => plan.ops.filter(o => o.type === t).length;
    let head = fs.length + " filter · " + total + " domain";
    let lines;
    if (plan.mode === "create") {
      const dup = cnt("skip");
      if (dup) head += "\n⏭ " + dup + " filter da ton tai → se bo qua (" + cnt("create") + " se tao moi)";
      lines = fs.slice(0, 3).map(f => "• " + f.name + " (" + f.domains.length + ")");
    } else {
      head += "\nFilter co san khop: " + plan.pool.length +
              "\n✎ Ghi de " + cnt("update") + " · ＋ Tao moi " + cnt("create") + " · ⏭ Bo qua " + cnt("skip") +
              (plan.leftovers.length ? "\nℹ " + plan.leftovers.length + " filter co san khong dung toi (giu nguyen)" : "");
      lines = plan.ops.slice(0, 3).map(o =>
        o.type === "update" ? "✎ " + o.target.name + (o.target.name !== normName(o.f.name) ? " → " + o.f.name : "") + " (" + o.f.domains.length + ")"
        : o.type === "create" ? "＋ " + o.f.name + " (" + o.f.domains.length + ")"
        : "⏭ " + o.f.name);
    }
    const more = fs.length > 3 ? "\n… +" + (fs.length - 3) + " filter nua" : "";
    elFmInfo.textContent = head + "\n" + lines.join("\n") + more;
  }

  function fmRefreshUI() {
    if (!elFmRun) return;
    const busy = fmState.running || state.running;
    elFmRun.disabled = busy || !fmState.filters.length;
    elFmStop.disabled = !fmState.running;
    if (elFmFile) elFmFile.disabled = busy;
    if (elFmPrefix) elFmPrefix.disabled = busy;
    if (elFmTpl) elFmTpl.disabled = busy;
    if (elFmDelay) elFmDelay.disabled = busy;
    [elFmMode, elFmMatch, elFmCreateExtra, elFmLimit, elFmSkipDup, elFmDrMin, elFmPatchMatch].forEach(el => { if (el) el.disabled = busy; });
    if (elFmPatch) elFmPatch.disabled = busy;
    const upd = elFmMode && elFmMode.value !== "create";
    if (fmState.running) {
      elFmRun.textContent = "▶ Dang chay " + fmState.done + "/" + (fmState.total || fmState.filters.length) + "…";
    } else {
      elFmRun.textContent = upd ? "▶ Cap nhat filter" : "▶ Tao & Luu filter";
    }
  }

  // ---------- GIAO DIEN (panel noi) ----------
  let elPanel, elStatus, elStart, elStop, elDelay, elMax, elCount, elCollected;
  let elFmFile, elFmPrefix, elFmTpl, elFmDelay, elFmInfo, elFmRun, elFmStop, elFmLog, elFmBody, elFmToggle, elFmSkipDup;
  let elFmMode, elFmMatch, elFmCreateExtra, elFmLimit, elFmDrMin, elFmPatch, elFmPatchMatch;

  function buildUI() {
    elPanel = document.createElement("div");
    elPanel.id = "sz-auto-panel";
    elPanel.innerHTML = `
      <div class="sz-head">
        <span class="sz-title">SpamZilla Auto Reviewed</span>
        <span class="sz-min" title="Thu gon">–</span>
      </div>
      <div class="sz-body">
        <div class="sz-row">
          <button id="sz-start" class="sz-btn sz-go">▶ Bat dau (filter nay)</button>
          <button id="sz-stop" class="sz-btn sz-stop" disabled>■ Dung</button>
        </div>
        <div class="sz-row">
          <button id="sz-all" class="sz-btn sz-all">⏩ Duyet TAT CA filter</button>
        </div>
        <div class="sz-row">
          <button id="sz-save" class="sz-btn sz-save">💾 Luu TXT</button>
          <button id="sz-copy" class="sz-btn sz-copy">⧉ Copy trang</button>
        </div>
        <div class="sz-row">
          <button id="sz-clear" class="sz-btn sz-clear">🗑 Xoa bo nho</button>
          <button id="sz-logf" class="sz-btn sz-logf">🔎 Log filter</button>
        </div>
        <div class="sz-row sz-cfg">
          <label>Nghi (ms)
            <input id="sz-delay" type="number" min="200" step="100" value="1200">
          </label>
          <label>Gioi han lan (0=∞)
            <input id="sz-max" type="number" min="0" step="1" value="0">
          </label>
        </div>
        <div id="sz-collected" class="sz-count">Bo nho: 0 domain</div>
        <div id="sz-count" class="sz-count">Da review: 0 lan · 0 domain</div>
        <div id="sz-status" class="sz-status sz-idle">San sang.</div>
        <div class="sz-sep"></div>
        <div id="sz-fm-toggle" class="sz-fm-head">▸ Tao Filter tu CSV</div>
        <div id="sz-fm-body" class="sz-fm-body">
          <div class="sz-row">
            <input id="sz-fm-file" type="file" accept=".csv,.txt" class="sz-file">
          </div>
          <div class="sz-row sz-cfg">
            <label>Prefix ten
              <input id="sz-fm-prefix" type="text" placeholder="Batch">
            </label>
            <label>Nghi (ms)
              <input id="sz-fm-delay" type="number" min="200" step="100" value="800">
            </label>
          </div>
          <div class="sz-row sz-cfg">
            <label>Mau ten (CSV phang) — {prefix} {i} {n}
              <input id="sz-fm-tpl" type="text" value="{prefix} {i}/{n}">
            </label>
          </div>
          <div class="sz-row sz-cfg">
            <label>Ahrefs DR tu (6 = DR &gt; 5, trong = bo qua)
              <input id="sz-fm-drmin" type="number" min="0" step="1" value="6">
            </label>
          </div>
          <div class="sz-row sz-cfg">
            <label>Che do
              <select id="sz-fm-mode">
                <option value="create">Tao moi (bo qua trung ten)</option>
                <option value="order">Cap nhat LAN LUOT filter co san</option>
                <option value="byname">Cap nhat filter TRUNG TEN</option>
              </select>
            </label>
          </div>
          <div class="sz-row sz-only-create">
            <label class="sz-chk"><input id="sz-fm-skipdup" type="checkbox" checked> Bo qua filter trung ten</label>
          </div>
          <div class="sz-row sz-cfg sz-only-update">
            <label>Chi filter ten chua (trong = tat ca)
              <input id="sz-fm-match" type="text" placeholder="vd: Batch">
            </label>
          </div>
          <div class="sz-row sz-only-update">
            <label class="sz-chk"><input id="sz-fm-createextra" type="checkbox" checked> Tao moi neu CSV nhieu hon</label>
          </div>
          <div class="sz-row sz-cfg">
            <label>Chay toi da N filter dau (0 = het, dung de thu)
              <input id="sz-fm-limit" type="number" min="0" step="1" value="0">
            </label>
          </div>
          <div id="sz-fm-info" class="sz-count sz-pre">Chua chon file.</div>
          <div class="sz-row">
            <button id="sz-fm-run" class="sz-btn sz-go" disabled>▶ Tao &amp; Luu filter</button>
            <button id="sz-fm-stop" class="sz-btn sz-stop" disabled>■ Dung</button>
          </div>
          <div class="sz-sep"></div>
          <div class="sz-row sz-cfg">
            <label>Ap DR cho filter CO SAN — ten chua (trong = tat ca)
              <input id="sz-fm-patchmatch" type="text" placeholder="vd: Batch">
            </label>
          </div>
          <div class="sz-row">
            <button id="sz-fm-patch" class="sz-btn sz-all">🔧 Ap DR cho filter co san</button>
          </div>
          <div id="sz-fm-log" class="sz-fm-log"></div>
        </div>
      </div>
    `;
    document.body.appendChild(elPanel);

    const css = document.createElement("style");
    css.textContent = `
      #sz-auto-panel{position:fixed;right:16px;bottom:16px;z-index:2147483647;
        width:270px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;
        background:#1f2430;color:#e8edf4;border:1px solid #3a4150;border-radius:10px;
        box-shadow:0 8px 26px rgba(0,0,0,.4);overflow:hidden;font-size:13px}
      #sz-auto-panel .sz-head{display:flex;justify-content:space-between;align-items:center;
        padding:9px 12px;background:#161b24;cursor:default;user-select:none}
      #sz-auto-panel .sz-title{font-weight:600;font-size:13px;letter-spacing:.2px}
      #sz-auto-panel .sz-min{cursor:pointer;font-weight:700;padding:0 6px;opacity:.7}
      #sz-auto-panel .sz-min:hover{opacity:1}
      #sz-auto-panel .sz-body{padding:11px 12px;display:flex;flex-direction:column;gap:9px}
      #sz-auto-panel .sz-row{display:flex;gap:8px}
      #sz-auto-panel .sz-btn{flex:1;border:0;border-radius:7px;padding:8px 6px;font-size:12.5px;
        font-weight:600;cursor:pointer;color:#fff}
      #sz-auto-panel .sz-go{background:#2f9e44}
      #sz-auto-panel .sz-go:hover{background:#37b24d}
      #sz-auto-panel .sz-all{background:#7048e8}
      #sz-auto-panel .sz-all:hover{background:#845ef7}
      #sz-auto-panel .sz-stop{background:#495057}
      #sz-auto-panel .sz-stop:not([disabled]){background:#e03131}
      #sz-auto-panel .sz-stop:not([disabled]):hover{background:#f03e3e}
      #sz-auto-panel .sz-save{background:#0ca678}
      #sz-auto-panel .sz-save:hover{background:#12b886}
      #sz-auto-panel .sz-copy{background:#1971c2}
      #sz-auto-panel .sz-copy:hover{background:#1c7ed6}
      #sz-auto-panel .sz-clear{background:#5c5f66}
      #sz-auto-panel .sz-clear:hover{background:#6c6f76}
      #sz-auto-panel .sz-logf{background:#5c5f66}
      #sz-auto-panel .sz-logf:hover{background:#6c6f76}
      #sz-auto-panel .sz-btn[disabled]{opacity:.5;cursor:not-allowed}
      #sz-auto-panel .sz-cfg{gap:8px}
      #sz-auto-panel .sz-cfg label{flex:1;display:flex;flex-direction:column;gap:3px;
        font-size:11px;color:#aeb6c4}
      #sz-auto-panel .sz-cfg input{background:#11151c;border:1px solid #3a4150;color:#e8edf4;
        border-radius:6px;padding:5px 6px;font-size:12px;width:100%;box-sizing:border-box}
      #sz-auto-panel .sz-count{font-size:12px;color:#9aa4b2}
      #sz-auto-panel #sz-collected{color:#63e6be;font-weight:600}
      #sz-auto-panel .sz-status{font-size:12px;padding:7px 9px;border-radius:6px;line-height:1.4;
        word-break:break-word}
      #sz-auto-panel .sz-idle{background:#222a36;color:#aeb6c4}
      #sz-auto-panel .sz-run{background:#1c3b2e;color:#69db7c}
      #sz-auto-panel .sz-done{background:#1c2f3b;color:#74c0fc}
      #sz-auto-panel .sz-warn{background:#3b2420;color:#ffa94d}
      #sz-auto-panel.sz-collapsed .sz-body{display:none}
      #sz-auto-panel .sz-sep{height:1px;background:#3a4150;margin:2px 0}
      #sz-auto-panel .sz-fm-head{cursor:pointer;font-weight:600;font-size:12.5px;color:#d0bfff;
        user-select:none;padding:2px 0}
      #sz-auto-panel .sz-fm-head:hover{color:#e5dbff}
      #sz-auto-panel .sz-fm-body{display:none;flex-direction:column;gap:9px}
      #sz-auto-panel.sz-fm-open .sz-fm-body{display:flex}
      #sz-auto-panel .sz-file{flex:1;font-size:11px;color:#aeb6c4;background:#11151c;
        border:1px solid #3a4150;border-radius:6px;padding:5px 6px;box-sizing:border-box;max-width:100%}
      #sz-auto-panel .sz-file::-webkit-file-upload-button{background:#3a4150;color:#e8edf4;
        border:0;border-radius:5px;padding:4px 8px;font-size:11px;cursor:pointer;margin-right:6px}
      #sz-auto-panel .sz-pre{white-space:pre-line;line-height:1.4}
      #sz-auto-panel .sz-chk{display:flex;align-items:center;gap:6px;font-size:12px;color:#aeb6c4;cursor:pointer}
      #sz-auto-panel .sz-chk input{margin:0}
      #sz-auto-panel .sz-cfg select{background:#11151c;border:1px solid #3a4150;color:#e8edf4;
        border-radius:6px;padding:5px 6px;font-size:12px;width:100%;box-sizing:border-box}
      #sz-auto-panel .sz-only-update{display:none}
      #sz-auto-panel.sz-fm-upd .sz-only-update{display:flex}
      #sz-auto-panel.sz-fm-upd .sz-only-create{display:none}
      #sz-auto-panel .sz-fm-log{font-size:11px;color:#ffa8a8;max-height:96px;overflow-y:auto;
        line-height:1.4;word-break:break-word}
    `;
    document.head.appendChild(css);

    elStatus    = qs("#sz-status");
    elStart     = qs("#sz-start");
    elStop      = qs("#sz-stop");
    elDelay     = qs("#sz-delay");
    elMax       = qs("#sz-max");
    elCount     = qs("#sz-count");
    elCollected = qs("#sz-collected");

    function startSingle() {
      if (state.running) return;
      state.delay = Math.max(200, parseInt(elDelay.value, 10) || 1200);
      state.maxBatches = Math.max(0, parseInt(elMax.value, 10) || 0);
      state.seen.clear();
      run();
    }
    function startAll() {
      if (state.running) return;
      state.delay = Math.max(200, parseInt(elDelay.value, 10) || 1200);
      state.maxBatches = Math.max(0, parseInt(elMax.value, 10) || 0);
      state.seen.clear();
      runAllFilters();
    }

    elStart.addEventListener("click", startSingle);
    qs("#sz-all").addEventListener("click", startAll);
    elStop.addEventListener("click", stop);
    qs("#sz-save").addEventListener("click", downloadTxt);
    qs("#sz-copy").addEventListener("click", copyDomains);
    qs("#sz-clear").addEventListener("click", clearCollected);
    qs("#sz-logf").addEventListener("click", logFilterCandidates);
    elPanel.querySelector(".sz-min").addEventListener("click", () => {
      elPanel.classList.toggle("sz-collapsed");
    });

    // --- Tao Filter tu CSV ---
    elFmFile   = qs("#sz-fm-file");
    elFmPrefix = qs("#sz-fm-prefix");
    elFmTpl    = qs("#sz-fm-tpl");
    elFmDelay  = qs("#sz-fm-delay");
    elFmInfo   = qs("#sz-fm-info");
    elFmRun    = qs("#sz-fm-run");
    elFmStop   = qs("#sz-fm-stop");
    elFmLog    = qs("#sz-fm-log");
    elFmBody   = qs("#sz-fm-body");
    elFmToggle = qs("#sz-fm-toggle");
    elFmSkipDup = qs("#sz-fm-skipdup");
    elFmMode    = qs("#sz-fm-mode");
    elFmMatch   = qs("#sz-fm-match");
    elFmCreateExtra = qs("#sz-fm-createextra");
    elFmLimit   = qs("#sz-fm-limit");
    elFmDrMin   = qs("#sz-fm-drmin");
    elFmPatch   = qs("#sz-fm-patch");
    elFmPatchMatch = qs("#sz-fm-patchmatch");

    elFmToggle.addEventListener("click", () => {
      const open = elPanel.classList.toggle("sz-fm-open");
      elFmToggle.textContent = (open ? "▾" : "▸") + " Tao Filter tu CSV";
    });

    elFmFile.addEventListener("change", () => {
      const file = elFmFile.files && elFmFile.files[0];
      if (!file) return;
      if (!elFmPrefix.value) elFmPrefix.value = file.name.replace(/\.[^.]+$/, "");
      const reader = new FileReader();
      reader.onload = () => { fmState.rawText = String(reader.result || ""); fmReparse(); };
      reader.onerror = () => setStatus("Khong doc duoc file.", "warn");
      reader.readAsText(file);
    });
    elFmPrefix.addEventListener("input", fmReparse);
    elFmTpl.addEventListener("input", fmReparse);
    elFmSkipDup.addEventListener("change", fmRenderInfo);
    elFmMode.addEventListener("change", () => {
      elPanel.classList.toggle("sz-fm-upd", elFmMode.value !== "create");
      fmRenderInfo(); fmRefreshUI();
    });
    elFmMatch.addEventListener("input", fmRenderInfo);
    elFmCreateExtra.addEventListener("change", fmRenderInfo);
    elFmDelay.addEventListener("change", () => {
      fmState.delay = Math.max(200, parseInt(elFmDelay.value, 10) || 800);
    });
    elFmRun.addEventListener("click", () => {
      fmState.delay = Math.max(200, parseInt(elFmDelay.value, 10) || 800);
      runFilterMaker();
    });
    elFmStop.addEventListener("click", () => { fmState.running = false; });
    elFmPatch.addEventListener("click", () => {
      fmState.delay = Math.max(200, parseInt(elFmDelay.value, 10) || 800);
      runPatchDr();
    });

    loadCollected();   // khoi phuc bo nho domain da gom
  }

  function setStatus(msg, kind) {
    if (!elStatus) return;
    elStatus.textContent = msg;
    elStatus.className = "sz-status " + ({
      run: "sz-run", done: "sz-done", warn: "sz-warn"
    }[kind] || "sz-idle");
  }

  function refreshUI() {
    if (!elStart) return;
    const busy = state.running;
    elStart.disabled = busy;
    elStop.disabled  = !busy;
    elDelay.disabled = busy;
    elMax.disabled   = busy;
    qs("#sz-all").disabled = busy;
    elCount.textContent = "Da review: " + state.processed + " lan · " +
                          state.domainsDone + " domain";
    elCollected.textContent = "Bo nho: " + state.collected.size + " domain";
    fmRefreshUI();   // dong bo trang thai nut Tao Filter khi review dang chay
  }

  // Khoi tao
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", buildUI);
  } else {
    buildUI();
  }
})();
