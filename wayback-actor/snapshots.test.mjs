// Chạy: node --test wayback-actor/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildPrompt, judge } from './src/prompt.js';
import { decodeHtml, pickSnapshots, readSnapshot, flagLinks, flagTitle } from './src/snapshots.js';

const W = 'https://web.archive.org/web';
const page = (html, statusCode = 200, headers = {}) => ({ statusCode, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, body: Buffer.from(html) });
const to = (location) => ({ statusCode: 302, headers: { location }, body: Buffer.alloc(0) });
const read = (map, timestamp = '20240916000000', original = 'http://a.com/') => readSnapshot({
    original, timestamp,
    request: async (u) => { if (!map[u]) throw new Error(`khong mong doi ${u}`); return map[u]; },
});

test('đọc bản gốc, không lấy khung Wayback', async () => {
    const r = await read({ [`${W}/20240916000000id_/http://a.com/`]: page('<title>Tiệm bánh</title><script>x()</script><body>Bánh mì tươi mỗi ngày ở phố nhỏ</body>') });
    assert.equal(r.pageType, 'site');
    assert.equal(r.redirectedTo, null);
    assert.equal(r.bodyText, 'Bánh mì tươi mỗi ngày ở phố nhỏ');
});

test('nhảy sang mốc gần nhất và www cùng tên miền không tính là chuyển hướng', async () => {
    const r = await read({
        [`${W}/20240916000000id_/http://a.com/`]: to(`${W}/20240921000000id_/https://www.a.com/`),
        [`${W}/20240921000000id_/https://www.a.com/`]: page('<body>Nội dung trang bình thường đủ dài</body>'),
    });
    assert.equal(r.pageType, 'site');
    assert.equal(r.redirectedTo, null);
});

test('301 sang tên miền khác: đọc trang đích và ghi địa chỉ đích', async () => {
    const r = await read({
        [`${W}/20240916000000id_/http://a.com/`]: to(`${W}/20240916000001id_/https://togel88.example/`),
        [`${W}/20240916000001id_/https://togel88.example/`]: page('<title>Togel Online</title><body>Bandar togel terpercaya situs slot</body>'),
    });
    assert.equal(r.pageType, 'site');
    assert.equal(r.redirectedTo, 'https://togel88.example/');
    assert.match(r.bodyText, /Redirects to: https:\/\/togel88.*Bandar togel/);
});

test('đích không có bản lưu hoặc quá xa thời điểm → redirect, không phải sạch', async () => {
    const first = `${W}/20240916000000id_/http://a.com/`;
    const none = await read({ [first]: to(`${W}/20240916000000id_/https://b.example/`), [`${W}/20240916000000id_/https://b.example/`]: page('<title>Wayback Machine</title><body>Wayback Machine has not archived that URL.</body>', 404) });
    assert.deepEqual([none.pageType, none.redirectedTo, none.bodyText], ['redirect', 'https://b.example/', '[Redirects to: https://b.example/]']);
    const far = await read({ [first]: to(`${W}/20100101000000id_/https://b.example/`) });
    assert.equal(far.pageType, 'redirect');
    const loop = await read({ [first]: to(first) });
    assert.equal(loop.pageType, 'redirect');
});

test('trang Wayback, trang lỗi, trang trống không phải "site"', async () => {
    const u = `${W}/20240916000000id_/http://a.com/`;
    assert.equal((await read({ [u]: page('<title>Wayback Machine</title><body>x</body>', 404) })).pageType, 'archive');
    assert.equal((await read({ [u]: page('<title>404 Not Found</title><body>nginx nginx nginx nginx</body>', 404) })).pageType, 'error');
    assert.equal((await read({ [u]: page('<body></body>') })).pageType, 'empty');
    assert.equal((await read({ [u]: page('', 503) })).success, false);
    const js = await read({ [u]: page('<script>window.location.href="https://casino.example/"</script>') });
    assert.equal(js.pageType, 'redirect');
    assert.match(js.bodyText, /casino\.example/);
});

test('giải mã GBK', () => {
    const gbk = Buffer.concat([Buffer.from('<meta charset="gbk"><body>'), Buffer.from([0xb2, 0xca, 0xc6, 0xb1])]);
    assert.match(decodeHtml(gbk), /彩票/);
});

test('chọn mốc: năm cũ 1 mốc, từ 2021 lấy mọi nội dung khác nhau, trùng thì ghi seen', () => {
    const s = (timestamp, digest, status = '200') => ({ timestamp, digest, status, original: 'a.com' });
    const p = pickSnapshots([s('20100101', 'A'), s('20100601', 'B'), s('20101201', 'C'), s('20210101', 'D'), s('20210102', 'E'), s('20220101', 'D'), s('20230101', '-', '301'), s('20230201', '-', '301')], 150);
    assert.deepEqual(p.map((x) => x.timestamp), ['20100601', '20210101', '20210102', '20230101', '20230201']);
    assert.deepEqual(p[1].seen, ['20220101']);
    const many = Array.from({ length: 60 * 28 }, (_, i) => s(`${2021 + Math.floor(i / 336)}${String(1 + Math.floor((i % 336) / 28)).padStart(2, '0')}${String(1 + (i % 28)).padStart(2, '0')}`, `d${i}`));
    const q = pickSnapshots(many, 150);
    assert.ok(q.length <= 150 && q.length > 140);
    assert.equal(q.at(-1).timestamp, many.at(-1).timestamp);
});

test('đích nằm trong biến JavaScript (trang thật của creativefreelancerblog.com 01/2021)', async () => {
    const u = `${W}/20240916000000id_/http://a.com/`;
    const r = await read({ [u]: page('<script>var hm={};hm.src="https://hm.baidu.com/hm.js?1";</script><title>通过检测，正在跳转........</title><body><p>页面自动跳转中，请稍候</p><a>立即进入</a><script>var domain = Array("https://265552.com","https://365552.com");domain = domain[0] + "/register?id=19751970";setTimeout(function(){location.href= domain;},970)</script></body>') });
    assert.equal(r.pageType, 'redirect');
    assert.match(r.bodyText, /265552\.com.*365552\.com.*\/register\?id=19751970/);
    assert.doesNotMatch(r.bodyText, /baidu/);
    // Mã bị làm rối, không lộ đích: vẫn phải là redirect chứ không phải trang bình thường.
    const o = await read({ [u]: page('<title>通过检测，正在跳转........</title><body>美好生活，由此开始，页面马上就会打开，请您耐心等候片刻<script>var _0x1=["\\x6a"];location[_0x1[0]]=x</script></body>') });
    assert.equal(o.pageType, 'redirect');
});

test('trang nội dung thật có script ngoài không bị coi là chuyển hướng', async () => {
    const u = `${W}/20240916000000id_/http://a.com/`;
    const r = await read({ [u]: page(`<title>Garden blog</title><body>${'How to grow tomatoes at home. '.repeat(30)}<script>if(location.hash){};var s="https://ads.example.net/x.js"</script></body>`) });
    assert.equal(r.pageType, 'site');
    assert.doesNotMatch(r.bodyText, /ads\.example/);
});

test('trang giữ chỗ chạy quảng cáo → parked, không lấy địa chỉ quảng cáo làm đích (trang thật của naturealfls.com 12/2021)', async () => {
    const u = `${W}/20240916000000id_/http://a.com/`;
    const r = await read({ [u]: page('<html data-adblockkey="MFww"><title>a.com</title><script src="//www.google.com/adsense/domains/caf.js"></script><body>This domain may be for sale!<script>var x="https://ads.track.example/win?bet=1";if(top.location!=location)top.location.href=location.href</script></body></html>') });
    assert.equal(r.pageType, 'parked');
    assert.doesNotMatch(r.bodyText, /track\.example/);
});

test('chuyển hướng tới đích không đọc được vẫn báo địa chỉ đích (fmfada.com → platincasino.com)', async () => {
    const first = `${W}/20240916000000id_/http://a.com/`;
    const r = await read({ [first]: to(`${W}/20100101000000id_/https://www.platincasino.com/de/`) });
    assert.deepEqual([r.pageType, r.bodyText], ['redirect', '[Redirects to: https://www.platincasino.com/de/]']);
});

test('tiêu đề lộ tên sàn cá cược / người lớn (tiêu đề thật trong Kho)', () => {
    for (const t of ['KYTY.COM开云', 'ag捕鱼-ag贵宾会', '乐动在线-乐动（中国）', '365英国上市(集团)有限公司-Official website', '新利官方_新利(中国)', '马博最新官方-马博（中国）', '必一网页_必一(中国)', '九游在线登录官网-九游(中国)', 'js9905com金沙网站[手机版]', '太阳集团tcy8722(SunCityGroup·CHN)官方网站', 'mksports官方网站-mk(中国)一站式服务官方网站', 'Xoilac TV - Website Trực Tiếp Bóng Đá Số 1 VN']) assert.equal(flagTitle(t)?.hasBetting, true, t);
    assert.equal(flagTitle('亚洲综合另类小说色六月_任你躁久久精品6_91欧美国产')?.hasAdult, true);
    for (const t of ['Manufacturing Software | CASTOR', '无锡珍珠棉厂家-江阴市乐宝柔性塑料包装材料有限公司', '沈阳岳辉电子元件生产有限公司', 'Fullstack Memo', 'リフォームのお役立ち情報満載！', 'Học lái xe Hà An', 'Basketball an der AJS', '开云集团 Kering 可持续发展', '', undefined]) assert.equal(flagTitle(t), null, t);
});

const U = `${W}/20240916000000id_/http://a.com/`;

test('trang đỗ tên miền tự chuyển về chính nó → parked (trang thật của arafagroups.com 02/2011)', async () => {
    const self = 'http://a.com/?fp=5Z29&prvtof=J60J&poru=xFNe&cifr=1&';
    const r = await read({ [U]: page(`<script>if(x){window.top.location = "${self}";}</script><frameset rows="100%,*"><frame src="${self}"></frameset>`) });
    assert.equal(r.pageType, 'parked');
    assert.doesNotMatch(r.bodyText, /prvtof/);
    const lander = await read({ [U]: page('<script>window.onload=function(){window.location.href="/lander"}</script>') });
    assert.equal(lander.pageType, 'parked');
    // Tự chuyển về mình mà không có dấu hiệu trang đỗ: chưa đọc được gì, không phải chuyển hướng.
    const self2 = await read({ [U]: page('<script>window.location.href="https://www.a.com/index.html"</script>') });
    assert.equal(self2.pageType, 'empty');
});

test('chuyển sang chợ tên miền → parked, không đưa danh sách tên đang bán cho AI (jakeschindler.com 06/2019)', async () => {
    const shop = 'http://www.halloffamedomains.com/';
    const r = await read({ [U]: to(`${W}/20240916000001id_/${shop}`), [`${W}/20240916000001id_/${shop}`]: page('<title>Hall of Fame Domains</title><body>BillionaireBingo.com JiffyPorn.com and many more domain names</body>') });
    assert.equal(r.pageType, 'parked');
    assert.equal(r.redirectedTo, shop);
    assert.doesNotMatch(`${r.title}${r.bodyText}`, /Bingo|Porn/);
});

test('tiêu đề do script đặt (trang thật của ownersmanualpdf.com 04/2024)', async () => {
    const r = await read({ [U]: page('<script>document.title = \'GB777: Pusat Slot Gacor Terpercaya\';</script><body><script>var url = Array("https://blog.example.net/reff/gb/");setTimeout(function(){window.location = url[0]},30)</script></body>') });
    assert.equal(flagTitle(r.title)?.hasBetting, true);
    assert.match(r.bodyText, /blog\.example\.net\/reff/);
});

test('link ẩn tới sàn cá cược (trang thật của invitationtoprayer.org 10/2025)', async () => {
    const html = (inner, css = '') => page(`<title>An Invitation To Prayer</title><style>${css}</style>${inner}<body>Praying together for peace, justice and reconciliation.</body>`);
    const byClass = await read({ [U]: html('<p class="hidden-text"><a href="https://ysantos.example/">NAGA HITAM SLOT</a></p>', '.hidden-text { position: absolute; left: -9999px; }') });
    assert.equal(flagLinks(byClass.hiddenLinks)?.hasBetting, true);
    const inline = await read({ [U]: html('<div style="display: none"><a href="https://x.example/">situs togel</a></div>') });
    assert.equal(flagLinks(inline.hiddenLinks)?.hasBetting, true);
    // Link thường, link nội bộ trong menu ẩn, link ngoài vô hại trong khối ẩn: không gắn cờ.
    const ok = await read({ [U]: html('<a href="https://b.example/">Poker night</a><div style="display:none"><a href="http://www.a.com/casino-review">casino</a><a href="https://calendly.example/">Book a slot</a></div>') });
    assert.deepEqual([ok.hiddenLinks.length, flagLinks(ok.hiddenLinks)], [1, null]);
});

test('AI gắn cờ thì đọc lại một lần, lượt hai quyết định; lượt hai hỏng thì giữ cờ', async () => {
    const run = async (...answers) => { const seen = []; const r = await judge(async (f) => { seen.push(f); return answers[seen.length - 1]; }); return [r, seen.length]; };
    const flag = { hasBetting: true, hasAdult: false, summary: 'could be interpreted as gambling' };
    const clean = { hasBetting: false, hasAdult: false, pageType: 'site' };
    assert.deepEqual(await run(clean), [clean, 1]);
    assert.deepEqual(await run(flag, clean), [clean, 2]);
    assert.deepEqual(await run(flag, flag), [flag, 2]);
    assert.deepEqual(await run(flag, null), [flag, 2]);
    assert.deepEqual(await run(null), [null, 1]);
    assert.match(buildPrompt({ title: 't', bodyText: 'b', flagged: flag }), /first reader flagged.*could be interpreted/is);
    assert.doesNotMatch(buildPrompt({ title: 't', bodyText: 'b' }), /first reader/);
});

test('tiêu đề nhà cái, số xổ số từng bị sót (tochucsukienvip, worldofjsky, avalonesmagia)', () => {
    for (const t of ['Welcome to PG88', '香港内部独家正版资料-免费完整资料', '天辰注册-登录 | 官网注册账号_平台']) assert.equal(flagTitle(t)?.hasBetting, true, t);
    for (const t of ['PG881 pump parts', '香港旅游资料大全', '香港免费地图', '中国天辰工程有限公司', '天辰化工 - 产品中心']) assert.equal(flagTitle(t), null, t);
});
