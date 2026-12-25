/**
 * Tên miền có bị nhà mạng Việt Nam chặn không: DNS Viettel trả 127.0.0.1 cho tên bị chặn
 * (tên khác thì từ chối trả lời truy vấn từ ngoài mạng Viettel). Miễn phí, chỉ 1 gói UDP.
 */
import { Resolver } from "node:dns/promises";

const VIETTEL_DNS = "203.113.131.1";

/** true = bị chặn; false = không bị chặn; null = không hỏi được (DNS không phản hồi). */
export async function isBlockedByViettel(domain: string): Promise<boolean | null> {
  const r = new Resolver({ timeout: 2000, tries: 1 });
  r.setServers([VIETTEL_DNS]);
  try {
    return (await r.resolve4(domain)).some((ip) => ip.startsWith("127."));
  } catch (e) {
    const code = (e as { code?: string }).code;
    return code === "EREFUSED" || code === "ENOTFOUND" || code === "ENODATA" ? false : null;
  }
}
