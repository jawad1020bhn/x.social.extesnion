import test from "node:test";
import assert from "node:assert/strict";
import timeline from "../timeline.js";
import captions from "../captions.js";

function storageMock(initial = {}) {
  const values = structuredClone(initial);
  return {
    values,
    api: {
      async get(keys) {
        if (typeof keys === "string") return keys in values ? { [keys]: structuredClone(values[keys]) } : {};
        if (Array.isArray(keys)) {
          return Object.fromEntries(
            keys.filter((k) => k in values).map((k) => [k, structuredClone(values[k])]),
          );
        }
        return structuredClone(values);
      },
      async set(patch) { Object.assign(values, structuredClone(patch)); },
      async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete values[k]; },
    },
  };
}

test("normalizeCaption strips RT prefixes, all URLs, HTML entities, and zero-width chars", () => {
  const raw = "RT @dev_acct: Rock &amp; Roll &lt;live&gt;\nhttps://t.co/AbCdEf1234\u200B pic.twitter.com/xyz999   #music";
  assert.equal(captions.normalizeCaption(raw), "Rock & Roll <live> #music");

  // Single-pass entity decoding never double-unescapes &amp;lt;
  assert.equal(captions.decodeHtmlEntities("&amp;lt;safe&amp;gt; &#39;ok&#39;"), "&lt;safe&gt; 'ok'");

  // Media-only tweet whose raw text is solely a t.co URL becomes empty
  assert.equal(captions.normalizeCaption("https://t.co/OnlyMedia99"), "");
});

test("caption quality filter enforces length, word count, non-tag word, and ignores @mentions/emojis/numbers", () => {
  // Valid prose (3+ words, >= 8 chars)
  assert.equal(captions.isCaptionValid("Building reliable tools today"), true);

  // Valid: 1 non-tag word + 2 hashtags = 3 total words when COUNT_TAGS_AS_WORDS is true
  assert.equal(captions.isCaptionValid("Goldenhour #sunset #photography"), true);
  assert.equal(
    captions.isCaptionValid("Goldenhour #sunset #photography", { ...captions.CONFIG, COUNT_TAGS_AS_WORDS: false }),
    false,
  );

  // Rejected: pure hashtags (0 non-tag words < MIN_NON_TAG_WORDS)
  assert.equal(captions.isCaptionValid("#art #design #illustration #sketch"), false);

  // Rejected: too short (< 8 chars even with 3 words)
  assert.equal(captions.isCaptionValid("go do it"), true); // 8 chars, 3 words
  assert.equal(captions.isCaptionValid("a b cd"), false);   // 6 chars < 8

  // Rejected: @mentions do not count as words
  assert.equal(captions.isCaptionValid("@alice @bob @charlie awesome"), false);

  // Rejected: numbers, punctuation, and emojis without letters do not count as words
  assert.equal(captions.isCaptionValid("2026 100% 🔥🔥🔥 😂😂😂"), false);

  // Rejected: URL-inflated short text ("Look https://..." -> "Look")
  assert.equal(captions.isCaptionValid("Look https://x.com/i/status/1234567890"), false);
});

test("Arabic detection handles lang=ar, noise stripping, ratio threshold, and non-Latin scripts", () => {
  // Pure Arabic prose
  assert.equal(captions.resolveArabic("سبحان الله وبحمده سبحان الله العظيم", ""), true);

  // Arabic caption with many English hashtags still passes because hashtags are stripped as noise
  assert.equal(
    captions.resolveArabic(
      "هذا المنشور يشرح طريقة العمل بالتفصيل #javascript #coding #programming #webdev #tech",
      "und",
    ),
    true,
  );

  // English caption with Arabic hashtags is NOT misclassified as Arabic
  assert.equal(
    captions.resolveArabic("Captured this mountain trail at sunrise #تصوير #طبيعة #سفر", "en"),
    false,
  );

  // lang="ar" trusts X's detector when >= 3 Arabic chars exist, but rejects pure English tagged ar
  assert.equal(captions.resolveArabic("يا هلا بالجميع today", "ar-SA"), true);
  assert.equal(captions.resolveArabic("Hello world from here", "ar"), false);

  // Mostly Cyrillic text with two short Arabic words falls below the 25% Arabic letter ratio
  assert.equal(
    captions.resolveArabic(
      "Это очень длинный русский текст для проверки фильтрации символов مرحبا بكم",
      "ru",
    ),
    false,
  );
});

test("GraphQL extraction prefers note_tweet over truncated full_text, unwraps retweets, and skips quotes", () => {
  const longEssay = "هذه مقالة طويلة جدا تتجاوز الحد القديم للأحرف في المنشورات وتحتوي على تفاصيل كاملة ومفيدة للقارئ";
  const json = {
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [
            {
              type: "TimelineAddEntries",
              entries: [
                {
                  entryId: "tweet-501",
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: "TweetWithVisibilityResults",
                          tweet: {
                            __typename: "Tweet",
                            rest_id: "501",
                            legacy: { full_text: "Truncated preview… https://t.co/short", lang: "ar" },
                            note_tweet: { note_tweet_results: { result: { text: longEssay + " https://t.co/full" } } },
                            quoted_status_result: {
                              result: {
                                __typename: "Tweet",
                                rest_id: "999",
                                legacy: { full_text: "Quoted post that must never be extracted separately" },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
                {
                  entryId: "tweet-502",
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: "Tweet",
                          rest_id: "502",
                          legacy: {
                            full_text: "RT @author: Truncated RT…",
                            retweeted_status_result: {
                              result: {
                                __typename: "Tweet",
                                rest_id: "888",
                                legacy: {
                                  full_text: "Full original retweeted caption without truncation https://t.co/pic1",
                                  lang: "en",
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    },
  };

  const page = captions.extractTimelineTweets(json, timeline);
  assert.equal(page.recognized, true);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].id, "501");
  assert.equal(captions.normalizeCaption(page.items[0].text), longEssay);
  assert.equal(page.items[1].id, "502");
  assert.equal(captions.normalizeCaption(page.items[1].text), "Full original retweeted caption without truncation");

  assert.equal(captions.detectRateLimit({ errors: [{ code: 88, message: "Rate limit exceeded" }] }), true);
  assert.equal(captions.detectRateLimit({ errors: [{ code: 34, message: "Not found" }] }), false);
});

test("extractDomArticle reads outer tweet caption and ignores nested quote-tweet cards", () => {
  // Minimal mock DOM tree representing a quote-only bookmark whose quoted card has long text
  const article = { nodeType: 1 };
  const outerTimeLink = {
    parentElement: article,
    getAttribute: (k) => (k === "href" ? "/alice/status/7001" : ""),
    querySelector: (sel) => (sel === "time" ? {} : null),
  };
  const quoteCard = {
    parentElement: article,
    getAttribute: (k) => (k === "data-testid" ? "quoteTweet" : ""),
  };
  const quotedLink = {
    parentElement: quoteCard,
    getAttribute: (k) => (k === "href" ? "/bob/status/9999" : ""),
    querySelector: () => ({}),
  };
  const quotedText = {
    parentElement: quoteCard,
    innerText: "Long quoted caption that belongs to someone else entirely",
    getAttribute: (k) => (k === "lang" ? "en" : ""),
  };

  article.closest = () => null;
  article.parentElement = { closest: () => null };
  article.querySelectorAll = (sel) => {
    if (sel === 'a[href*="/status/"]') return [outerTimeLink, quotedLink];
    if (sel === '[data-testid="tweetText"]') return [quotedText];
    return [];
  };

  const parsed = captions.extractDomArticle(article);
  assert.deepEqual(parsed, { id: "7001", text: "", lang: "" });
});

test("collector upgrades truncated DOM captions with API data and prevents DOM from reviving API rejects", () => {
  const collector = captions.createCollector();

  // 1. API rejects a short post -> DOM cannot revive it
  assert.equal(collector.add({ id: "10", text: "short", source: "api" }).ignored, true);
  assert.equal(collector.ignored, 1);
  assert.equal(
    collector.add({ id: "10", text: "Longer DOM text that should still be blocked", source: "dom" }).reason,
    "already-ignored",
  );
  assert.equal(collector.size, 0);

  // 2. DOM sees truncated invalid text, then API arrives with full valid Arabic text -> rescued!
  collector.add({ id: "20", text: "قصير", source: "dom" });
  assert.equal(collector.ignored, 2);
  const rescued = collector.add({
    id: "20",
    text: "هذا النص الكامل وصل من واجهة البرمجة بدون أي اقتطاع",
    lang: "ar",
    source: "api",
  });
  assert.equal(rescued.added, true);
  assert.equal(rescued.rescued, true);
  assert.equal(collector.ignored, 1);
  assert.equal(collector.size, 1);
  assert.equal(collector.arabic, 1);

  // 3. DOM adds valid English caption, then API upgrades it with fuller note_tweet text
  collector.add({ id: "30", text: "Truncated DOM caption here", lang: "en", source: "dom" });
  const up = collector.add({
    id: "30",
    text: "Truncated DOM caption here with the rest of the full paragraph attached",
    lang: "en",
    source: "api",
  });
  assert.equal(up.updated, true);
  assert.equal(collector.get("30").source, "api");
  assert.match(collector.get("30").text, /full paragraph attached$/);
});

test("buildTxtFiles formats UTF-8 BOM + separator, and chunked store persists >256 captions cleanly", async () => {
  const mock = storageMock();
  const store = captions.createStore(mock.api);

  const items = [];
  for (let i = 1; i <= 300; i++) {
    const isAr = i % 5 === 0;
    items.push({
      tweet_id: String(i),
      text: isAr ? `سبحان الله وبحمده رقم ${i}` : `Valid English bookmark caption number ${i}`,
      lang: isAr ? "ar" : "en",
      arabic: isAr,
      source: "api",
    });
  }

  const summary = await store.writeAll(items, { ignored: 14 });
  assert.equal(summary.count, 300);
  assert.equal(summary.arabic, 60);
  assert.equal(summary.ignored, 14);
  assert.equal(summary.chunks, 2);

  const loaded = await store.readAll();
  assert.equal(loaded.length, 300);

  const txt = captions.buildTxtFiles(loaded, "2026-11-28");
  assert.equal(txt.all.filename, "X_Bookmarks_ALL_2026-11-28_300.txt");
  assert.equal(txt.arabic.filename, "X_Bookmarks_ARABIC_2026-11-28_60.txt");
  assert.equal(txt.all.content.startsWith("\uFEFF"), true);
  assert.equal(txt.arabic.content.startsWith("\uFEFF"), true);
  assert.equal(txt.all.content.slice(1).split("\n\n---\n\n").length, 300);
  assert.equal(txt.arabic.content.slice(1).split("\n\n---\n\n").length, 60);

  await store.clear();
  assert.deepEqual(await store.readAll(), []);
  assert.equal(captions.META_KEY in mock.values, false);
});
