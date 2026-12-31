import { expect, test } from "vitest";
import { valuateByRefs } from "./valuation.ts";

const names = Array.from({ length: 2000 }, (_, i) => `ten-mien-${i}.com`);
const weak = (d) => valuateByRefs([{ domain: "a.com", dr: 89 }], d);

test("ref yếu: giá trải trong $50–$100, không đổi khi định giá lại", () => {
  const prices = names.map(weak);
  expect(Math.min(...prices)).toBeGreaterThanOrEqual(50);
  expect(Math.max(...prices)).toBeLessThanOrEqual(100);
  expect(new Set(prices).size).toBeGreaterThan(300);
  expect(names.map(weak)).toEqual(prices);
});

test("ref mạnh: luôn trong $50–$150, trên mức sàn thì tính như trước", () => {
  for (const d of names) expect(valuateByRefs([{ domain: "a.com", dr: 92 }], d)).toBeGreaterThanOrEqual(50);
  expect(valuateByRefs(Array(40).fill({ domain: "a.com", dr: 99 }), "x.com")).toBeLessThanOrEqual(150);
  // 35 + 4 × (90 − 40) × 0,2 = 75
  expect(Math.floor(valuateByRefs(Array(4).fill({ domain: "a.com", dr: 90 }), "x.com"))).toBe(75);
});
