// Chọn mốc Wayback và đọc nội dung GỐC của từng mốc.
import * as cheerio from 'cheerio';

import { isRefusal } from './pace.js';

const ts = (s) => String(s.timestamp);
const hostOf = (u) => { try { return new URL(/^https?:/i.test(u) ? u : `http://${u}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
export const sameSite = (a, b) => !!a && !!b && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`));

/** Từ năm này trở đi lấy dày: domain thường bị spam sau khi chủ gốc bỏ. */
export const RECENT_FROM = '2021';

/**
 * Trước RECENT_FROM: mỗi năm 1 mốc (giữa năm). Từ RECENT_FROM: mỗi tháng lấy mọi nội dung
 * KHÁC NHAU (theo digest), quá trần thì rải đều. Luôn có mốc mới nhất.
 * Mốc trùng nội dung không tải lại nhưng được ghi vào `seen` của mốc đã chọn, để biết
 * giai đoạn đó đã được xem (không bị coi là khoảng trống).
 */
export function pickSnapshots(all, max) {
    const sorted = [...all].sort((a, b) => ts(a).localeCompare(ts(b)));
    if (!sorted.length) return [];
    const byDigest = new Map();
    const picks = [];
    const add = (s) => {
        // Chuyển hướng có digest giống nhau dù đích khác nhau → không gộp.
        const key = s.digest && !/^3/.test(s.status || '') ? s.digest : null;
        const old = key && byDigest.get(key);
        if (old) { if (ts(old) !== ts(s)) old.seen.push(ts(s)); return; }
        const p = { ...s, seen: [] };
        if (key) byDigest.set(key, p);
        picks.push(p);
    };
    const old = new Map();
    const months = new Map();
    for (const s of sorted) {
        const [map, k] = ts(s) < RECENT_FROM ? [old, ts(s).slice(0, 4)] : [months, ts(s).slice(0, 6)];
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(s);
    }
    for (const list of old.values()) add(list[Math.floor(list.length / 2)]);
    for (const list of months.values()) {
        const inMonth = new Set();
        for (const s of list) {
            const k = `${s.digest}|${s.status}`;
            if (inMonth.has(k)) continue;
            inMonth.add(k);
            add(s);
        }
    }
    const last = sorted[sorted.length - 1];
    if (!picks.some((p) => ts(p) === ts(last) || p.seen.includes(ts(last)))) add(last);
    if (picks.length <= max) return picks;
    // Vượt trần: bỏ bớt mốc cũ trước (giữ tối đa 1/4), còn lại rải đều giai đoạn gần đây.
    const spread = (list, n) => (list.length <= n ? list : [...new Set(Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / Math.max(1, n - 1))]))]);
    const recent = picks.filter((p) => ts(p) >= RECENT_FROM);
    const before = spread(picks.filter((p) => ts(p) < RECENT_FROM), Math.max(1, Math.floor(max / 4)));
    return [...before, ...spread(recent, max - before.length)];
}

/** Giải mã đúng bảng mã (GBK, Big5, windows-1258…): sai bảng mã thì AI không nhận ra chữ. */
export function decodeHtml(buf, contentType = '') {
    const head = buf.subarray(0, 4096).toString('latin1');
    const cs = (/charset=["']?([\w-]+)/i.exec(contentType) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1] || 'utf-8';
    try { return new TextDecoder(cs).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

const isArchivePage = (title, text) => /^(internet archive|wayback machine)\b/i.test(title)
    || /The Wayback Machine is an initiative of the Internet Archive/i.test(text)
    || /Wayback Machine (has not archived|doesn.t have) that (URL|page)/i.test(text);

// Mã đếm lượt xem, thư viện dùng chung: không phải đích chuyển hướng.
const NOT_TARGET = /(^|\.)(baidu\.com|bdstatic\.com|google[\w-]*\.com|gstatic\.com|googleapis\.com|cnzz\.com|51\.la|statcounter\.com|facebook\.(com|net)|cloudflare(insights)?\.com|jquery\.com|jsdelivr\.net|bootstrapcdn\.com|w3\.org|schema\.org|archive\.org|sentry\.io|jsjiami\.com|clarity\.ms|hs-scripts\.com)$/;
const JUMP_TITLE = /跳转|跳轉|正在进入|\bredirecting\b/i;
// Trang giữ chỗ chạy quảng cáo (ParkingCrew, Sedo…): địa chỉ trong mã là của nhà quảng cáo, không phải đích chuyển hướng.
const PARKED = /data-adblockkey=|google\.com\/adsense\/domains\/caf\.js|parkingcrew\.net|sedoparking\.com|bodis\.com|[?&]prvtof=/i;
// Chợ tên miền: trang đích liệt kê tên đang bán, chữ trong đó không nói gì về tên đang xét.
const MARKET = /(^|\.)(atom\.com|squadhelp\.com|hugedomains\.com|afternic\.com|sedo\.com|dan\.com|buydomains\.com|brandbucket\.com|domainmarket\.com|expireddomains\.com|halloffamedomains\.com|uniregistry\.com)$/;
const HIDDEN = /display\s*:\s*none|visibility\s*:\s*hidden|text-indent\s*:\s*-\d{3,}|(?:left|top)\s*:\s*-\d{3,}|font-size\s*:\s*0(?![.\d])|opacity\s*:\s*0(?![.\d])/i;
/** Trang ít chữ hơn mức này thì địa chỉ nằm trong mã JavaScript mới đáng coi là đích chuyển hướng. */
const SHORT_TEXT = 400;

/** Chữ hiển thị + địa chỉ mà trang nhúng/chuyển tới bằng meta refresh, iframe, JavaScript + link ẩn. home: tên miền đang xét. */
export function extractPage(html, home = '') {
    const parked = PARKED.test(html);
    const $ = cheerio.load(html);
    const links = new Set();
    $('meta[http-equiv]').each((_, el) => {
        if (/refresh/i.test($(el).attr('http-equiv') || '')) {
            const u = /url\s*=\s*["']?([^"';\s]+)/i.exec($(el).attr('content') || '');
            if (u) links.add(u[1]);
        }
    });
    $('iframe[src],frame[src]').each((_, el) => links.add($(el).attr('src')));
    const code = $('script').map((_, el) => $(el).text()).get().join('\n');
    for (const m of code.matchAll(/location(?:\.href)?\s*(?:=|\.replace\(|\.assign\()\s*["']([^"']+)["']/g)) links.add(m[1]);
    // Tiêu đề do script đặt (ownersmanualpdf.com 04/2024: không có <title>, tên sàn nằm trong document.title).
    const scriptTitles = [...code.matchAll(/document\.title\s*=\s*(["'`])(.{1,200}?)\1/g)].map((m) => m[2].trim());
    const title = [...new Set([$('title').first().text().trim(), ...scriptTitles])].filter(Boolean).join(' | ').slice(0, 500);
    const hiddenLinks = new Set();
    // Ẩn bằng style tại chỗ, hoặc bằng lớp CSS khai trong trang (invitationtoprayer.org 10/2025: .hidden-text { left: -9999px }).
    const css = $('style').map((_, el) => $(el).text()).get().join('\n');
    const classes = new Set([...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => HIDDEN.test(m[2])).flatMap((m) => m[1].split(',').map((x) => /^\s*[a-z]*\.([\w-]+)\s*$/i.exec(x)?.[1])).filter(Boolean));
    $('[style],[hidden],[class]').each((_, el) => {
        const byClass = ($(el).attr('class') || '').split(/\s+/).some((c) => classes.has(c));
        if (!byClass && $(el).attr('hidden') === undefined && !HIDDEN.test($(el).attr('style') || '')) return;
        $(el).find('a[href]').addBack('a[href]').each((__, a) => {
            const href = $(a).attr('href');
            if (/^(https?:)?\/\//i.test(href) && !sameSite(hostOf(href.replace(/^\/\//, 'http://')), home)) hiddenLinks.add(`${$(a).text().replace(/\s+/g, ' ').trim().slice(0, 80)} → ${href.slice(0, 120)}`);
        });
    });
    const lang = ($('html').attr('lang') || '').trim().slice(0, 20) || null;
    const meta = $('meta[name="description"]').attr('content') || '';
    $('script,style,noscript,template').remove();
    const bodyText = `${meta} ${$('body').text()}`.replace(/\s+/g, ' ').trim().slice(0, 5000);
    // Trang ít chữ mà mã gán location bằng biến (domain = Array("https://265552.com", ...)) hoặc bị làm rối:
    // lấy mọi địa chỉ ngoài trong mã, và mã giới thiệu kiểu /register?id=19751970.
    const jump = JUMP_TITLE.test(title) && bodyText.length < SHORT_TEXT;
    if (!parked && bodyText.length < SHORT_TEXT && (jump || /\blocation\b/.test(code))) {
        for (const m of code.matchAll(/https?:\/\/[^\s"'`<>\\)]+/g)) if (/\.[a-z0-9-]{2,}$/.test(hostOf(m[0])) && !NOT_TARGET.test(hostOf(m[0])) && !/\.(m?js|css)$/i.test(m[0])) links.add(m[0]);
        for (const m of code.matchAll(/["'](\/[^"'\s]*\b(?:register|reg|signup|agent)\b[^"'\s]*[?&=][^"'\s]*)["']/gi)) links.add(m[1]);
    }
    const all = [...links].filter((l) => l && !/^(about:|javascript:)/i.test(l));
    // Trang tự chuyển về chính nó không phải chuyển đi đâu; "/lander" là trang đỗ tên miền của GoDaddy/Afternic.
    const lander = bodyText.length < SHORT_TEXT && all.some((l) => /^\/lander\b/.test(l));
    return { title, lang, bodyText, jump, parked: parked || lander, hiddenLinks: [...hiddenLinks].slice(0, 20), links: all.filter((l) => !/^https?:/i.test(l) || !sameSite(hostOf(l), home)).slice(0, 10) };
}

/**
 * Đọc 1 mốc ở chế độ `id_` (bản gốc, không khung Wayback), tự đi theo chuyển hướng.
 * request(url) → { statusCode, headers, body: Buffer }.
 * Trả { success, pageType, title, bodyText, redirectedTo, snapshotUrl }.
 *   pageType: site | redirect | parked | error | empty | archive
 */
export async function readSnapshot({ original, timestamp, request, maxHops = 6 }) {
    const home = hostOf(original);
    let target = /^https?:/i.test(original) ? original : `http://${original}`;
    let url = `https://web.archive.org/web/${timestamp}id_/${target}`;
    const snapshotUrl = `https://web.archive.org/web/${timestamp}/${target}`;
    const visited = new Set();
    const away = () => (sameSite(hostOf(target), home) ? null : target);
    // Không đọc được trang đích thì vẫn đưa địa chỉ đích cho AI xét (vd platincasino.com).
    const onlyTarget = () => ({ success: true, pageType: 'redirect', title: '', bodyText: away() ? `[Redirects to: ${away()}]` : '', redirectedTo: away(), snapshotUrl });

    for (let hop = 0; hop <= maxHops; hop++) {
        if (visited.has(url)) return onlyTarget();
        visited.add(url);
        const res = await request(url);
        const h = res.headers || {};
        if (isRefusal(res.statusCode) && !h['x-archive-orig-date'] && !h['memento-datetime']) return { success: false, refused: true, retryAfter: h['retry-after'], snapshotUrl, reason: `HTTP ${res.statusCode}` };

        if (res.statusCode >= 300 && res.statusCode < 400 && h.location) {
            const abs = new URL(h.location, url).href;
            const m = /^https?:\/\/web\.archive\.org\/web\/(\d+)(?:[a-z]{2}_)?\/(.+)$/i.exec(abs);
            const [nextTs, nextTarget] = m ? [m[1], m[2]] : [timestamp, abs];
            // Mốc gần nhất của trang ĐÍCH cách quá xa thì không nói lên gì về lúc đó.
            const drift = Math.abs(Number(nextTs.slice(0, 4)) * 12 + Number(nextTs.slice(4, 6)) - Number(timestamp.slice(0, 4)) * 12 - Number(timestamp.slice(4, 6)));
            target = /^https?:/i.test(nextTarget) ? nextTarget : `http://${nextTarget}`;
            if (drift > 6) return onlyTarget();
            url = `https://web.archive.org/web/${nextTs}id_/${target}`;
            continue;
        }
        const { title, lang, bodyText, links, hiddenLinks, jump, parked } = extractPage(decodeHtml(res.body, h['content-type']), hostOf(target));
        const redirectedTo = away();
        const out = { success: true, title, lang, redirectedTo, hiddenLinks, snapshotUrl };
        out.bodyText = [redirectedTo && `[Redirects to: ${redirectedTo}]`, links.length && `[Embedded/redirect URLs: ${links.join(' , ')}]`, hiddenLinks.length && `[Hidden links: ${hiddenLinks.join(' , ').slice(0, 1200)}]`, bodyText].filter(Boolean).join(' ');
        if (isArchivePage(title, bodyText)) return { ...out, title: '', bodyText: redirectedTo ? `[Redirects to: ${redirectedTo}]` : '', pageType: redirectedTo ? 'redirect' : 'archive' };
        if (res.statusCode >= 400) return { ...out, pageType: redirectedTo ? 'redirect' : 'error' };
        if (redirectedTo && MARKET.test(hostOf(redirectedTo))) return { ...out, title: '', hiddenLinks: [], bodyText: `[Redirects to domain marketplace: ${redirectedTo}]`, pageType: 'parked' };
        if (parked && !redirectedTo) return { ...out, bodyText, pageType: 'parked' };
        if (`${title}${bodyText}`.replace(/\s/g, '').length < 20) return { ...out, pageType: redirectedTo || links.length ? 'redirect' : 'empty' };
        if (jump) return { ...out, pageType: 'redirect' };
        return { ...out, pageType: 'site' };
    }
    return onlyTarget();
}

/**
 * Tên sàn cá cược / trang người lớn trong TIÊU ĐỀ. Tên miền hết hạn hay bị dựng thành "công ty máy móc",
 * "trường đại học" giả: thân trang bình thường, chỉ tiêu đề lộ tên sàn, AI thường cho qua.
 */
const BET_TITLE = /8xbet|bet365|365bet|365英国上市|188bet|\bfb88\b|\bw88\b|leyu\.com|kyty\.com|乐鱼|开云.{0,12}[(（]中国|kyty.*开云|华体会|米乐|爱游戏|九游.{0,12}[(（]中国|星空(体育|平台|.{0,4}[(（]中国)|完美体育|爱体育|非凡体育|安博.{0,3}体育|乐动(体育|在线)|新利.{0,6}[(（]中国|马博.{0,10}[(（]中国|必一.{0,8}[(（]中国|千亿.{0,6}(官网|[(（]中国)|万博(体育|manbetx)|必威|亚博|永利皇宫|威尼斯人.{0,6}(官网|注册|娱乐)|葡京|金沙网站|太阳集团|太阳城集团|金年会|玩球通|万球通|尊龙凯时|k66凯时|威廉亚洲|ag(捕鱼|贵宾会)|心博在线|mk(sports|体育)|体育(app|投注)|欢乐国际|娱乐城|博彩|棋牌|米兰.{0,6}[(（]中国|xoilac|xôi lạc|slot gacor|slot mpo|乐发.{0,8}[(（](中国|china)|manbetx|situs (judi|slot)|bandar togel|nhà cái|\bpg88\b|六合彩|(香港|澳门|新澳).{0,10}(正版|免费|精准|内部).{0,6}资料|天辰.{0,4}(注册|登录|登陆|平台|娱乐|游戏)/i;
const ADULT_TITLE = /无码|av天堂|天天躁|久久精品|色情|成人(视频|影院)|欧美.{0,4}(国产|日韩)/i;

export function flagTitle(title = '') {
    const bet = BET_TITLE.exec(title);
    const adult = ADULT_TITLE.exec(title);
    return bet || adult ? { hasBetting: !!bet, hasAdult: !!adult, keywords: [bet?.[0], adult?.[0]].filter(Boolean) } : null;
}

const BET_LINK = /slot\s*(gacor|online|maxwin|mpo|dana|demo|88|777)|(situs|agen|bandar|link|naga)\b.{0,30}\bslot|\bslot(88|777|gacor|online)|togel|\bjudi\b|\bgacor\b|sbobet|\bcasinos?\b|\bbaccarat\b|\bpoker\s*(online|qq)|1xbet|nhà cái|cá cược|博彩|娱乐城|카지노|토토사이트|คาสิโน|บาคาร่า|สล็อต/i;
const ADULT_LINK = /\bporno?\b|\bxxx\b|\bescorts?\b|sex\s*(cam|chat|video)|phim sex|色情|成人视频/i;

/** Link ẩn trỏ tới sàn cá cược / trang người lớn: site bị chèn link. */
export function flagLinks(links = []) {
    const link = links.find((l) => BET_LINK.test(l) || ADULT_LINK.test(l));
    if (!link) return null;
    const bet = BET_LINK.exec(link);
    const adult = ADULT_LINK.exec(link);
    return { hasBetting: !!bet, hasAdult: !!adult, keywords: [bet?.[0], adult?.[0]].filter(Boolean), link };
}
