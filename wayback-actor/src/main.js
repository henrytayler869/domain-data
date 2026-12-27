import { Actor } from 'apify';
import { gotScraping } from 'got-scraping';
import crypto from 'crypto';

import { createPacer, inTimeOrder, readAll } from './pace.js';
import { postJson } from './post-json.js';
import { flagTitle, pickSnapshots, readSnapshot } from './snapshots.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const generateSessionId = () => crypto.randomBytes(8).toString('hex');

const formatDuration = (ms) => {
    const sec = Math.floor(ms / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const parts = [];
    if (h) parts.push(`${h}h`);
    if (m) parts.push(`${m}m`);
    parts.push(`${s}s`);
    return parts.join(' ');
};

// 💰 Cost tracker
class CostTracker {
    constructor() {
        this.openaiCalls = 0;
        this.claudeCalls = 0;
        this.openaiInputTokens = 0;
        this.openaiOutputTokens = 0;
        this.claudeInputTokens = 0;
        this.claudeOutputTokens = 0;
    }

    addOpenAICall(inputTokens = 0, outputTokens = 0) {
        this.openaiCalls++;
        this.openaiInputTokens += inputTokens;
        this.openaiOutputTokens += outputTokens;
    }

    addClaudeCall(inputTokens = 0, outputTokens = 0) {
        this.claudeCalls++;
        this.claudeInputTokens += inputTokens;
        this.claudeOutputTokens += outputTokens;
    }

    getOpenAICost() {
        // GPT-4o-mini pricing: $0.150/1M input, $0.600/1M output
        const inputCost = (this.openaiInputTokens / 1000000) * 0.15;
        const outputCost = (this.openaiOutputTokens / 1000000) * 0.60;
        return inputCost + outputCost;
    }

    getClaudeCost() {
        // Claude Haiku 5.5 pricing: $0.10/1M input, $0.50/1M output
        const inputCost = (this.claudeInputTokens / 1000000) * 0.1;
        const outputCost = (this.claudeOutputTokens / 1000000) * 0.5;
        return inputCost + outputCost;
    }

    getTotalAPICost() {
        return this.getOpenAICost() + this.getClaudeCost();
    }

    getSummary() {
        return {
            openai: {
                calls: this.openaiCalls,
                inputTokens: this.openaiInputTokens,
                outputTokens: this.openaiOutputTokens,
                cost: this.getOpenAICost(),
            },
            claude: {
                calls: this.claudeCalls,
                inputTokens: this.claudeInputTokens,
                outputTokens: this.claudeOutputTokens,
                cost: this.getClaudeCost(),
            },
            total: {
                calls: this.openaiCalls + this.claudeCalls,
                cost: this.getTotalAPICost(),
            },
        };
    }
}

// 🤖 Gọi OpenAI API để phân tích nội dung
const analyzeContentWithOpenAI = async ({ title, bodyText, openaiApiKey, costTracker }) => {
    if (!openaiApiKey) {
        console.log('⚠️ Không có OpenAI API key → bỏ qua OpenAI analysis');
        return { success: false, reason: 'no_api_key' };
    }

    const prompt = `Analyze this historical website content and determine if it contains betting/gambling or adult content.

Title: ${title || 'N/A'}

Body text (first 3000 chars):
${bodyText?.slice(0, 3000) || 'N/A'}

If the text shows a redirect or embedded URL, judge that destination too (e.g. a gambling or porn domain name). Random numeric domains (e.g. 265552.com) or links with /register?id=, agent or referral codes are gambling affiliate redirects: set hasBetting to true. Chinese titles stuffed with adult-video search phrases (e.g. 日韩中文字幕, 日韩专区) are adult streaming spam: set hasAdult to true.
Judge the TITLE as well as the body: many expired domains are reused as fake company sites (machinery, chemicals, schools...) whose title or keywords carry a betting brand. Set hasBetting to true when such a brand appears, even if the body looks like a normal company: 8xbet, bet365 / 365英国上市, 188bet, W88, FB88, Leyu 乐鱼, Kaiyun 开云, 华体会, 米乐, 安博体育, 爱游戏, 九游, 星空体育, 完美体育, 乐动体育, 万博, 必威, 亚博, 永利皇宫, 威尼斯人, 新葡京, 金沙, 太阳城, 金年会, 万球通, 体育投注, 娱乐城, 棋牌, 彩票, and pirate football streams funded by bookmakers (Xoilac, 90phut, Cakhia). Real sports clubs, sports news and real companies without such a brand are NOT betting.
A parked or for-sale page with ad links, tracking URLs or a plain redirect is NOT betting or adult unless the text or the destination domain itself names gambling or porn. Never guess from the mere presence of URLs.
"pageType": "site" = real content of a website; "expired" = expired domain / renewal notice; "parked" = parked, for-sale, coming-soon or hosting placeholder page; "error" = error, suspended or blocked page; "spam" = auto-generated spam, doorway, scam or hacked page unrelated to the domain; "empty" = nothing meaningful to judge.

Respond in JSON format only:
{
  "pageType": "site/expired/parked/error/spam/empty",
  "hasBetting": true/false,
  "hasAdult": true/false,
  "confidence": "high/medium/low",
  "keywords": ["keyword1", "keyword2"],
  "summary": "Brief explanation of what the website is about and why it's flagged or clean"
}`;

    try {
        let res;
        for (let attempt = 0; attempt < 4; attempt++) {
        res = await postJson('https://api.openai.com/v1/chat/completions', {
            headers: { Authorization: `Bearer ${openaiApiKey}` },
            json: {
                model: 'gpt-4o-mini',
                response_format: { type: 'json_object' },
                messages: [
                    {
                        role: 'system',
                        content: 'You are a content analyzer. Always respond with valid JSON only.',
                    },
                    {
                        role: 'user',
                        content: prompt,
                    },
                ],
                max_tokens: 500,
                temperature: 0.3,
            },
            onRetry: (e, n) => console.log(`   ↻ OpenAI ${e.message} → thử lại bằng kết nối mới (${n}/4)`),
        });
        // 429 rate limit (KHÔNG phải hết quota) / 5xx → chờ rồi thử lại
        const quota = res.body?.error?.code === 'insufficient_quota';
        if (!quota && (res.statusCode === 429 || res.statusCode >= 500)) { await sleep(5000 * (attempt + 1)); continue; }
        break;
        }

        if (res.statusCode === 200 && res.body?.choices?.[0]?.message?.content) {
            const responseText = res.body.choices[0].message.content;
            const usage = res.body.usage;

            // Track cost
            if (usage && costTracker) {
                costTracker.addOpenAICall(usage.prompt_tokens || 0, usage.completion_tokens || 0);
            }
            
            try {
                const analysis = JSON.parse(responseText);
                console.log('   🤖 OpenAI Analysis:', JSON.stringify(analysis));
                return { success: true, data: analysis };
            } catch (parseError) {
                console.log('   ⚠️ OpenAI JSON parse error:', parseError.message);
                return { success: false, reason: 'parse_error' };
            }
        } else if (res.body?.error?.code === 'insufficient_quota') {
            // OpenAI trả 429 + insufficient_quota khi hết credit → phải check TRƯỚC 429
            console.log('   ⚠️ OpenAI quota exceeded');
            return { success: false, reason: 'quota_exceeded' };
        } else if (res.statusCode === 429) {
            console.log('   ⚠️ OpenAI rate limit exceeded (429)');
            return { success: false, reason: 'rate_limit' };
        } else if (res.statusCode === 401 || res.statusCode === 403) {
            console.log('   ⚠️ OpenAI authentication error', res.statusCode);
            return { success: false, reason: 'auth_error' };
        } else {
            console.log('   ⚠️ OpenAI API error:', res.statusCode, res.body?.error?.message || res.body);
            return { success: false, reason: 'api_error' };
        }
    } catch (e) {
        console.log('   ❗ OpenAI API exception:', e.message);
        return { success: false, reason: 'exception' };
    }
};

// 🤖 Gọi Claude API để phân tích nội dung
const analyzeContentWithClaude = async ({ title, bodyText, anthropicApiKey, costTracker }) => {
    if (!anthropicApiKey) {
        console.log('⚠️ Không có Anthropic API key → bỏ qua Claude analysis');
        return { success: false, reason: 'no_api_key' };
    }

    const prompt = `Analyze this historical website content and determine if it contains betting/gambling or adult content.

Title: ${title || 'N/A'}

Body text (first 3000 chars):
${bodyText?.slice(0, 3000) || 'N/A'}

If the text shows a redirect or embedded URL, judge that destination too (e.g. a gambling or porn domain name). Random numeric domains (e.g. 265552.com) or links with /register?id=, agent or referral codes are gambling affiliate redirects: set hasBetting to true. Chinese titles stuffed with adult-video search phrases (e.g. 日韩中文字幕, 日韩专区) are adult streaming spam: set hasAdult to true.
Judge the TITLE as well as the body: many expired domains are reused as fake company sites (machinery, chemicals, schools...) whose title or keywords carry a betting brand. Set hasBetting to true when such a brand appears, even if the body looks like a normal company: 8xbet, bet365 / 365英国上市, 188bet, W88, FB88, Leyu 乐鱼, Kaiyun 开云, 华体会, 米乐, 安博体育, 爱游戏, 九游, 星空体育, 完美体育, 乐动体育, 万博, 必威, 亚博, 永利皇宫, 威尼斯人, 新葡京, 金沙, 太阳城, 金年会, 万球通, 体育投注, 娱乐城, 棋牌, 彩票, and pirate football streams funded by bookmakers (Xoilac, 90phut, Cakhia). Real sports clubs, sports news and real companies without such a brand are NOT betting.
A parked or for-sale page with ad links, tracking URLs or a plain redirect is NOT betting or adult unless the text or the destination domain itself names gambling or porn. Never guess from the mere presence of URLs.
"pageType": "site" = real content of a website; "expired" = expired domain / renewal notice; "parked" = parked, for-sale, coming-soon or hosting placeholder page; "error" = error, suspended or blocked page; "spam" = auto-generated spam, doorway, scam or hacked page unrelated to the domain; "empty" = nothing meaningful to judge.

Respond in JSON format only:
{
  "pageType": "site/expired/parked/error/spam/empty",
  "hasBetting": true/false,
  "hasAdult": true/false,
  "confidence": "high/medium/low",
  "keywords": ["keyword1", "keyword2"],
  "summary": "Brief explanation of what the website is about and why it's flagged or clean"
}`;

    try {
        let res;
        for (let attempt = 0; attempt < 3; attempt++) {
        res = await gotScraping({
            url: 'https://api.anthropic.com/v1/messages',
            method: 'POST',
            headers: {
                'x-api-key': anthropicApiKey,
                'anthropic-version': '2023-06-01',
                'content-type': 'application/json',
            },
            json: {
                model: 'claude-haiku-5-5',
                thinking: { type: 'disabled' }, // phân loại đơn giản → tắt thinking
                max_tokens: 1024,
                messages: [
                    {
                        role: 'user',
                        content: prompt,
                    },
                ],
            },
            responseType: 'json',
            timeout: { request: 30000 },
            throwHttpErrors: false,
        });
        // 429 / 5xx / 529 overloaded → chờ rồi thử lại
        if (res.statusCode === 429 || res.statusCode >= 500) { await sleep(5000 * (attempt + 1)); continue; }
        break;
        }

        const textBlock = res.body?.content?.find?.((b) => b.type === 'text');
        if (res.statusCode === 200 && textBlock?.text) {
            const responseText = textBlock.text;
            const usage = res.body.usage;

            // Track cost
            if (usage && costTracker) {
                costTracker.addClaudeCall(usage.input_tokens || 0, usage.output_tokens || 0);
            }
            
            // Extract JSON từ response (có thể có markdown wrapper)
            const jsonMatch = responseText.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                const analysis = JSON.parse(jsonMatch[0]);
                console.log('   🤖 Claude Analysis:', JSON.stringify(analysis));
                return { success: true, data: analysis };
            }
            return { success: false, reason: 'parse_error' };
        } else if (res.statusCode === 429) {
            console.log('   ⚠️ Claude rate limit exceeded (429)');
            return { success: false, reason: 'rate_limit' };
        } else if (res.statusCode === 401 || res.statusCode === 403) {
            console.log('   ⚠️ Claude authentication error', res.statusCode);
            return { success: false, reason: 'auth_error' };
        } else if (/credit balance/i.test(res.body?.error?.message || '')) {
            console.log('   ⚠️ Claude hết credit:', res.body.error.message);
            return { success: false, reason: 'no_credit' };
        } else {
            console.log('   ⚠️ Claude API error:', res.statusCode, res.body);
            return { success: false, reason: 'api_error' };
        }
    } catch (e) {
        console.log('   ❗ Claude API exception:', e.message);
        return { success: false, reason: 'exception' };
    }
};

// 🔍 Keyword-based detection (fallback nếu không dùng AI)
const detectProblematicContent = (title, bodyText) => {
    const text = `${title} ${bodyText}`.toLowerCase();
    
    const bettingKeywords = [
        'bet', 'betting', 'casino', 'poker', 'slot', 'jackpot', 'gambling',
        'sportsbook', 'odds', 'wager', 'bookmaker', 'bookie', 'parlay',
        'ставка', 'казино', 'азартные', // Russian
        'cược', 'cá cược', 'đánh bạc', // Vietnamese
    ];
    
    const adultKeywords = [
        'porn', 'xxx', 'adult', 'sex', 'nude', 'nsfw', 'escort',
        'webcam', 'cam girl', 'dating', 'hookup',
        'порно', 'секс', // Russian
        'khiêu dâm', 'sex', // Vietnamese
    ];

    const foundBetting = [];
    const foundAdult = [];

    // Khớp NGUYÊN TỪ (không phải chuỗi con): trước đây 'bet' khớp "better/between/alphabet",
    // 'sex' khớp "Essex", 'dating' khớp "updating" → loại nhầm hàng nghìn domain sạch.
    const hasWord = (keyword) => {
        const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(text);
    };

    for (const keyword of bettingKeywords) {
        if (hasWord(keyword)) {
            foundBetting.push(keyword);
        }
    }

    for (const keyword of adultKeywords) {
        if (hasWord(keyword)) {
            foundAdult.push(keyword);
        }
    }

    return {
        hasBetting: foundBetting.length > 0,
        hasAdult: foundAdult.length > 0,
        bettingKeywords: foundBetting.slice(0, 5),
        adultKeywords: foundAdult.slice(0, 5),
    };
};

// 📄 Đọc nội dung gốc của 1 mốc, gọi 1 lần (nhịp và thử lại: xem pace.js)
const fetchSnapshotContent = async ({ domain, timestamp, proxyUrl }) => {
    console.log(`   📄 Fetching snapshot: ${timestamp} ${domain}`);
    try {
        const content = await readSnapshot({
            original: domain,
            timestamp,
            request: (url) => gotScraping({
                url,
                responseType: 'buffer',
                followRedirect: false,
                timeout: { request: 45000 },
                retry: { limit: 0 }, // tự thử lại trong readAll, không để thư viện gọi dồn khi bị từ chối
                throwHttpErrors: false,
                ...(proxyUrl ? { proxyUrl } : {}),
            }),
        });
        if (content.success) console.log(`   ✅ [${content.pageType}] ${content.title.slice(0, 100)}${content.redirectedTo ? ` → ${content.redirectedTo}` : ''} (${content.bodyText.length} chars)`);
        else console.log(`   ⚠️ ${content.reason} for snapshot${content.retryAfter ? ` (Retry-After ${content.retryAfter})` : ''}`);
        return content;
    } catch (e) {
        console.log(`   ❗ Error fetching snapshot: ${e.message}`);
        return { success: false, networkError: true };
    }
};

// 🧹 Normalize domain input
const normalizeDomain = (input) => {
    if (!input) return '';
    
    return input
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '') // Remove protocol
        .replace(/^www\./, '')        // Remove www
        .split('/')[0]                // Remove path
        .split('?')[0]                // Remove query
        .split('#')[0];               // Remove hash
};

await Actor.main(async () => {
    const input = (await Actor.getInput()) ?? {};
    
    // Normalize domains input
    let domains = [];
    if (input.domains && Array.isArray(input.domains)) {
        domains = input.domains.map(normalizeDomain).filter(Boolean);
    } else if (input.domains && typeof input.domains === 'string') {
        // Support comma-separated string
        domains = input.domains.split(',').map(normalizeDomain).filter(Boolean);
    }

    const sleepMs = input.sleepMs ?? 2000;
    const useProxy = input.useProxy ?? true;
    const proxyGroups = input.proxyGroups ?? ['RESIDENTIAL'];
    const proxyCountryCode = input.proxyCountryCode ?? null;
    const externalProxyUrl = input.externalProxyUrl ?? null;

    // Content analysis options
    const checkContent = input.checkContent ?? true;
    const useAI = input.useAI ?? true;
    const maxSnapshotsToCheck = input.maxSnapshotsToCheck ?? 3;

    // API keys từ environment variables
    const anthropicApiKey = process.env.ANTHROPIC_API_KEY;
    const openaiApiKey = process.env.OPENAI_API_KEY;

    const env = Actor.getEnv();

    // Initialize cost tracker
    const costTracker = new CostTracker();

    // AI provider: Claude chính, OpenAI dự phòng (Claude hết credit / key lỗi → chuyển OpenAI).
    // Provider đã hỏng thì không quay lại trong run này. Cả 2 hỏng → Actor.fail (KHÔNG ghi kết quả keyword).
    const callAI = (provider, title, bodyText) => (provider === 'claude'
        ? analyzeContentWithClaude({ title, bodyText, anthropicApiKey, costTracker })
        : analyzeContentWithOpenAI({ title, bodyText, openaiApiKey, costTracker }));
    const deadProviders = new Map(); // provider → reason
    // Chỉ dùng OpenAI (đã bỏ Claude 2026-10-15). Muốn bật lại Claude làm dự phòng: thêm 'claude' vào mảng.
    const providerOrder = ['openai'].filter((p) => (p === 'claude' ? anthropicApiKey : openaiApiKey));
    let currentAIProvider = providerOrder[0] ?? null;
    let aiProviderSwitched = false;
    // Chữ "AI unavailable" trong lỗi → webapp (AI_UNAVAILABLE_RE) tạm dừng Wayback
    const failAllAI = (when) => Actor.fail(`AI unavailable ${when} (${[...deadProviders].map(([p, r]) => `${p}: ${r}`).join(', ') || 'không có OPENAI_API_KEY'}) — nạp credit OpenAI / kiểm tra OPENAI_API_KEY`);
    const markDead = (provider, reason) => {
        deadProviders.set(provider, reason);
        const next = providerOrder.find((p) => !deadProviders.has(p)) ?? null;
        if (next && next !== currentAIProvider) {
            console.log(`   🔄 ${provider} unavailable (${reason}) → chuyển sang ${next}`);
            aiProviderSwitched = true;
        }
        currentAIProvider = next;
    };
    // Phân tích 1 snapshot: thử provider hiện tại, lỗi (trừ parse_error) → provider kế tiếp.
    // Trả null = parse_error (fallback keyword cho riêng snapshot này).
    // Lỗi "cứng" (hết credit / key sai) mới coi provider là hỏng → webapp tạm dừng Wayback.
    // Lỗi thoáng qua (timeout, 5xx, 429 sau khi đã retry) → fail run KHÔNG kèm chữ "AI unavailable":
    // webapp coi như run lỗi thường (gửi lại domain, có cap) chứ không tạm dừng cả pipeline.
    const HARD_AI_FAIL = new Set(['quota_exceeded', 'no_credit', 'auth_error', 'no_api_key']);
    const analyzeWithAI = async (title, bodyText) => {
        while (currentAIProvider) {
            const result = await callAI(currentAIProvider, title, bodyText);
            if (result.success) return result.data;
            if (result.reason === 'parse_error') return null;
            if (!HARD_AI_FAIL.has(result.reason)) {
                await Actor.fail(`AI transient error mid-run (${currentAIProvider}: ${result.reason}) — run sẽ được gửi lại`);
                return null;
            }
            markDead(currentAIProvider, result.reason);
        }
        await failAllAI('mid-run');
        return null;
    };

    // Dò AI 1 lần lúc khởi động (rất rẻ): chọn provider sống được; hỏng hết → FAIL ngay, khỏi tốn công quét CDX
    if (useAI && checkContent) {
        while (currentAIProvider) {
            const probe = await callAI(currentAIProvider, 'probe', 'Riverside Bakery: fresh bread daily.');
            if (probe.success || probe.reason === 'parse_error') break;
            if (!HARD_AI_FAIL.has(probe.reason)) await Actor.fail(`AI transient error at startup (${currentAIProvider}: ${probe.reason}) — run sẽ được gửi lại`);
            markDead(currentAIProvider, probe.reason);
        }
        if (!currentAIProvider) await failAllAI('at startup');
        console.log(`AI provider: ${currentAIProvider}${deadProviders.size ? ` (hỏng: ${[...deadProviders.keys()].join(', ')})` : ''}`);
    }

    let proxyConfiguration = null;
    if (useProxy && !externalProxyUrl) {
        try {
            const proxyOptions = { groups: proxyGroups };
            if (proxyCountryCode) proxyOptions.countryCode = proxyCountryCode;

            proxyConfiguration = await Actor.createProxyConfiguration(proxyOptions);
            console.log('✅ Apify Proxy đã khởi tạo:', proxyGroups.join(', '));
            if (proxyCountryCode) console.log('   Country:', proxyCountryCode);
        } catch (e) {
            console.log('⚠️ Không thể khởi tạo Apify Proxy:', e.toString());
        }
    } else if (externalProxyUrl) {
        console.log('✅ Sử dụng external proxy');
    } else {
        console.log('ℹ️ Proxy đã tắt (useProxy = false)');
    }

    // Support startUrls format (normalize them too)
    if (!domains.length && Array.isArray(input.startUrls)) {
        domains = input.startUrls
            .map((item) => normalizeDomain(item?.url || item))
            .filter(Boolean);
    }

    console.log('Total domains:', domains.length);
    console.log('Sleep between requests:', sleepMs, 'ms');
    console.log('Check content:', checkContent);
    console.log('AI Analysis: OpenAI GPT-4o-mini');

    if (!domains.length) {
        console.log('❗ Không có domain nào → dừng.');
        return;
    }

    let processedCount = 0;
    const errorDetails = [];
    const problematicDomains = [];
    const currentYear = new Date().getFullYear();

    for (const domain of domains) {
        console.log(`\n=== Checking ${domain} ===`);

        const queries = [
            `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(domain)}&output=json`,
            `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(domain + '/*')}&output=json`,
            `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(domain)}&matchType=host&output=json`,
        ];

        let snapshotCount = 0;
        let firstYear = null;
        let lastYear = null;
        let domainAge = null;
        let errorReason = null;
        let successQuery = null;
        let allSnapshots = [];
        // CDX có TRẢ LỜI hợp lệ (HTTP 200 + JSON array, kể cả []) ít nhất 1 lần chưa.
        // false = archive.org chặn/timeout → KHÔNG được kết luận "No snapshots".
        let cdxAnswered = false;
        const CDX_ROUNDS = 3;
        let proxyUrl = null; // dùng cả cho bước tải nội dung snapshot bên dưới

        for (let round = 0; round < CDX_ROUNDS && !cdxAnswered; round++) {
        if (round > 0) {
            console.log(`   🔁 CDX không phản hồi → thử lại vòng ${round + 1}/${CDX_ROUNDS} với proxy session mới`);
            await sleep(20000 * round);
        }
        const sessionId = generateSessionId();

        proxyUrl = null;
        if (externalProxyUrl) {
            proxyUrl = externalProxyUrl;
        } else if (proxyConfiguration) {
            try {
                proxyUrl = await proxyConfiguration.newUrl(sessionId);
                console.log(`🔄 Proxy session: ${sessionId}`);
            } catch (e) {
                console.log('⚠️ Lỗi lấy proxy URL:', e.toString());
            }
        }

        // Thử từng query cho đến khi có kết quả
        for (let i = 0; i < queries.length; i++) {
            // Chỉ mở rộng sang trang con khi Wayback ĐÃ trả lời là trang chủ không có bản lưu. Câu trước
            // lỗi mạng → sang vòng mới hỏi lại, không lấy mẫu nhầm trong hàng nghìn trang con.
            if (i > 0 && !cdxAnswered) break;
            const queryUrl = queries[i];
            console.log(`📡 Query ${i + 1}: ${queryUrl.slice(0, 100)}...`);

            try {
                const requestOptions = {
                    url: queryUrl,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                        'Accept': 'application/json',
                    },
                    timeout: { request: 30000 },
                    retry: { limit: 2 },
                    throwHttpErrors: false,
                };

                if (proxyUrl) requestOptions.proxyUrl = proxyUrl;

                const res = await gotScraping(requestOptions);

                console.log(`   HTTP ${res.statusCode}, Body length: ${res.body?.length || 0}`);

                if (res.statusCode === 200 && res.body) {
                    try {
                        const data = JSON.parse(res.body);

                        console.log(`   Parsed JSON: ${Array.isArray(data) ? data.length + ' rows' : typeof data}`);
                        if (Array.isArray(data)) cdxAnswered = true;

                        if (Array.isArray(data) && data.length > 1) {
                            const snapshots = data.slice(1);
                            snapshotCount = snapshots.length;

                            if (snapshotCount > 0) {
                                const header = data[0];
                                let timestampIndex = 1;
                                let digestIndex = 5;   // CDX mặc định: urlkey,timestamp,original,mimetype,statuscode,digest,length

                                if (Array.isArray(header)) {
                                    const tsIdx = header.findIndex(h => h === 'timestamp');
                                    if (tsIdx !== -1) timestampIndex = tsIdx;
                                    const dgIdx = header.findIndex(h => h === 'digest');
                                    digestIndex = dgIdx;   // -1 nếu không có → không dedupe theo digest
                                }

                                const firstTimestamp = snapshots[0][timestampIndex];
                                const lastTimestamp = snapshots[snapshots.length - 1][timestampIndex];

                                console.log(`   First timestamp: ${firstTimestamp}, Last: ${lastTimestamp}`);

                                firstYear = String(firstTimestamp)?.slice(0, 4) || null;
                                lastYear = String(lastTimestamp)?.slice(0, 4) || null;

                                if (firstYear) {
                                    domainAge = currentYear - parseInt(firstYear, 10);
                                }

                                allSnapshots = snapshots.map(s => ({
                                    timestamp: s[timestampIndex],
                                    original: s[2] || domain,
                                    status: String(s[4] ?? ''),
                                    digest: digestIndex >= 0 ? (s[digestIndex] || null) : null,
                                }));

                                successQuery = i + 1;
                                break;
                            }
                        }
                    } catch (parseError) {
                        console.log(`   ⚠️ JSON parse error: ${parseError.message}`);
                    }
                }
            } catch (e) {
                console.log(`   ❗ Request error: ${e.message}`);
            }

            await sleep(500);
        }
        if (snapshotCount > 0) break;
        } // end CDX rounds

        if (!cdxAnswered) {
            // KHÔNG pushData → webapp coi domain là "chưa check" và tự gửi lại ở tick sau
            // (trước đây ghi "No snapshots found" → bị tính là Clean giả).
            console.log(`   ❌ CDX không phản hồi sau ${CDX_ROUNDS} vòng → bỏ qua, KHÔNG ghi kết quả`);
            errorDetails.push({ domain, reason: 'CDX unreachable' });
            processedCount += 1;
            continue;
        }

        if (snapshotCount === 0) {
            console.log(`   ⚠️ Không tìm thấy snapshot nào sau ${queries.length} queries`);
            errorReason = 'No snapshots found';
            errorDetails.push({ domain, reason: errorReason });
        }

        // CHECK CONTENT từ snapshots
        let hasBetting = false;
        let hasAdult = false;
        let problematicSnapshots = [];
        const contentHistory = []; // Array of {year, timestamp, seen, pageType, summary, hasBetting, hasAdult}
        let unreachable = 0;

        if (checkContent && allSnapshots.length > 0) {
            const snapshotsToCheck = pickSnapshots(allSnapshots, maxSnapshotsToCheck);
            console.log(`\n🔍 Checking content from ${snapshotsToCheck.length}/${allSnapshots.length} snapshots...`);

            // Nội dung đã phân tích trong domain này (hash title + body đã trích) → bắt cả trường
            // hợp digest khác nhau nhưng chữ y hệt (vd chỉ khác script/quảng cáo).
            const analyzedText = new Map(); // khoá nội dung → mục contentHistory
            const pacer = createPacer({ sleep });
            const read = async (snapshot) => {
                const content = await fetchSnapshotContent({ domain: snapshot.original, timestamp: snapshot.timestamp, proxyUrl });
                // Đứt kết nối / proxy hỏng → lấy phiên proxy khác. Bị archive.org từ chối thì giữ nguyên và nghỉ.
                if (content.networkError && proxyConfiguration) proxyUrl = await proxyConfiguration.newUrl(generateSessionId()).catch(() => proxyUrl);
                return content;
            };
            const onDone = async (snapshot, content) => {
                // Không tải được / không có gì để đọc → ghi rõ là CHƯA ĐỌC ĐƯỢC, webapp không tính là sạch.
                const pushUnread = (pageType, summary) => contentHistory.push({
                    year: snapshot.timestamp.slice(0, 4),
                    timestamp: snapshot.timestamp,
                    seen: snapshot.seen,
                    pageType,
                    summary,
                    redirectedTo: content.redirectedTo ?? null,
                    hasBetting: false,
                    hasAdult: false,
                    confidence: 'low',
                    keywords: [],
                });
                if (!content.success) {
                    unreachable++;
                    pushUnread('error', 'Không tải được bản lưu này từ Wayback.');
                } else if (!content.bodyText && !content.title) {
                    pushUnread(content.pageType, 'Bản lưu không có nội dung đọc được.');
                } else {
                    const textKey = crypto.createHash('sha1')
                        .update(`${(content.title || '').trim().toLowerCase()}\n${(content.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 3000).toLowerCase()}`)
                        .digest('hex');
                    if (analyzedText.has(textKey)) {
                        analyzedText.get(textKey).seen.push(snapshot.timestamp, ...snapshot.seen);
                        console.log(`   ↷ Trùng nội dung snapshot đã phân tích → bỏ qua AI (${snapshot.timestamp})`);
                        await pacer.gap(4000);
                        return true;
                    }
                    // Tiêu đề lộ tên sàn → kết luận luôn, không phụ thuộc AI.
                    const flagged = flagTitle(content.title);
                    let analysis = flagged && {
                        ...flagged,
                        pageType: 'spam',
                        confidence: 'high',
                        summary: `Page title carries a ${flagged.hasBetting ? 'betting brand' : 'porn phrase'}: ${content.title.slice(0, 120)}`,
                    };

                    if (!analysis && useAI) {
                        analysis = await analyzeWithAI(content.title, content.bodyText);
                        if (!analysis) console.log('   ⚠️ AI trả JSON lỗi → fallback keywords cho snapshot này');
                    }

                    if (!analysis) {
                        const keywordResult = detectProblematicContent(content.title, content.bodyText);
                        analysis = {
                            hasBetting: keywordResult.hasBetting,
                            hasAdult: keywordResult.hasAdult,
                            confidence: 'medium',
                            keywords: [...keywordResult.bettingKeywords, ...keywordResult.adultKeywords],
                            summary: `Keyword-based detection. Found: ${[...keywordResult.bettingKeywords, ...keywordResult.adultKeywords].join(', ') || 'no problematic keywords'}`,
                        };
                    }

                    // Add to content history
                    const year = snapshot.timestamp.slice(0, 4);
                    const aiType = ['site', 'expired', 'parked', 'error', 'spam', 'empty'].includes(analysis.pageType) ? analysis.pageType : 'site';
                    const entry = {
                        year,
                        timestamp: snapshot.timestamp,
                        seen: [...snapshot.seen],
                        pageType: content.pageType === 'site' ? aiType : content.pageType,
                        redirectedTo: content.redirectedTo ?? null,
                        // Cho hồ sơ domain (chủ đề, ngôn ngữ site cũ).
                        title: (content.title || '').slice(0, 200) || null,
                        lang: content.lang ?? null,
                        summary: analysis.summary || 'No summary available',
                        hasBetting: analysis.hasBetting,
                        hasAdult: analysis.hasAdult,
                        confidence: analysis.confidence,
                        keywords: analysis.keywords || [],
                    };
                    contentHistory.push(entry);
                    analyzedText.set(textKey, entry);

                    if (analysis.hasBetting || analysis.hasAdult) {
                        hasBetting = hasBetting || analysis.hasBetting;
                        hasAdult = hasAdult || analysis.hasAdult;
                        
                        problematicSnapshots.push({
                            timestamp: snapshot.timestamp,
                            url: content.snapshotUrl,
                            title: content.title?.slice(0, 100),
                            ...analysis,
                        });

                        console.log(`   🚨 FOUND ISSUE: Betting=${analysis.hasBetting}, Adult=${analysis.hasAdult}`);
                    }
                }

                // Đã phát hiện cá cược/người lớn → domain chắc chắn bị loại, khỏi phân tích tiếp.
                if (hasBetting || hasAdult) {
                    console.log('   ⏹ Đã phát hiện vấn đề → dừng sớm, bỏ các snapshot còn lại');
                    return false;
                }
                if (content.success) await pacer.gap(4000);
                return true;
            };
            // Đọc mốc mới trước: nếu bị archive.org chặn giữa chừng thì chỉ thiếu mốc cũ.
            await readAll([...snapshotsToCheck].reverse(), { read, onDone, pacer });
            contentHistory.splice(0, contentHistory.length, ...inTimeOrder(contentHistory));
            if (pacer.usedMs) console.log(`   🐢 Đã nghỉ ${Math.round(pacer.usedMs / 1000)}s vì archive.org từ chối; ${unreachable} mốc không đọc được`);
        }

        if (checkContent && allSnapshots.length > 0 && contentHistory.length === unreachable) {
            // Có snapshot nhưng không tải được trang nào để phân tích → chưa kiểm được nội dung.
            console.log('   ❌ Không tải được nội dung snapshot nào → bỏ qua, KHÔNG ghi kết quả');
            errorDetails.push({ domain, reason: 'Snapshot content unreachable' });
            processedCount += 1;
            continue;
        }

        if (hasBetting || hasAdult) {
            problematicDomains.push({
                domain,
                hasBetting,
                hasAdult,
                snapshotCount: problematicSnapshots.length,
            });
        }

        console.log(`✅ Result ${domain}:`);
        console.log(`   Snapshots: ${snapshotCount}, Age: ${domainAge} years`);
        console.log(`   Betting: ${hasBetting}, Adult: ${hasAdult}`);

        await Actor.pushData({
            domain,
            snapshotCount,
            firstYear,
            lastYear,
            domainAge,
            hasBetting,
            hasAdult,
            contentHistory, // 🆕 Array of content analysis by year
            problematicSnapshots,
            errorReason,
        });

        processedCount += 1;
        await sleep(sleepMs);
    }

    console.log('\n✅ Done.');
    console.log(`📊 Summary:`);
    console.log(`   Total domains: ${domains.length}`);
    console.log(`   Processed: ${processedCount}`);
    console.log(`   Problematic: ${problematicDomains.length}`);
    console.log(`   Errors: ${errorDetails.length}`);
    
    if (aiProviderSwitched) {
        console.log(`   🔄 AI Provider switched → ${currentAIProvider} (${[...deadProviders].map(([p, r]) => `${p}: ${r}`).join(', ')})`);
    }

    // Tính thời gian và usage
    let durationMs = null;
    try {
        if (env?.startedAt) {
            durationMs = Date.now() - new Date(env.startedAt).getTime();
        }
    } catch (e) {}

    let apifyCost = null;
    try {
        if (env?.actorRunId && env?.token) {
            let baseRoot = env.apiBaseUrl || 'https://api.apify.com';
            baseRoot = baseRoot.replace(/\/+$/, '');
            const baseUrl = baseRoot.endsWith('/v2') ? baseRoot : `${baseRoot}/v2`;
            const usageUrl = `${baseUrl}/actor-runs/${env.actorRunId}?token=${env.token}`;

            const usageRes = await gotScraping({
                url: usageUrl,
                responseType: 'json',
                throwHttpErrors: false,
            });

            if (usageRes.statusCode === 200 && usageRes.body?.data) {
                apifyCost = usageRes.body.data.usageTotalUsd ?? null;
            }
        }
    } catch (e) {}

    const apiCostSummary = costTracker.getSummary();
    const totalAPICost = apiCostSummary.total.cost;
    const totalCost = (apifyCost || 0) + totalAPICost;

    const datasetUrl = env?.defaultDatasetId
        ? `https://api.apify.com/v2/datasets/${env.defaultDatasetId}/items?clean=true&format=csv`
        : 'N/A';

    console.log(`\n📦 Dataset URL: ${datasetUrl}`);
    if (durationMs != null) console.log(`⏱️  Duration: ${formatDuration(durationMs)}`);
    
    console.log(`\n💰 Cost Breakdown:`);
    console.log(`   Apify Platform: $${(apifyCost || 0).toFixed(4)}`);
    console.log(`   OpenAI API: $${apiCostSummary.openai.cost.toFixed(4)} (${apiCostSummary.openai.calls} calls, ${apiCostSummary.openai.inputTokens} in / ${apiCostSummary.openai.outputTokens} out)`);
    console.log(`   Claude API: $${apiCostSummary.claude.cost.toFixed(4)} (${apiCostSummary.claude.calls} calls, ${apiCostSummary.claude.inputTokens} in / ${apiCostSummary.claude.outputTokens} out)`);
    console.log(`   Total API Cost: $${totalAPICost.toFixed(4)}`);
    console.log(`   💵 TOTAL COST: $${totalCost.toFixed(4)}`);

    // Save cost summary to dataset
    await Actor.setValue('cost-summary', {
        apifyCost: apifyCost || 0,
        apiCost: apiCostSummary,
        totalCost,
        duration: durationMs,
        processedDomains: processedCount,
    });

    if (problematicDomains.length > 0) {
        console.log(`\n🚨 Problematic domains (${problematicDomains.length}):`);
        for (const item of problematicDomains.slice(0, 10)) {
            const issues = [];
            if (item.hasBetting) issues.push('Betting');
            if (item.hasAdult) issues.push('Adult');
            console.log(`   • ${item.domain} - ${issues.join(', ')}`);
        }
        if (problematicDomains.length > 10) {
            console.log(`   ...and ${problematicDomains.length - 10} more`);
        }
    }
});
