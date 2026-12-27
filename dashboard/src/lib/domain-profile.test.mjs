import { expect, test } from "vitest";
import { aiInput, anchorShares, decidePurpose, evidenceLinks, ownershipStatus, scannerVersion, toDerived } from "./domain-profile.ts";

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
