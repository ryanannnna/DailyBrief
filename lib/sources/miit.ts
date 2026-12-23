import { curlFetch } from "./curl-fetch";
import type { RawArticle, SourceDef } from "./types";

/**
 * 工业和信息化部政策文件没有 RSS。官网栏目页只做 JS 跳转，真正的列表由
 * 站内检索接口 `search-front-server/api/search/info` 返回 JSON：
 *   cateid=57 → 政策文件（部令、通知、指南、标准体系建设指南…）
 *   cateid=61 → 政策解读（一图读懂、司局解读）
 * 接口按发布时间倒序返回，正好适合每天拉最新一批。
 */
const API = "https://www.miit.gov.cn/search-front-server/api/search/info";
const ORIGIN = "https://www.miit.gov.cn";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  Referer: "https://www.miit.gov.cn/search/wjfb.html",
};

interface MiitHit {
  data?: {
    title_text?: string;
    title?: string;
    url?: string;
    jsearch_date?: string;
  };
}

export async function fetchMiitPolicy(source: SourceDef): Promise<RawArticle[]> {
  const cateid = source.categoryCode;
  if (!cateid) return [];
  const limit = source.fetchLimit ?? 20;
  const url = `${API}?websiteid=110000000000000&q=&p=1&pg=${limit}&cateid=${cateid}`;
  const body = await curlFetch(url, HEADERS);
  const json = JSON.parse(body) as {
    data?: { searchResult?: { dataResults?: MiitHit[] } };
  };
  const hits = json.data?.searchResult?.dataResults ?? [];
  const keywords = source.keywords ?? [];

  const articles: RawArticle[] = [];
  for (const hit of hits) {
    const d = hit.data;
    if (!d) continue;
    const title = (d.title_text ?? d.title ?? "").replace(/\s+/g, " ").trim();
    if (!title) continue;
    if (keywords.length > 0 && !keywords.some((k) => title.includes(k))) continue;

    let link: string;
    try {
      link = new URL(d.url ?? "", ORIGIN).href;
    } catch {
      continue;
    }

    articles.push({
      sourceId: source.id,
      title,
      url: link,
      excerpt: "",
      publishedAt: d.jsearch_date
        ? new Date(`${d.jsearch_date}T08:00:00+08:00`)
        : undefined,
      category: source.category,
    });
  }
  return articles;
}
