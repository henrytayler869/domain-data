import { expect, test } from "vitest";
import { waybackVerdict } from "./wayback-verdict.ts";

const now = new Date("2026-12-28");
const m = (timestamp, summary = "A shop", over = {}) => ({ timestamp: `${timestamp}01000000`, summary, ...over });
const of = (history, over = {}) => waybackVerdict({ snapshotCount: 9, lastYear: "2026", hasBetting: false, hasAdult: false, contentHistory: history, ...over }, now);

test("thiếu dữ liệu chỉ là ghi chú, vẫn sạch (lauramoriarty.net)", () => {
  const v = of([m("202207"), m("202309"), m("202601")]);
  expect([v.status, v.reasons]).toEqual(["clean", []]);
  expect(v.notes.join()).toMatch(/Không có dữ liệu từ 2023-09 đến 2026-01/);
  expect(of([m("201505")], { lastYear: "2016" }).status).toBe("clean");
  // Mốc cuối là trang giữ chỗ / hết hạn: vô hại.
  const parked = of([m("202506"), m("202606", "This is a parked domain")]);
  expect([parked.status, parked.notes.length]).toEqual(["clean", 1]);
  expect(of([m("201905"), m("202606", "This is a parked domain")]).status).toBe("clean");
});

test("có bản lưu đáng ngờ hoặc chưa đọc được thì vẫn chưa rõ", () => {
  const status = (h, over) => of(h, over).status;
  expect(status([m("202405"), m("202506", "The page redirects to another site")])).toBe("unknown");   // fmfada.com
  expect(status([m("202405"), m("202506", "Spam", { pageType: "spam" })])).toBe("unknown");
  expect(status([m("202405"), m("202506", "The Wayback Machine page")])).toBe("unknown");
  expect(status([m("201905")])).toBe("unknown");                       // có bản lưu tới 2026 mà chưa đọc
  expect(status([m("202405", "404")])).toBe("unknown");                // không đọc được mốc nào
  expect(status([], { snapshotCount: 0 })).toBe("unknown");
  expect(waybackVerdict(null).status).toBe("unknown");
});

test("chuyển hướng tới sàn bán tên miền là trang giữ chỗ, tới nơi khác thì vẫn chưa rõ", () => {
  const to = (redirectedTo) => of([m("202506"), m("202606", "Redirect", { pageType: "redirect", redirectedTo })]).status;
  expect(to("https://www.hugedomains.com/domain_profile.cfm?d=standcoffeenyc.com")).toBe("clean");
  expect(to("https://www.dropcatch.com/domain/allgosystems.com")).toBe("clean");
  expect([to(null), to("https://linksapp.top/x"), to("https://hugedomains.com.evil.top/"), to("https://evil.top/?u=hugedomains.com")]).toEqual(Array(4).fill("unknown"));
});

test("có cờ bạc / người lớn thì luôn xấu", () => {
  expect(of([m("202405"), m("202506", "Casino", { hasBetting: true })]).status).toBe("bad");
});
