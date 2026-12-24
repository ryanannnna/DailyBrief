/**
 * AI Service worker —— 由 GitHub Actions 调起，读取 app/queue 下的任务，
 * 调用 DeepSeek（key 只存在仓库 Secrets），把结果写到 out/app/results/<id>.json。
 *
 * 任务格式（app/queue/<id>.json）：
 *   { "id": "xxx", "task": "classify|summarize|extract|ocr|weekly", "payload": { title, content, url, kind } }
 * 结果格式：
 *   { "id": "xxx", "task": "...", "ok": true, "data": {...}, "ts": "ISO" }
 */
import fs from "node:fs/promises";
import path from "node:path";
import * as cheerio from "cheerio";

const API_URL = process.env.DEEPSEEK_API_URL || "https://api.deepseek.com/chat/completions";
const API_KEY = process.env.DEEPSEEK_API_KEY || "";
const MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";
const VISION_MODEL = process.env.DEEPSEEK_VISION_MODEL || "deepseek-flash";
const QUEUE_DIR = process.env.QUEUE_DIR || "app/queue";
const OUT_DIR = process.env.OUT_DIR || "out/app/results";
const MAX_ITEMS = Number(process.env.MAX_ITEMS || 12);
const DRY_RUN = process.env.DRY_RUN === "1";

const SYSTEM = `你是工业设计师的个人知识助理。只输出 JSON，不要任何解释、不要 markdown 代码块。`;

const TASK_PROMPTS = {
  classify: `任务：给一条笔记做分类与提炼。
输出 JSON：
{"tags":["3-6 个中文标签，具体到专业词，不要泛词"],"folder":"建议的文件夹名（2-6 字，如 结构工艺/行业政策/市场观察/AI工具/设计方法/人机工程）","summary":"80-120 字中文摘要，讲清这条内容是什么、对我做工业设计有什么用处","related":["最多 2 个可能相关的方向"]}
要求：标签可以多个（一条内容可以同时属于多个分类）；不要出现「其他」「杂项」。`,

  summarize: `任务：把这条笔记整理成可直接用的知识卡片素材。
输出 JSON：
{"summary":"三句话讲清核心（120 字内）","actions":["我可以马上做的 1-2 个具体动作"],"weak_points":["我的理解里可能站不住或需要验证的点，最多 2 条"],"questions":["3 个由这条内容衍生的自测问题"]}
要求：口语、具体，不要空话；不确定的地方直接写「需要验证」。`,

  cards: `任务：把这条笔记拆成多张复习抽卡（可一条知识拆多张）。
输出 JSON：
{"cards":[{"q":"问题或前半句提示","a":"答案或需要补全的后半句"}]}
要求：3-6 张；每张只考一个点；问题要能独立看懂；答案 15-80 字，必须来自原文信息，不要臆造。`,

  weekly: `任务：基于用户一周的新知、反思、收录和复习记录，生成周报洞察。只使用输入中的事实，不编造政策、数据、书名或经历；证据不足时明确说“记录不足”。
输出 JSON：
{"summary":"120 字内整体脉络，指出本周关注重心和未闭环之处","themes":[{"name":"主题名","takeaway":"结合多条记录得到的判断，80 字内","evidence":"对应的标题或关键词"}],"actions":["2-4 个下周可执行动作，具体到作品、调研、整理或验证"],"questions":["2-3 个值得继续验证的问题"]}
要求：用户是工业设计师，优先联系设计方法、结构工艺、行业政策、市场观察、AI 工具和作品集/项目表达；不要空泛鸡汤。`,
};

function bad(msg) {
  return { ok: false, data: null, error: msg };
}

function extractJson(text) {
  if (!text) return null;
  let s = String(text).trim();
  s = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

async function callDeepSeek(task, payload) {
  const user = task === "weekly"
    ? `周报周期：${payload.range || "(未指定)"}\n以下是本周结构化记录：\n${(payload.digest || "").slice(0, 14000)}\n\n${TASK_PROMPTS[task]}`
    : `笔记类型：${payload.kind || "note"}
标题：${payload.title || "(无)"}
原文链接：${payload.url || "(无)"}
正文：
${(payload.content || "").slice(0, 4000)}

${TASK_PROMPTS[task]}`;

  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: task === "weekly" ? 0.4 : 0.3,
      max_tokens: task === "weekly" ? 2200 : 1200,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: user },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`deepseek ${res.status}: ${body.slice(0, 300)}`);
  }
  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content || "";
  const parsed = extractJson(text);
  if (!parsed) throw new Error("模型返回不是合法 JSON");
  return parsed;
}

async function visionOcr(payload) {
  const image = String(payload.image || "");
  if (!/^data:image\/(png|jpe?g|webp|gif);base64,/.test(image)) {
    throw new Error("缺少合法图片 dataURL");
  }
  if (image.length > 6_000_000) throw new Error("图片过大，请压缩后再识别");
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: VISION_MODEL,
      temperature: 0,
      max_tokens: 2500,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "识别这张截图/照片中的文字，按原有阅读顺序输出。保留换行、列表和关键数字；不要解释、不要总结。若没有文字，返回空字符串。只输出 JSON：{\"text\":\"识别到的全文\"}",
            },
            { type: "image_url", image_url: { url: image } },
          ],
        },
      ],
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`vision ${res.status}: ${body.slice(0, 300)}`);
  }
  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content || "";
  const parsed = extractJson(content);
  const text = parsed && typeof parsed.text === "string" ? parsed.text : String(content);
  return { text: text.replace(/```json|```/g, "").trim().slice(0, 8000) };
}

async function extractArticle(payload) {
  const url = String(payload.url || "").trim();
  if (!/^https?:\/\//.test(url)) throw new Error("缺少合法 url");
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      "user-agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
      accept: "text/html,application/xhtml+xml",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
  });
  if (!res.ok) throw new Error("抓取失败 HTTP " + res.status);
  const html = await res.text();
  const $ = cheerio.load(html);
  const title = (
    $('meta[property="og:title"]').attr("content") ||
    $("title").text() ||
    ""
  ).trim();
  $('script,style,noscript,iframe,svg,nav,footer,header,form,aside').remove();
  const selectors = [
    "#js_content",
    "article",
    ".article-content",
    ".article__content",
    ".post-content",
    ".entry-content",
    ".rich_media_content",
    "main",
    ".content",
    "body",
  ];
  let best = "";
  for (const sel of selectors) {
    const text = $(sel)
      .text()
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/\n\s+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (text.length > best.length) best = text;
    if (best.length > 2000) break;
  }
  if (best.length < 200) {
    throw new Error("正文过短，可能需要登录或被平台反爬，请手动粘贴正文");
  }
  return {
    title: title.slice(0, 200),
    content: best.slice(0, 8000),
    url,
  };
}

function normalize(task, data) {
  if (task === "classify") {
    return {
      tags: Array.isArray(data.tags) ? data.tags.slice(0, 8).map(String) : [],
      folder: typeof data.folder === "string" ? data.folder.slice(0, 12) : "",
      summary: typeof data.summary === "string" ? data.summary : "",
      related: Array.isArray(data.related) ? data.related.slice(0, 3).map(String) : [],
    };
  }
  if (task === "summarize") {
    return {
      summary: typeof data.summary === "string" ? data.summary : "",
      actions: Array.isArray(data.actions) ? data.actions.slice(0, 3).map(String) : [],
      weak_points: Array.isArray(data.weak_points) ? data.weak_points.slice(0, 3).map(String) : [],
      questions: Array.isArray(data.questions) ? data.questions.slice(0, 5).map(String) : [],
    };
  }
  if (task === "cards") {
    const cards = Array.isArray(data.cards) ? data.cards : [];
    return {
      cards: cards
        .filter((c) => c && c.q && c.a)
        .slice(0, 6)
        .map((c) => ({ q: String(c.q).slice(0, 200), a: String(c.a).slice(0, 400) })),
    };
  }
  if (task === "weekly") {
    const themes = Array.isArray(data.themes) ? data.themes : [];
    return {
      summary: typeof data.summary === "string" ? data.summary.slice(0, 500) : "",
      themes: themes.slice(0, 4).map((t) => typeof t === "string"
        ? { name: "主题", takeaway: t.slice(0, 400), evidence: "" }
        : {
            name: String(t?.name || "主题").slice(0, 60),
            takeaway: String(t?.takeaway || t?.point || "").slice(0, 500),
            evidence: String(t?.evidence || "").slice(0, 200),
          }).filter((t) => t.takeaway),
      actions: Array.isArray(data.actions) ? data.actions.slice(0, 5).map(String).map((x) => x.slice(0, 240)) : [],
      questions: Array.isArray(data.questions) ? data.questions.slice(0, 4).map(String).map((x) => x.slice(0, 240)) : [],
    };
  }
  return data;
}

async function readQueue() {
  let names = [];
  try {
    names = await fs.readdir(QUEUE_DIR);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    const full = path.join(QUEUE_DIR, name);
    try {
      const raw = JSON.parse(await fs.readFile(full, "utf8"));
      const id = String(raw.id || name.replace(/\.json$/, ""));
      if (!/^[A-Za-z0-9_-]{4,48}$/.test(id)) throw new Error("bad id");
      if (!["classify", "summarize", "cards", "extract", "ocr", "weekly"].includes(raw.task)) throw new Error("bad task");
      items.push({ id, task: raw.task, payload: raw.payload || {}, file: full });
    } catch (e) {
      console.warn(`[skip] ${name}: ${e.message}`);
    }
  }
  return items.slice(0, MAX_ITEMS);
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  const items = await readQueue();
  console.log(`待处理任务 ${items.length} 个`);
  const needLlm = items.some((x) => x.task !== "extract");
  if (!DRY_RUN && needLlm && !API_KEY) {
    console.error("DEEPSEEK_API_KEY 未配置，退出");
    process.exit(1);
  }

  for (const item of items) {
    let result;
    try {
      if (item.task === "extract") {
        const data = await extractArticle(item.payload);
        result = { ok: true, data, error: null };
      } else if (item.task === "ocr") {
        const data = await visionOcr(item.payload);
        result = { ok: true, data, error: null };
      } else if (DRY_RUN) {
        result = { ok: true, data: { dry_run: true }, error: null };
      } else {
        const raw = await callDeepSeek(item.task, item.payload);
        result = { ok: true, data: normalize(item.task, raw), error: null };
      }
    } catch (e) {
      console.error(`[fail] ${item.id}: ${e.message}`);
      result = bad(e.message);
    }

    const out = {
      id: item.id,
      task: item.task,
      ok: result.ok,
      data: result.data,
      error: result.error,
      ts: new Date().toISOString(),
    };
    await fs.writeFile(path.join(OUT_DIR, `${item.id}.json`), JSON.stringify(out), "utf8");
    await fs.unlink(item.file).catch(() => {});
    console.log(`[done] ${item.id} ok=${out.ok}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
