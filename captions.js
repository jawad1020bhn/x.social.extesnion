/*
 * X Bookmark Captions · pure filter rules, Arabic detection, GraphQL/DOM
 * readers, deduplicating collector, chunked store, and TXT export formatter.
 *
 * Extracted and hardened from X Bookmarks Pro:
 *   - Strips RT prefixes, all http(s)/pic.twitter/pic.x URLs, and zero-width
 *     characters; decodes GraphQL HTML entities; collapses whitespace.
 *   - Quality filter requires >= 8 chars, >= 3 words (hashtags counted when
 *     configured, @mentions ignored, tokens must contain a letter), and >= 1
 *     non-hashtag word.
 *   - Arabic detection trusts X's `lang="ar"` tag when >= 3 Arabic characters
 *     are present, otherwise requires >= 3 Arabic chars, >= 2 Arabic words,
 *     and >= 25% Arabic-to-letter ratio after stripping noise (@mentions,
 *     #hashtags, URLs).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.XCaptions = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const STATE_KEY = "xCaptionsState";
  const SESSION_KEY = "xCaptionsSession";
  const META_KEY = "xCaptionsMeta";
  const CHUNK_PREFIX = "xCaptionsChunk.";
  const CHUNK_SIZE = 256;
  const MAX_CHUNKS = 100000;

  const CONFIG = Object.freeze({
    // Pacing & Safety
    MIN_PAGE_GAP_MS: 650,
    MAX_BATCH_WAIT_MS: 9000,
    MAX_EMPTY_PAGES: 8,
    EMPTY_BACKOFF_MS: 250,
    RATE_LIMIT_PAUSE_MS: 60000,
    DOWNLOAD_THROTTLE_MS: 900,

    // Fault tolerance
    MAX_SOFT_ERRORS: 40,
    SCROLL_STEP_PX: 900,

    // Caption Quality Filter
    MIN_TEXT_LENGTH: 8,
    MIN_WORDS: 3,
    MIN_NON_TAG_WORDS: 1,
    COUNT_TAGS_AS_WORDS: true,

    // Arabic Detection
    MIN_ARABIC_CHARS: 3,
    MIN_ARABIC_WORDS: 2,
    MIN_ARABIC_RATIO: 0.25,

    // Export
    EXPORT_SEPARATOR: "\n\n---\n\n",
    FILE_PREFIX: "X_Bookmarks",
  });

  const ARABIC_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
  const ARABIC_WORD_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]{2,}/g;
  const ALL_LETTER_REGEX = /[\p{L}\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/gu;
  const NOISE_REGEX = /https?:\/\/\S+|\bpic\.(?:twitter|x)\.com\/\S+|@\w+|#\S+/gi;
  const RT_PREFIX_REGEX = /^RT\s+@\w+[:\u2026]?\s*/i;
  const URL_REGEX = /https?:\/\/\S+|\bpic\.(?:twitter|x)\.com\/\S+/gi;
  const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/g;
  const LETTER_REGEX = /\p{L}/u;
  const HTML_ENTITY_REGEX = /&(amp|lt|gt|quot|apos|#39|#x27|#(\d+)|#x([0-9a-fA-F]+));/g;

  const NAMED_ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    "#39": "'",
    "#x27": "'",
  };

  /** Single-pass HTML entity decoder for X GraphQL full_text / note_tweet. */
  function decodeHtmlEntities(input) {
    const str = String(input || "");
    if (!str.includes("&")) return str;
    return str.replace(HTML_ENTITY_REGEX, (full, body, dec, hex) => {
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) {
        return NAMED_ENTITIES[body];
      }
      const code = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : NaN;
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return full;
    });
  }

  /**
   * Clean a post caption for filtering and TXT export:
   * decodes entities, strips RT @user prefixes, removes all URLs, removes
   * zero-width characters, and collapses whitespace to single spaces.
   */
  function normalizeCaption(text) {
    return decodeHtmlEntities(text)
      .replace(RT_PREFIX_REGEX, "")
      .replace(URL_REGEX, " ")
      .replace(ZERO_WIDTH_REGEX, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Count total words, #hashtag words, and plain non-tag words.
   * @mentions and tokens without any Unicode letter (numbers/emojis) are ignored.
   */
  function analyzeCaption(text) {
    const cleaned = normalizeCaption(text);
    let totalWords = 0;
    let tagWords = 0;
    let nonTagWords = 0;

    if (!cleaned) return { totalWords, tagWords, nonTagWords };

    for (const raw of cleaned.split(/\s+/)) {
      if (!raw) continue;
      const token = raw
        .replace(/^[^\p{L}\p{N}#@]+/u, "")
        .replace(/[^\p{L}\p{N}#@]+$/u, "");
      if (!token || token.startsWith("@")) continue;

      const isTag = token.startsWith("#");
      const body = token.replace(/^[#@]+/, "");
      if (!LETTER_REGEX.test(body)) continue;

      totalWords++;
      if (isTag) tagWords++;
      else nonTagWords++;
    }
    return { totalWords, tagWords, nonTagWords };
  }

  function isCaptionValid(text, cfg = CONFIG) {
    const cleaned = normalizeCaption(text);
    if (!cleaned || cleaned.length < cfg.MIN_TEXT_LENGTH) return false;
    const { totalWords, nonTagWords } = analyzeCaption(cleaned);
    if (nonTagWords < cfg.MIN_NON_TAG_WORDS) return false;
    const effective = cfg.COUNT_TAGS_AS_WORDS ? totalWords : nonTagWords;
    return effective >= cfg.MIN_WORDS;
  }

  /* ------------------------------------------------------------------------ *
   * Arabic detection
   * ------------------------------------------------------------------------ */

  function hasArabicChars(text, cfg = CONFIG) {
    const cleaned = normalizeCaption(text);
    const matches = cleaned.match(ARABIC_CHAR_REGEX);
    return (matches ? matches.length : 0) >= cfg.MIN_ARABIC_CHARS;
  }

  function isArabicText(text, cfg = CONFIG) {
    const cleaned = normalizeCaption(text)
      .replace(NOISE_REGEX, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length < cfg.MIN_TEXT_LENGTH) return false;

    const chars = cleaned.match(ARABIC_CHAR_REGEX) || [];
    if (chars.length < cfg.MIN_ARABIC_CHARS) return false;

    const words = cleaned.match(ARABIC_WORD_REGEX) || [];
    if (words.length < cfg.MIN_ARABIC_WORDS) return false;

    const letters = cleaned.match(ALL_LETTER_REGEX) || [];
    if (!letters.length) return false;

    return chars.length / letters.length >= cfg.MIN_ARABIC_RATIO;
  }

  function resolveArabic(text, lang = "", cfg = CONFIG) {
    const primary = String(lang || "").trim().toLowerCase().split(/[-_]/)[0];
    return primary === "ar" ? hasArabicChars(text, cfg) : isArabicText(text, cfg);
  }

  /* ------------------------------------------------------------------------ *
   * GraphQL & DOM extraction helpers
   * ------------------------------------------------------------------------ */

  function detectRateLimit(json) {
    if (!json || !Array.isArray(json.errors)) return false;
    const code88 = json.errors.some((e) => e && Number(e.code) === 88);
    if (code88) return true;
    const msg = json.errors.map((e) => (e && e.message) || "").join(" ").toLowerCase();
    return msg.includes("rate limit") || msg.includes("too many requests");
  }

  function unwrapTweet(node) {
    if (!node || typeof node !== "object") return null;
    if (node.__typename === "TweetWithVisibilityResults" && node.tweet) {
      return unwrapTweet(node.tweet);
    }
    if (node.__typename === "TweetTombstone") return null;
    return node;
  }

  function readNoteText(tweet) {
    return (
      tweet?.note_tweet?.note_tweet_results?.result?.text ||
      tweet?.note_tweet?.note_text ||
      ""
    );
  }

  /**
   * Extract `{ id, text, lang }` from a GraphQL Tweet node.
   * Prefers `note_tweet` over `legacy.full_text` so long (>280 char) posts are
   * never truncated, and unwraps `retweeted_status_result` to read the full
   * original post text rather than X's 140-char RT preview.
   */
  function extractTweetFields(rawResult) {
    const tweet = unwrapTweet(rawResult);
    if (!tweet) return null;

    const legacy = tweet.legacy || {};
    const rawId = tweet.rest_id || legacy.id_str || tweet.id_str || legacy.id || "";
    const id = String(rawId).trim();
    if (!/^\d+$/.test(id)) return null;

    let sourceTweet = tweet;
    let sourceLegacy = legacy;
    if (legacy.retweeted_status_result?.result) {
      const orig = unwrapTweet(legacy.retweeted_status_result.result);
      if (orig) {
        sourceTweet = orig;
        sourceLegacy = orig.legacy || {};
      }
    }

    // note_tweet MUST precede legacy.full_text: X populates legacy.full_text
    // with a truncated preview even when note_tweet holds the full essay.
    const text =
      readNoteText(sourceTweet) ||
      readNoteText(tweet) ||
      sourceLegacy.full_text ||
      sourceTweet.full_text ||
      sourceLegacy.text ||
      sourceTweet.text ||
      legacy.full_text ||
      tweet.full_text ||
      legacy.text ||
      tweet.text ||
      "";

    const lang = sourceLegacy.lang || sourceTweet.lang || legacy.lang || tweet.lang || "";
    return { id, text: String(text || ""), lang: String(lang || "") };
  }

  function findGenericInstructions(node, depth = 0) {
    if (!node || typeof node !== "object" || Array.isArray(node) || depth > 5) return null;
    if (Array.isArray(node.instructions)) return node.instructions;
    const skip = new Set(["home", "explore", "quoted_status_result", "retweeted_status_result"]);
    for (const [key, value] of Object.entries(node)) {
      if (skip.has(key) || !value || typeof value !== "object") continue;
      const found = findGenericInstructions(value, depth + 1);
      if (found) return found;
    }
    return null;
  }

  /**
   * Read timeline tweets from recognized Bookmarks / History timeline envelopes
   * via `XBookmarkTimeline.extractPage`, with an optional generic URT fallback
   * when already confirmed on `/i/history`. Never walks into quoted tweets or
   * unrelated Home/Explore GraphQL responses.
   */
  function extractTimelineTweets(json, timelineApi, { allowGeneric = false } = {}) {
    const reader = timelineApi || (typeof globalThis !== "undefined" ? globalThis.XBookmarkTimeline : null);
    const rateLimited = detectRateLimit(json);
    if (!json || typeof json !== "object" || !reader?.extractPage) {
      return { recognized: false, rateLimited, items: [], hasBottomCursor: false, bottomCursor: "" };
    }
    let page = reader.extractPage(json);
    if (!page.recognized && allowGeneric && json.data && typeof json.data === "object") {
      const instructions = findGenericInstructions(json.data);
      if (instructions) {
        page = reader.extractPage({ data: { history_timeline: { timeline: { instructions } } } });
      }
    }
    if (!page.recognized) {
      return { recognized: false, rateLimited, items: [], hasBottomCursor: false, bottomCursor: "" };
    }
    const items = [];
    for (const rawTweet of page.tweets) {
      const fields = extractTweetFields(rawTweet);
      if (fields) items.push(fields);
    }
    return {
      recognized: true,
      rateLimited,
      items,
      hasBottomCursor: page.hasBottomCursor,
      bottomCursor: page.bottomCursor,
      entryCount: page.entryCount,
    };
  }

  function isInsideQuoteCard(node, article) {
    let cur = node?.parentElement || null;
    while (cur && cur !== article) {
      const testId = cur.getAttribute?.("data-testid") || "";
      if (testId === "quoteTweet" || testId === "quote-tweet" || testId === "card.wrapper") {
        return true;
      }
      if (cur.getAttribute?.("role") === "link") {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  /**
   * Safely extract `{ id, text, lang }` from a rendered `<article data-testid="tweet">`.
   * Excludes quote-tweet cards and nested articles so a quoted post's text is
   * never mistaken for the bookmarked post's own caption.
   */
  function extractDomArticle(article) {
    if (!article || article.nodeType !== 1) return null;
    if (article.closest?.('[data-testid="quote-tweet"], [data-testid="quoteTweet"]')) return null;
    if (article.parentElement?.closest?.("article")) return null;

    let statusId = "";
    const links = article.querySelectorAll?.('a[href*="/status/"]') || [];
    let fallbackId = "";
    for (let i = 0; i < links.length; i++) {
      const link = links[i];
      if (isInsideQuoteCard(link, article)) continue;
      const href = link.getAttribute?.("href") || "";
      const match = href.match(/\/status\/(\d+)/);
      if (!match) continue;
      if (link.querySelector?.("time")) {
        statusId = match[1];
        break;
      }
      if (!fallbackId) fallbackId = match[1];
    }
    const id = statusId || fallbackId;
    if (!id) return null;

    const textNodes = article.querySelectorAll?.('[data-testid="tweetText"]') || [];
    let textEl = null;
    for (let i = 0; i < textNodes.length; i++) {
      if (!isInsideQuoteCard(textNodes[i], article)) {
        textEl = textNodes[i];
        break;
      }
    }

    const text = textEl ? String(textEl.innerText ?? textEl.textContent ?? "") : "";
    const lang = textEl?.getAttribute?.("lang") || "";
    return { id, text, lang };
  }

  /* ------------------------------------------------------------------------ *
   * Deduplicating & upgrading caption collector
   * ------------------------------------------------------------------------ */

  function createCollector({ items = [], invalidIds = [], config = CONFIG } = {}) {
    const tweets = new Map();
    const rejected = new Set();
    let arabicCount = 0;
    let upgradedCount = 0;

    for (const badId of invalidIds) {
      const id = String(badId || "").trim();
      if (/^\d+$/.test(id)) rejected.add(id);
    }

    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.tweet_id || item.id || "").trim();
      const cleaned = normalizeCaption(item.text || "");
      if (!/^\d+$/.test(id) || !isCaptionValid(cleaned, config) || tweets.has(id)) continue;
      rejected.delete(id);
      const lang = String(item.lang || "");
      const arabic = typeof item.arabic === "boolean" ? item.arabic : resolveArabic(cleaned, lang, config);
      const stored = {
        tweet_id: id,
        text: cleaned,
        lang,
        arabic,
        source: item.source === "dom" ? "dom" : "api",
        url: item.url || `https://x.com/i/status/${id}`,
        captured_at: item.captured_at || new Date().toISOString(),
      };
      tweets.set(id, stored);
      if (arabic) arabicCount++;
    }

    function add({ id, text = "", lang = "", source = "api" }) {
      const cleanId = String(id || "").trim();
      if (!/^\d+$/.test(cleanId)) return { added: false, updated: false, reason: "invalid-id" };

      const normalized = normalizeCaption(text);
      const src = source === "dom" ? "dom" : "api";
      const existing = tweets.get(cleanId);

      if (existing) {
        // Upgrade truncated or lang-less DOM text when fuller API text arrives.
        const fullerText = normalized.length > existing.text.length;
        const richerMeta = normalized.length === existing.text.length && !!lang && !existing.lang;
        if (src === "api" && existing.source === "dom" && (fullerText || richerMeta) && isCaptionValid(normalized, config)) {
          const wasArabic = existing.arabic;
          const nextLang = String(lang || existing.lang || "");
          const nextArabic = resolveArabic(normalized, nextLang, config);
          existing.text = normalized;
          existing.lang = nextLang;
          existing.arabic = nextArabic;
          existing.source = "api";
          if (wasArabic !== nextArabic) arabicCount += nextArabic ? 1 : -1;
          if (fullerText) upgradedCount++;
          return { added: false, updated: true, item: existing };
        }
        return { added: false, updated: false, reason: "duplicate", item: existing };
      }

      // DOM cannot revive an API-rejected post.
      if (rejected.has(cleanId) && src !== "api") {
        return { added: false, updated: false, reason: "already-ignored" };
      }

      if (!isCaptionValid(normalized, config)) {
        const newlyIgnored = !rejected.has(cleanId);
        if (newlyIgnored) rejected.add(cleanId);
        return { added: false, updated: false, ignored: newlyIgnored, reason: "filtered" };
      }

      const rescued = rejected.delete(cleanId);
      const cleanLang = String(lang || "");
      const arabic = resolveArabic(normalized, cleanLang, config);
      const record = {
        tweet_id: cleanId,
        text: normalized,
        lang: cleanLang,
        arabic,
        source: src,
        url: `https://x.com/i/status/${cleanId}`,
        captured_at: new Date().toISOString(),
      };
      tweets.set(cleanId, record);
      if (arabic) arabicCount++;
      if (rescued) upgradedCount++;
      return { added: true, updated: false, rescued, item: record };
    }

    return {
      add,
      has: (id) => tweets.has(String(id || "").trim()),
      get: (id) => tweets.get(String(id || "").trim()) || null,
      values: () => [...tweets.values()],
      invalidIds: () => [...rejected],
      get size() { return tweets.size; },
      get arabic() { return arabicCount; },
      get ignored() { return rejected.size; },
      get upgraded() { return upgradedCount; },
    };
  }

  /* ------------------------------------------------------------------------ *
   * TXT export builder (UTF-8 BOM + `---` separator)
   * ------------------------------------------------------------------------ */

  function buildTxtFiles(items, stamp = new Date().toISOString().slice(0, 10), cfg = CONFIG) {
    const all = [];
    const arabic = [];
    const seen = new Set();

    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.tweet_id || item.id || "").trim();
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      const cleaned = normalizeCaption(item.text || "");
      if (!isCaptionValid(cleaned, cfg)) continue;
      const isAr = typeof item.arabic === "boolean"
        ? item.arabic
        : resolveArabic(cleaned, item.lang || "", cfg);
      all.push(cleaned);
      if (isAr) arabic.push(cleaned);
    }

    const safeStamp = String(stamp || new Date().toISOString().slice(0, 10)).slice(0, 10);
    return {
      allCount: all.length,
      arabicCount: arabic.length,
      all: all.length
        ? {
            filename: `${cfg.FILE_PREFIX}_ALL_${safeStamp}_${all.length}.txt`,
            content: "\uFEFF" + all.join(cfg.EXPORT_SEPARATOR),
            count: all.length,
          }
        : null,
      arabic: arabic.length
        ? {
            filename: `${cfg.FILE_PREFIX}_ARABIC_${safeStamp}_${arabic.length}.txt`,
            content: "\uFEFF" + arabic.join(cfg.EXPORT_SEPARATOR),
            count: arabic.length,
          }
        : null,
    };
  }

  /* ------------------------------------------------------------------------ *
   * Chunked storage (`xCaptionsMeta` + `xCaptionsChunk.NNNNNN`)
   * ------------------------------------------------------------------------ */

  const chunkKey = (index) => CHUNK_PREFIX + String(index).padStart(6, "0");
  const validMeta = (meta) =>
    !!meta &&
    meta.version === 1 &&
    Number.isInteger(meta.chunkCount) &&
    meta.chunkCount >= 0 &&
    meta.chunkCount <= MAX_CHUNKS;

  function summaryFromMeta(meta) {
    if (!validMeta(meta)) return null;
    return {
      count: Math.max(0, Number(meta.total) || 0),
      arabic: Math.max(0, Number(meta.arabic) || 0),
      ignored: Math.max(0, Number(meta.ignored) || 0),
      chunks: meta.chunkCount,
      updatedAt: meta.updatedAt || null,
    };
  }

  function createStore(area) {
    const local = () => {
      const target = area || (typeof chrome !== "undefined" ? chrome.storage?.local : null);
      if (!target) throw new Error("Chrome extension storage is unavailable.");
      return target;
    };

    async function summary() {
      const data = await local().get([META_KEY]);
      return summaryFromMeta(data[META_KEY]) || { count: 0, arabic: 0, ignored: 0, chunks: 0, updatedAt: null };
    }

    async function readAll() {
      const data = await local().get([META_KEY]);
      const meta = data[META_KEY];
      if (!validMeta(meta) || !meta.chunkCount) return [];
      const keys = Array.from({ length: meta.chunkCount }, (_, i) => chunkKey(i));
      const saved = await local().get(keys);
      const items = [];
      for (const key of keys) {
        if (!Array.isArray(saved[key])) {
          throw new Error(`Caption storage is incomplete: missing chunk ${key}.`);
        }
        items.push(...saved[key]);
      }
      if (Number.isFinite(Number(meta.total)) && items.length !== Number(meta.total)) {
        throw new Error(`Caption storage count mismatch: metadata lists ${meta.total} captions, but ${items.length} were read.`);
      }
      return items;
    }

    async function writeAll(items, extra = {}) {
      const list = Array.isArray(items) ? items : [];
      const prevData = await local().get([META_KEY]);
      const prevMeta = prevData[META_KEY];
      const prevChunks = validMeta(prevMeta) ? prevMeta.chunkCount : 0;

      const chunks = [];
      for (let i = 0; i < list.length; i += CHUNK_SIZE) {
        chunks.push(list.slice(i, i + CHUNK_SIZE));
      }

      let arabic = 0;
      for (const item of list) {
        if (item?.arabic) arabic++;
      }

      const changes = {};
      for (let i = 0; i < chunks.length; i++) {
        changes[chunkKey(i)] = chunks[i];
      }
      const nextMeta = {
        version: 1,
        chunkSize: CHUNK_SIZE,
        chunkCount: chunks.length,
        total: list.length,
        arabic,
        ignored: Math.max(0, Number(extra.ignored) || 0),
        updatedAt: new Date().toISOString(),
      };
      changes[META_KEY] = nextMeta;
      await local().set(changes);

      if (prevChunks > chunks.length) {
        const stale = [];
        for (let i = chunks.length; i < prevChunks; i++) stale.push(chunkKey(i));
        await local().remove(stale);
      }

      return summaryFromMeta(nextMeta);
    }

    async function clear() {
      const data = await local().get([META_KEY]);
      const meta = data[META_KEY];
      const keys = [META_KEY];
      if (validMeta(meta)) {
        for (let i = 0; i < meta.chunkCount; i++) keys.push(chunkKey(i));
      }
      await local().remove(keys);
    }

    return { summary, readAll, writeAll, clear };
  }

  return {
    STATE_KEY,
    SESSION_KEY,
    META_KEY,
    CHUNK_PREFIX,
    CHUNK_SIZE,
    CONFIG,
    chunkKey,
    validMeta,
    summaryFromMeta,
    decodeHtmlEntities,
    normalizeCaption,
    analyzeCaption,
    isCaptionValid,
    hasArabicChars,
    isArabicText,
    resolveArabic,
    detectRateLimit,
    extractTweetFields,
    extractTimelineTweets,
    extractDomArticle,
    createCollector,
    buildTxtFiles,
    createStore,
  };
});
