import { curlFetch } from "./curl-fetch";
import type { RawArticle, SourceDef } from "./types";

/**
 * 中国政府网政策文件库（国务院公文 + 部门文件 + 解读/答记者问）同样没有 RSS，
 * 官方站内检索接口 `sousuo.www.gov.cn/search-gov/data` 返回 JSON：
 *   t=zhengcelibrary → 政策文件库
 *   catMap.gongwen   → 国务院文件
 *   catMap.bumenfile → 部门文件
 *   catMap.otherfile → 解读、答记者问、发布会
 * 只取近 `months` 个月内的条目，避免旧政策反复占据版面。
 */
const MAX_AGE_MONTHS = 6;

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  Referer: "https://sousuo.www.gov.cn/",
};

interface GovItem {
  title?: string;
  url?: string;
  pubtime?: string | number;
  pubtimeStr?: string;
  puborg?: string;
  pcode?: string;
  summary?: string;
}

const stripTags = (s: string | undefined): string =>
  (s ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

function itemDate(it: GovItem): Date | undefined {
  const ms = Number(it.pubtime);
  if (Number.isFinite(ms) && ms > 0) return new Date(ms);
  const m = (it.pubtimeStr ?? "").match(/(\d{4})\.(\d{2})\.(\d{2})/);
  if (m) return new Date(`${m[1]}-${m[2]}-${m[3]}T08:00:00+08:00`);
  return undefined;
}

export async function fetchGovCnPolicy(source: SourceDef): Promise<RawArticle[]> {
  const query = source.searchQuery;
  if (!query) return [];
  const limit = source.fetchLimit ?? 20;
  const url = `${source.url}?t=zhengcelibrary&q=${encodeURIComponent(query)}&p=1&n=${limit}`;
  const body = await curlFetch(url, HEADERS);
  const json = JSON.parse(body) as {
    searchVO?: { catMap?: Record<string, { listVO?: GovItem[] }> };
  };
  const catMap = json.searchVO?.catMap ?? {};
  const cutoff = Date.now() - MAX_AGE_MONTHS * 30 * 24 * 3600 * 1000;

  const articles: RawArticle[] = [];
  const seenUrls = new Set<string>();
  for (const bucket of ["bumenfile", "gongwen", "otherfile"]) {
    for (const it of catMap[bucket]?.listVO ?? []) {
      const title = stripTags(it.title);
      const link = (it.url ?? "").trim();
      if (!title || !link || !link.startsWith("http") || seenUrls.has(link)) continue;
      const published = itemDate(it);
      if (!published || published.getTime() < cutoff) continue;
      seenUrls.add(link);
      articles.push({
        sourceId: source.id,
        title,
        url: link,
        excerpt: stripTags(it.summary).slice(0, 200),
        publishedAt: published,
        category: source.category,
      });
    }
  }
  // 检索接口每个桶各返回 n 条，三桶合起来会明显盖过协会/工信部源，
  // 这里统一截到 15 条最新，保证政策池里各家占比均衡。
  return articles
    .sort(
      (a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0),
    )
    .slice(0, 15);
}
