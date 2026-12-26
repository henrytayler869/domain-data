/**
 * POST JSON bằng fetch có sẵn của Node, thử lại khi treo / lỗi mạng.
 *
 * Không dùng got-scraping cho OpenAI: nó giữ kết nối HTTP/2 và dùng lại cả khi kết nối đã chết.
 * Sau hơn 5 phút chờ archive.org, 24/27 lần gọi treo đủ 60 giây, thử lại 3 lần vẫn treo → hỏng cả run.
 * `connection: close` → mỗi lần gọi là một kết nối mới.
 */
export async function postJson(url, { headers = {}, json, timeoutMs = 45000, attempts = 5, waitMs = 3000, onRetry } = {}) {
    for (let attempt = 1; ; attempt++) {
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', connection: 'close', ...headers },
                body: JSON.stringify(json),
                signal: AbortSignal.timeout(timeoutMs),
            });
            const text = await res.text();
            let body;
            try { body = JSON.parse(text); } catch { body = { error: { message: text.slice(0, 200) } }; }
            return { statusCode: res.status, body };
        } catch (e) {
            if (attempt >= attempts) throw e;
            onRetry?.(e, attempt);
            await new Promise((r) => setTimeout(r, waitMs * attempt));
        }
    }
}
