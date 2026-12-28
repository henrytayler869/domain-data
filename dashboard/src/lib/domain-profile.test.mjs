import { expect, test } from "vitest";
import { aiInput, anchorShares, decidePurpose, evidenceLinks, outdatedProfile, ownershipStatus, scannerVersion, toDerived, topicSummary } from "./domain-profile.ts";

const ai = (over = {}) => ({
  main_topic: "beekeeping", subtopics: ["honey"], language: "en", country: "us", site_name: "Mad Urban Bees",
  previous_owner_type: "business", brand_type: "brand", trademark_risk: "low", confidence: "high",
  periods: [{ from: "2011-10", to: "2022-01", topic: "beekeeping", kind: "original", note: null }], ...over,
});
const purpose = (over, status = "clean") => decidePurpose(status, ai(over), toDerived(ai(over)));

test("chỉ gợi ý dựng lại khi lịch sử sạch và site cũ tiếng Anh", () => {
  expect(purpose({}).suggestion).toBe("both");
  expect(purpose({ brand_type: "none" }).suggestion).toBe("rebuild");
  expect(purpose({ language: "de" }).suggestion).toBe("brand");
  expect(purpose({}, "bad").suggestion).toBe("none");
  expect(purpose({}, "unknown").suggestion).toBe("review");
  expect(purpose({ language: null }).suggestion).toBe("review");
  expect(purpose({ main_topic: null }).suggestion).toBe("review");
  expect(purpose({ brand_type: "person" }).suggestion).toBe("review");
  expect(purpose({ previous_owner_type: "person" }).suggestion).toBe("review");
  expect(toDerived(ai({ language: "en-GB" })).language).toBe("en");
  expect(decidePurpose("clean", null, null).suggestion).toBe(null);
});

test("có thể trùng nhãn hiệu thì không gợi ý bán brand", () => {
  const p = purpose({ trademark_risk: "high" });
  expect(p.suggestion).toBe("rebuild");
  expect(p.reasons.join()).toMatch(/nhãn hiệu/);
  expect(p.suggested_price_usd).toBe(null);
});

test("đổi chủ đề → cần người xem, giữ chủ đề gốc (hustleandjustice.com)", () => {
  const over = { main_topic: "law firm", periods: [
    { from: "2018-02", to: "2022-08", topic: "law firm", kind: "original", note: null },
    { from: "2023-09", to: "2024-04", topic: null, kind: "unclear", note: "không rõ" },
    { from: "2025-07", to: "2025-07", topic: "Singapore vouchers", kind: "unrelated", note: "khác hẳn" }] };
  const d = toDerived(ai(over));
  expect([d.main_topic, d.topic_changed, d.periods.length]).toEqual(["law firm", true, 3]);
  expect(purpose(over).suggestion).toBe("review");
  expect(toDerived(ai({ periods: over.periods.slice(0, 2) })).topic_changed).toBe(false);
});

test("giá trị rỗng hoặc sai dạng của AI thành null", () => {
  const d = toDerived(ai({ language: "English", country: "USA", site_name: "unknown", main_topic: " " }));
  expect([d.language, d.country, d.site_name, d.main_topic]).toEqual([null, null, null, null]);
});

test("chủ đề con không lẫn tên hãng", () => {
  expect(toDerived(ai({ site_name: "CASTOR", subtopics: ["Castor", "3D printing"] })).subtopics).toEqual(["3D printing"]);
});

test("trạng thái sở hữu theo Gname", () => {
  const own = { soldAt: null, isBackorder: false, gnameAccountId: "a" }, bo = { ...own, isBackorder: true };
  expect([ownershipStatus(bo, true), ownershipStatus(bo, false), ownershipStatus(own, true), ownershipStatus(own, false), ownershipStatus(own, null)])
    .toEqual(["held", "backorder", "held", "not_held", "held"]);
  expect(ownershipStatus({ ...own, gnameAccountId: null }, false)).toBe("held");
  expect([ownershipStatus({ ...own, soldAt: "2026-01-01" }, true), ownershipStatus(undefined, null)]).toEqual(["sold", "not_held"]);
});

test("dữ liệu gửi AI bỏ câu cờ bạc lặp lại, bỏ trùng, tối đa 40 dòng", () => {
  const same = { summary: "A bee farm. It does not contain any betting, gambling, or adult content.", keywords: ["honey"] };
  const s = aiInput("x.com", [{ timestamp: "20120101000000", ...same }, { timestamp: "20110101000000", ...same }]);
  expect(s).toContain("2011-01: A bee farm. [honey]");
  expect(s).not.toMatch(/2012-01|gambling/);
  expect(aiInput("x.com", [{ timestamp: "20120101000000", summary: "" }])).toContain("(unreadable: empty)");
  expect(aiInput("x.com", [{ timestamp: "20120101000000", ...same, title: "Bee farm", lang: "en-US" }])).toContain('lang=en-US title="Bee farm"');
  const many = Array.from({ length: 100 }, (_, i) => ({ timestamp: `20${10 + Math.floor(i / 10)}0${1 + (i % 9)}01000000`, summary: `Page ${i}` }));
  expect(aiInput("x.com", many).split("\n").length).toBe(42);
});

test("phiên bản máy quét, link bằng chứng, tỷ lệ anchor", () => {
  expect([scannerVersion([]), scannerVersion([{ timestamp: "2020" }]), scannerVersion([{ timestamp: "2020", pageType: "site" }])]).toEqual([null, "old", "2"]);
  const h = Array.from({ length: 9 }, (_, i) => ({ timestamp: `201${i}0101000000`, summary: "A shop" }));
  const links = evidenceLinks("x.com", h);
  expect(links.length).toBe(5);
  expect(links[0]).toBe("https://web.archive.org/web/20100101000000/http://x.com/");
  expect(evidenceLinks("x.com", h.slice(0, 1)).length).toBe(1);
  expect(anchorShares([{ text: "a", weight: 3 }, { text: "", weight: 1 }])).toEqual([{ text: "a", share: 75 }, { text: "", share: 25 }]);
  expect(anchorShares([])).toEqual([]);
});

test("chủ đề cũ và chủ đề gần nhất", () => {
  const p = (from, to, topic, topic_vi, kind) => ({ from, to, topic, topic_in_vietnamese: topic_vi, kind, note: null });
  const of = (...periods) => topicSummary(toDerived(ai({ periods })));
  // Đổi chủ đề (thomsonbankruptcy.com); giai đoạn không rõ ở cuối không che mất chủ đề gần nhất.
  const changed = of(p("2015-09", "2023-06", "bankruptcy", "luật phá sản", "original"), p("2024-04", "2025-06", "bicycle accessories", "phụ kiện xe đạp", "unrelated"), p("2025-08", "2025-09", null, null, "unclear"));
  expect([changed.old.topic, changed.latest.topic, changed.changed]).toEqual(["luật phá sản", "phụ kiện xe đạp", true]);
  // Cùng site gốc gọi tên hơi khác → một chủ đề, nối thời gian.
  const same = of(p("2019-08", "2021-12", "school", "trường học", "original"), p("2022-01", "2022-12", "primary school", "trường tiểu học", "original"));
  expect(same).toMatchObject({ changed: false, latest: { topic: "trường học", from: "2019-08", to: "2022-12" } });
  // Đổi rồi quay lại chủ đề gốc: gần nhất là chủ đề gốc nhưng vẫn báo từng đổi.
  const back = of(p("2015-01", "2018-01", "yoga", "yoga", "original"), p("2019-01", "2019-06", "shoes", "giày dép", "unrelated"), p("2020-01", "2024-01", "yoga", "yoga", "original"));
  expect([back.chain.length, back.latest.topic, back.changed]).toEqual([3, "yoga", true]);
  // Gọi rộng hẹp khác nhau không phải đổi chủ đề, dù AI ghi "unrelated" (august-jaspert-schule.com).
  expect(of(p("2019-08", "2022-12", "primary school", "trường tiểu học", "original"), p("2023-10", "2025-07", "school", "trường học", "unrelated")))
    .toMatchObject({ changed: false, latest: { topic: "trường tiểu học", to: "2025-07" } });
  // Giai đoạn nằm lọt trong giai đoạn dài hơn không thành "gần nhất".
  expect(of(p("2007-10", "2023-09", "literature", "văn học", "original"), p("2021-01", "2022-05", "shoes", "giày dép", "unrelated")).latest.topic).toBe("văn học");
  expect(of(p("2024-03", "2024-03", "domain name", "tên miền", "unrelated"))).toBe(null);
  expect(of(p("2020-01", "2021-01", "unclear", "không rõ", "original"))).toBe(null);
  expect(topicSummary(null)).toBe(null);
});

test("hồ sơ kiểu cũ (chưa có kind) thì phân loại lại, vẫn hiện được chủ đề tiếng Anh", () => {
  const old = { ...toDerived(ai()), periods: [{ from: "2011-10", to: "2022-01", topic: "beekeeping", note: null }] };
  expect([outdatedProfile(old), outdatedProfile(toDerived(ai())), outdatedProfile(null)]).toEqual([true, false, false]);
  expect(topicSummary(old).latest.topic).toBe("beekeeping");
});
