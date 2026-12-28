// Câu hỏi gửi AI cho một mốc. Dùng chung cho mọi nhà cung cấp AI.
const RULES = `If the text shows a redirect or embedded URL, judge that destination too (e.g. a gambling or porn domain name). Random numeric domains (e.g. 265552.com) or links with /register?id=, agent or referral codes are gambling affiliate redirects: set hasBetting to true. Chinese titles stuffed with adult-video search phrases (e.g. 日韩中文字幕, 日韩专区) are adult streaming spam: set hasAdult to true.
Judge the TITLE as well as the body: many expired domains are reused as fake company sites (machinery, chemicals, schools...) whose title or keywords carry a betting brand. Set hasBetting to true when such a brand appears, even if the body looks like a normal company: 8xbet, bet365 / 365英国上市, 188bet, W88, FB88, Leyu 乐鱼, Kaiyun 开云, 华体会, 米乐, 安博体育, 爱游戏, 九游, 星空体育, 完美体育, 乐动体育, 万博, 必威, 亚博, 永利皇宫, 威尼斯人, 新葡京, 金沙, 太阳城, 金年会, 万球通, 体育投注, 娱乐城, 棋牌, 彩票, and pirate football streams funded by bookmakers (Xoilac, 90phut, Cakhia). Real sports clubs, sports news and real companies without such a brand are NOT betting.
"[Hidden links: ...]" lists links that visitors cannot see: gambling or porn names there are injected spam, set the flag.
A parked or for-sale page with ad links, tracking URLs or a plain redirect is NOT betting or adult unless the text or the destination domain itself names gambling or porn. Never guess from the mere presence of URLs.
A domain marketplace or a list of domain names for sale is "parked": words inside the names on sale (Bingo, Poker, Sex...) are merchandise, NOT evidence.
Investing, crowdfunding, loans, crypto, prize draws of a shop and "financial risk" are NOT betting. Flag only what the page explicitly names; never flag because something "could be interpreted as" or "resembles" gambling.
"pageType": "site" = real content of a website; "expired" = expired domain / renewal notice; "parked" = parked, for-sale, coming-soon or hosting placeholder page; "error" = error, suspended or blocked page; "spam" = auto-generated spam, doorway, scam or hacked page unrelated to the domain; "empty" = nothing meaningful to judge.`;

/** `flagged`: kết luận của lượt đọc đầu; có thì đây là lượt đọc lại trước khi gắn cờ. */
export function buildPrompt({ title, bodyText, flagged }) {
    const review = flagged ? `
A first reader flagged this page (hasBetting: ${!!flagged.hasBetting}, hasAdult: ${!!flagged.hasAdult}) because: ${String(flagged.summary || '').slice(0, 400)}
That reader is sometimes wrong. Judge the page again yourself. Keep a flag only if you can point to the exact words or destination domain above that name gambling or porn; otherwise set it to false.
` : '';
    return `Analyze this historical website content and determine if it contains betting/gambling or adult content.

Title: ${title || 'N/A'}

Body text (first 3000 chars):
${bodyText?.slice(0, 3000) || 'N/A'}

${RULES}
${review}
Respond in JSON format only:
{
  "pageType": "site/expired/parked/error/spam/empty",
  "hasBetting": true/false,
  "hasAdult": true/false,
  "confidence": "high/medium/low",
  "keywords": ["keyword1", "keyword2"],
  "summary": "Brief explanation of what the website is about and why it's flagged or clean"
}`;
}

/**
 * AI gắn cờ → hỏi lại một lần, lượt hai mới quyết định. analyze(flagged?) → kết luận hoặc null.
 * Lượt hai không trả lời được thì giữ cờ: thà xem lại một tên tốt còn hơn cho qua tên xấu.
 */
export async function judge(analyze) {
    const first = await analyze();
    if (!first || !(first.hasBetting || first.hasAdult)) return first;
    return (await analyze(first)) || first;
}
