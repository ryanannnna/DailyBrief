import { jsonrepair } from "jsonrepair";
import { LlmIncompleteResponseError } from "./errors";
import { runLlm } from "./llm";
import { extractJson } from "./json-util";
import { SYSTEM_PROMPT_DIGEST_EN, SYSTEM_PROMPT_DIGEST_ZH } from "./prompts";
import { REPORT_LOCALE } from "../sources/registry";
import type { Category, RawArticle } from "../sources/types";

const SYSTEM_PROMPT_DIGEST =
  REPORT_LOCALE === "en" ? SYSTEM_PROMPT_DIGEST_EN : SYSTEM_PROMPT_DIGEST_ZH;

export interface BriefItem {
  title: string;
  url: string;
  source: string;
  summary: string;
  importance: number;
}

export interface DailyReport {
  hero_headline: string;
  daily_overview: string;
  tech_briefs: BriefItem[];
  finance_briefs: BriefItem[];
  politics_briefs: BriefItem[];
  editor_note: string;
  keywords: string[];
  /** Optional trading-signals section, present when scripts/daily.ts ran successfully. */
  trading?: TradingSection;
}

import type { TickerAnalysis } from "../trading/signals";
import type { CryptoGlobalStats } from "../trading/coingecko";
import type { FearGreedSnapshot } from "../trading/fear-greed";
import type { TradingCommentary } from "./trading-commentary";

export interface TradingSection extends TradingCommentary {
  generated_at: string;
  tickers: TickerAnalysis[];
  crypto_fear_greed?: FearGreedSnapshot;
  crypto_global?: CryptoGlobalStats;
}

export interface ArticleInput extends RawArticle {
  source: string;
}

const PER_CATEGORY_LIMIT: Record<Category, number> = {
  tech: 30,
  finance: 28,
  politics: 28,
};

/**
 * 政策类内容保鲜期更长：部委文件与解读往往发布后数周才被行业引用，
 * 而科技/产业新闻超过两周基本失效。
 */
const MAX_AGE_DAYS: Record<Category, number> = {
  tech: 14,
  finance: 14,
  politics: 45,
};

const FALLBACK_BRIEF_LIMIT: Record<Category, number> = {
  tech: 5,
  finance: 5,
  politics: 3,
};

/**
 * Pick `limit` items from `items` so every source gets a fair shot.
 *
 * Why this exists: the previous `slice(0, limit)` honored insertion order,
 * which is the source-iteration order in daily.ts. That gave whichever
 * source came first 100% of the quota — e.g. all 25 tech slots filled by
 * Hacker News before GitHub Trending / Solidot / V2EX / 阮一峰 got a turn.
 *
 * Strategy: drop items older than MAX_AGE_DAYS, group by sourceId,
 * sort each bucket newest-first, then round-robin one item per source
 * until we hit the limit. Sources with fewer items naturally drop out
 * and others absorb the slack.
 */
function selectRoundRobin(
  items: ArticleInput[],
  limit: number,
  category: Category,
): ArticleInput[] {
  const cutoff = Date.now() - MAX_AGE_DAYS[category] * 86_400_000;
  const fresh = items.filter(
    (it) => !it.publishedAt || it.publishedAt.getTime() >= cutoff,
  );

  const bySource = new Map<string, ArticleInput[]>();
  for (const it of fresh) {
    const arr = bySource.get(it.sourceId) ?? [];
    arr.push(it);
    bySource.set(it.sourceId, arr);
  }
  for (const arr of bySource.values()) {
    arr.sort(
      (a, b) =>
        (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0),
    );
  }

  const buckets = Array.from(bySource.values());
  const out: ArticleInput[] = [];
  let madeProgress = true;
  while (out.length < limit && madeProgress) {
    madeProgress = false;
    for (const b of buckets) {
      if (b.length === 0) continue;
      out.push(b.shift()!);
      madeProgress = true;
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * Keep the report publishable when both digest-generation attempts return
 * malformed/truncated JSON. The HTML view is driven by the raw article
 * sidecar, while this fallback preserves useful Markdown/JSON brief items
 * using summaries that earlier enrichment stages already produced.
 */
export function buildFallbackDailyReport(
  articles: ArticleInput[],
): DailyReport {
  const grouped: Record<Category, ArticleInput[]> = {
    tech: [],
    finance: [],
    politics: [],
  };
  for (const article of articles) grouped[article.category].push(article);

  const toBriefs = (category: Category): BriefItem[] =>
    selectRoundRobin(
      grouped[category],
      FALLBACK_BRIEF_LIMIT[category],
      category,
    ).map((article) => {
      const summary =
        article.summary?.trim() ||
        article.excerpt?.trim() ||
        article.title.trim();
      return {
        title: article.title,
        url: article.url,
        source: article.source,
        summary: summary.slice(0, 400),
        importance: 5,
      };
    });

  return {
    hero_headline: "",
    daily_overview: "",
    tech_briefs: toBriefs("tech"),
    finance_briefs: toBriefs("finance"),
    politics_briefs: toBriefs("politics"),
    editor_note: "",
    keywords: [],
  };
}

function isRecoverableDigestOutputError(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    error instanceof LlmIncompleteResponseError
  );
}

async function callOnce(userPayloadJson: string): Promise<DailyReport> {
  // Claude Code CLI's built-in system prompt biases the model toward
  // conversational markdown output. Anchor the format expectation in the
  // user message (instruction recency wins) *and* explicitly demand every
  // schema field be populated — without this Sonnet has been observed to
  // emit a JSON shell with empty arrays to "satisfy" a JSON-only ask.
  const userPrompt =
    REPORT_LOCALE === "en"
      ? [
          "**Output language: ENGLISH ONLY.** Every string value in the JSON — hero_headline, daily_overview, every brief's title/summary, editor_note, keywords — must be written entirely in English. No Chinese characters anywhere.",
          "",
          "Your task: generate today's daily brief from the candidate news below. **The response MUST be a single valid JSON object** — starts with `{`, ends with `}`, no markdown, no code fences, no explanations.",
          "",
          "The JSON must contain every field non-empty (briefs arrays per the system-prompt counts):",
          "  - hero_headline: 10-25 word headline of the day",
          "  - daily_overview: **150-250 word** paragraph covering tech / finance / politics signals so a reader sees the whole picture at a glance",
          "  - tech_briefs: **3-5** tech BriefItems",
          "  - finance_briefs: **3-5** finance BriefItems",
          "  - politics_briefs: **2-3** politics BriefItems",
          "  - editor_note: 30-60 word editor's note",
          "  - keywords: 5-8 keywords",
          "",
          "BriefItem fields: title, url (copied verbatim from candidate), source, summary, importance (1-10).",
          "**Quote rule (important!)**: For any quotation INSIDE a JSON string, use single quotes ' or curly quotes '\" — **never** raw double quotes \", which break JSON parsing.",
          "No trailing commas.",
          "",
          `Candidate news (JSON array, ${userPayloadJson.length} chars):`,
          userPayloadJson,
        ].join("\n")
      : [
          "你的任务：根据下方候选新闻，生成一份当日简报，**响应必须是一个合法 JSON 对象**——以 `{` 开头，以 `}` 结尾，不要 markdown / 不要代码围栏 / 不要任何解释。",
          "",
          "JSON 必须包含全部字段且不能为空（briefs 数组按 system prompt 规定的条数填充）：",
          "  - hero_headline: 12-28 字，突出工业设计行业最重要变化",
          "  - daily_overview: **180-260 字**，按国内政策、产业市场、设计工具/GitHub 的顺序概括",
          "  - tech_briefs: **3-5 条**，优先 design-tools 与 AI 设计/开源工具",
          "  - finance_briefs: **4-6 条**，优先 industry 产业、市场与企业动态",
          "  - politics_briefs: **4-5 条**，至少 3 条来自 china 国内时政（部委政策、标准、地方举措优先，政策原文与解读分条呈现；与设计无关但重要的国内要闻也可入选）",
          "  - editor_note: 40-90 字，给出工业设计师可执行的跟进建议",
          "  - keywords: 6-10 个关键词",
          "",
          "候选条目的 subcategory 用于判断栏目优先级；url 必须从候选条目原样选取。",
          "BriefItem 字段：title、url、source、summary、importance(1-10)。",
          "**引号规则（重要！）**：JSON 字符串内的中文引用请使用**中文全角引号**「」或者 “”，**绝对不要**用英文双引号 \" —— 那会导致 JSON 解析失败。例：写 商务部回应「内卷」 而不是 商务部回应\"内卷\"。",
          "不要使用单引号、不要末尾多余逗号。",
          "",
          "候选新闻（JSON 数组，共 " + userPayloadJson.length + " 字符）：",
          userPayloadJson,
        ].join("\n");
  const { text } = await runLlm({
    systemPrompt: SYSTEM_PROMPT_DIGEST,
    userPrompt,
  });
  const cleaned = extractJson(text);
  let parsed: Partial<DailyReport>;
  try {
    parsed = JSON.parse(cleaned) as Partial<DailyReport>;
  } catch (strictErr) {
    // LLMs routinely emit JSON with unescaped quotes inside Chinese
    // strings (e.g. 商务部回应"内卷"). jsonrepair fixes most of these
    // mechanically before we ever surface a failure.
    try {
      const repaired = jsonrepair(cleaned);
      parsed = JSON.parse(repaired) as Partial<DailyReport>;
      console.warn("[pipeline] JSON.parse failed but jsonrepair recovered");
    } catch {
      try {
        const fs = await import("node:fs");
        fs.mkdirSync("logs", { recursive: true });
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        fs.writeFileSync(`logs/claude-raw-${ts}.txt`, text, "utf8");
        fs.writeFileSync(`logs/claude-cleaned-${ts}.txt`, cleaned, "utf8");
        console.warn(
          `[pipeline] both JSON.parse and jsonrepair failed; raw at logs/claude-raw-${ts}.txt`,
        );
      } catch {
        // best-effort logging
      }
      throw strictErr;
    }
  }
  return {
    hero_headline: parsed.hero_headline ?? "",
    daily_overview: parsed.daily_overview ?? "",
    tech_briefs: parsed.tech_briefs ?? [],
    finance_briefs: parsed.finance_briefs ?? [],
    politics_briefs: parsed.politics_briefs ?? [],
    editor_note: parsed.editor_note ?? "",
    keywords: parsed.keywords ?? [],
  };
}

/**
 * Policy is the first thing the reader wants, but LLMs drift toward
 * whatever headline looks punchiest and sometimes return a single
 * politics item on a day with dozens of fresh policy hits. Top the
 * section back up to `floor` from unused domestic-politics candidates so the
 * brief never ships with a hollow policy block.
 */
const DESIGN_RELEVANCE = [
  "工业设计",
  "研发设计",
  "设计",
  "制造业",
  "新型工业化",
  "智能制造",
  "人工智能",
  "消费品",
  "轻工业",
  "装备",
  "标准",
  "知识产权",
  "专利",
  "职称",
  "人才",
  "质量",
  "产业链",
  "中小企业",
  "数字化转型",
  "绿色",
];

function designRelevance(title: string): number {
  return DESIGN_RELEVANCE.reduce((n, kw) => (title.includes(kw) ? n + 1 : n), 0);
}

function ensurePoliticsFloor(
  briefs: BriefItem[],
  candidates: Array<{
    title: string;
    url: string;
    source: string;
    subcategory: string;
    excerpt: string;
    published: string;
  }>,
  floor = 3,
): BriefItem[] {
  if (briefs.length >= floor) return briefs;
  const usedUrls = new Set(briefs.map((b) => b.url));
  const fillers = candidates
    .filter((c) => c.subcategory === "china" && !usedUrls.has(c.url))
    .map((c) => ({ c, score: designRelevance(c.title) }))
    // Relevance first, then the candidate's existing (recency-ordered) position.
    .sort((a, b) => b.score - a.score)
    .filter(({ score }) => score > 0)
    .slice(0, floor - briefs.length)
    .map<BriefItem>(({ c }) => ({
      title: c.title,
      url: c.url,
      source: c.source,
      summary: c.excerpt || `据${c.source}最新发布，${c.title}。`,
      importance: 6,
    }));
  if (fillers.length > 0) {
    console.log(
      `[pipeline] politics_briefs had ${briefs.length}, backfilled ${fillers.length} domestic-politics item(s)`,
    );
  }
  return [...briefs, ...fillers];
}

/**
 * Briefs must point at a real candidate and appear once. DeepSeek
 * occasionally re-uses one URL under a second, invented headline, or
 * emits a plausible-looking URL that was never in the payload. Both
 * break the reader's trust, so unknown URLs are dropped and repeats are
 * collapsed to the higher-importance copy.
 */
function sanitizeBriefs(
  briefs: BriefItem[],
  candidates: Array<{ url: string }>,
): BriefItem[] {
  const known = new Set(candidates.map((c) => c.url.replace(/\/+$/, "")));
  const byUrl = new Map<string, BriefItem>();
  let unknown = 0;
  for (const b of briefs) {
    const key = (b.url ?? "").replace(/\/+$/, "");
    if (!known.has(key)) {
      unknown += 1;
      continue;
    }
    const prev = byUrl.get(key);
    if (!prev || (b.importance ?? 0) > (prev.importance ?? 0)) byUrl.set(key, b);
  }
  if (unknown > 0) {
    console.log(`[pipeline] dropped ${unknown} brief(s) with URLs absent from candidates`);
  }
  return [...byUrl.values()];
}

export async function generateDailyReport(
  articles: ArticleInput[],
  callDigest: (userPayloadJson: string) => Promise<DailyReport> = callOnce,
): Promise<{ report: DailyReport; tokensUsed: number }> {
  const grouped: Record<Category, ArticleInput[]> = {
    tech: [],
    finance: [],
    politics: [],
  };
  for (const a of articles) grouped[a.category].push(a);

  const compact = (Object.keys(grouped) as Category[]).flatMap((c) =>
    selectRoundRobin(grouped[c], PER_CATEGORY_LIMIT[c], c),
  );

  const userPayload = compact.map((a, i) => ({
    n: i + 1,
    title: a.title,
    url: a.url,
    source: a.source,
    category: a.category,
    subcategory: a.subcategory ?? "",
    excerpt: (a.excerpt ?? "").slice(0, 200),
    published: a.publishedAt?.toISOString() ?? "",
  }));
  const userPayloadJson = JSON.stringify(userPayload);

  let report: DailyReport;
  try {
    report = await callDigest(userPayloadJson);
  } catch (firstErr) {
    // One retry covers transient provider interruptions and occasional
    // narration/malformed JSON on the first response.
    console.warn(
      `[pipeline] first digest call failed, retrying: ${
        firstErr instanceof Error ? firstErr.message : String(firstErr)
      }`,
    );
    try {
      report = await callDigest(userPayloadJson);
    } catch (secondErr) {
      if (
        isRecoverableDigestOutputError(firstErr) &&
        isRecoverableDigestOutputError(secondErr)
      ) {
        console.warn(
          "[pipeline] digest output invalid after 2 attempts; using enriched-article fallback",
        );
        report = buildFallbackDailyReport(articles);
      } else {
        // Auth, quota, networking, and configuration failures remain fatal;
        // silently publishing through those would hide actionable problems.
        throw secondErr;
      }
    }
  }

  // Max subscription has no per-call token meter — we expose 0 for schema
  // compatibility; consumers should treat 0 as "metric not available".
  report.tech_briefs = sanitizeBriefs(report.tech_briefs, userPayload);
  report.finance_briefs = sanitizeBriefs(report.finance_briefs, userPayload);
  report.politics_briefs = sanitizeBriefs(report.politics_briefs, userPayload);
  report.politics_briefs = ensurePoliticsFloor(report.politics_briefs, userPayload);
  return { report, tokensUsed: 0 };
}
