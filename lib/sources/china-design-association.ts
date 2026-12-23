import * as cheerio from "cheerio";
import { curlFetch } from "./curl-fetch";
import type { RawArticle, SourceDef } from "./types";

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9",
};

/**
 * Scraper for the China Industrial Design Association mobile column pages.
 * The site does not expose a stable RSS feed, but list items are server
 * rendered in `ul.first_list > li` with an anchor and a YYYY-MM-DD date.
 */
export async function fetchChinaDesignAssociation(
  source: SourceDef,
): Promise<RawArticle[]> {
  const html = await curlFetch(source.url, BROWSER_HEADERS);
  const $ = cheerio.load(html);

  const articles: RawArticle[] = [];

  for (const li of $("ul.first_list > li").toArray()) {
    const anchor = $(li).find("a[href]").first();
    const href = anchor.attr("href")?.trim();
    const title = anchor
      .text()
      .replace(/^[●•·\s]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    const dateText = $(li)
      .find(".time")
      .text()
      .trim()
      .match(/\d{4}-\d{2}-\d{2}/)?.[0];

    if (!href || !title) continue;

    let url: string;
    try {
      url = new URL(href, source.url).href;
    } catch {
      continue;
    }

    articles.push({
      sourceId: source.id,
      title,
      url,
      // Column pages carry no per-item abstract; leave excerpt empty so the
      // AI writes its own summary instead of echoing the column's boilerplate.
      excerpt: "",
      publishedAt: dateText
        ? new Date(`${dateText}T00:00:00+08:00`)
        : undefined,
      category: source.category,
    });

    if (articles.length >= 30) break;
  }

  return articles;
}
