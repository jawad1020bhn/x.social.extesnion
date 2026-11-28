import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import timeline from "../timeline.js";
import captions from "../captions.js";

const code = readFileSync(new URL("../captions-engine.js", import.meta.url), "utf8");

function timelinePayload(entries, cursor = "") {
  const allEntries = [...entries];
  if (cursor) {
    allEntries.push({
      entryId: "cursor-bottom-1",
      content: { operation: { cursor: { cursorType: "Bottom", value: cursor } } },
    });
  }
  return {
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [{ type: "TimelineAddEntries", entries: allEntries }],
        },
      },
    },
  };
}

function tweetEntry(id, text, lang = "en") {
  return {
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: "Tweet",
            rest_id: String(id),
            legacy: { full_text: text, lang },
          },
        },
      },
    },
  };
}

function leasePool() {
  let held = false;
  return {
    async acquire() {
      if (held) return null;
      held = true;
      return () => { held = false; };
    },
    get held() { return held; },
  };
}

async function until(check, label = "condition") {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 3));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createHarness({
  data = {},
  pathname = "/i/history",
  lock = leasePool(),
  articles = [],
  retries = [],
  onScroll = null,
} = {}) {
  const values = structuredClone(data);
  const listeners = new Map();
  let scrollY = 0;

  const scrollingElement = {
    scrollHeight: 1600,
    clientHeight: 800,
    get scrollTop() { return scrollY; },
    set scrollTop(v) { scrollY = v; },
  };

  const document = {
    body: {
      nodeType: 1,
      scrollHeight: 1600,
    },
    documentElement: scrollingElement,
    scrollingElement,
    querySelector(sel) {
      if (sel === 'div[data-testid="scrollable"]') return null;
      if (sel === '[data-testid="primaryColumn"]') return document;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'article[data-testid="tweet"]') return articles;
      if (sel === '[data-testid="retry"]') return retries;
      return [];
    },
  };

  const window = {
    innerHeight: 800,
    get scrollY() { return scrollY; },
    scrollTo(_x, y) {
      const next = Math.min(scrollingElement.scrollHeight - scrollingElement.clientHeight, Math.max(0, y));
      const moved = next !== scrollY;
      scrollY = next;
      if (moved && onScroll) onScroll();
    },
    scrollBy(_x, dy) {
      scrollY = Math.min(scrollingElement.scrollHeight - scrollingElement.clientHeight, scrollY + dy);
      if (onScroll) onScroll();
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  function emitBookmarkResponse(payload) {
    for (const fn of listeners.get("message") || []) {
      fn({
        source: window,
        origin: "https://x.com",
        data: { source: "x-bookmark-exporter", type: "bookmarks-response", payload },
      });
    }
  }

  const storage = {
    async get(keys) {
      if (typeof keys === "string") return keys in values ? { [keys]: structuredClone(values[keys]) } : {};
      if (Array.isArray(keys)) {
        return Object.fromEntries(keys.map((k) => [k, structuredClone(values[k])]));
      }
      return {
        ...keys,
        ...Object.fromEntries(
          Object.keys(keys || values)
            .filter((k) => k in values)
            .map((k) => [k, structuredClone(values[k])]),
        ),
      };
    },
    async set(patch) { Object.assign(values, structuredClone(patch)); },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete values[k]; },
  };

  const location = { origin: "https://x.com", pathname };
  const fastCaptions = {
    ...captions,
    CONFIG: {
      ...captions.CONFIG,
      FAST_STEP_DELAY_MS: 1,
      NEAR_BOTTOM_STEP_DELAY_MS: 1,
      RESPONSE_WAIT_MS: 6,
      MAX_EMPTY_PAGES: 3,
      RATE_LIMIT_PAUSE_MS: 20,
    },
  };

  const context = vm.createContext({
    console: { warn() {} },
    window,
    document,
    location,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    chrome: {
      storage: { local: storage },
      runtime: { sendMessage: async () => {}, onMessage: { addListener() {} } },
    },
    XEngineLock: lock,
    XBookmarkTimeline: timeline,
    XCaptions: fastCaptions,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 4)),
    clearTimeout,
    Date,
  });

  vm.runInContext(code, context);
  return {
    engine: vm.runInContext("XC", context),
    values,
    lock,
    location,
    emitBookmarkResponse,
  };
}

test("ingests pre-start bookmark pages, harvests live pages + DOM fallback, strips URLs, and finishes cleanly", async () => {
  let scrolls = 0;
  let h;

  const domOnlyArticle = {
    nodeType: 1,
    dataset: {},
    closest: () => null,
    parentElement: { closest: () => null },
    querySelectorAll(sel) {
      if (sel === 'a[href*="/status/"]') {
        return [{
          parentElement: null,
          getAttribute: (k) => (k === "href" ? "/u/status/301" : ""),
          querySelector: () => ({}),
        }];
      }
      if (sel === '[data-testid="tweetText"]') {
        return [{
          parentElement: null,
          innerText: "Fallback DOM caption still gets captured https://t.co/dom1",
          getAttribute: (k) => (k === "lang" ? "en" : ""),
        }];
      }
      return [];
    },
  };

  h = createHarness({
    articles: [domOnlyArticle],
    onScroll() {
      scrolls++;
      if (scrolls === 1) {
        h.emitBookmarkResponse({
          ok: true,
          status: 200,
          json: timelinePayload(
            [
              tweetEntry("201", "سبحان الله وبحمده سبحان الله العظيم https://t.co/ar1", "ar"),
              tweetEntry("202", "https://t.co/mediaOnlyPost", "und"),
            ],
            "cursor-2",
          ),
        });
      }
    },
  });

  // Page 1 arrived before Start was clicked (initial page load)
  h.emitBookmarkResponse({
    ok: true,
    status: 200,
    json: timelinePayload([
      tweetEntry("101", "First preloaded bookmark caption https://t.co/pre1", "en"),
      tweetEntry("102", "@mention_only", "en"),
    ], "cursor-1"),
  });

  const started = await h.engine.start();
  assert.equal(started.ok, true);

  await until(() => h.values[captions.STATE_KEY]?.status === "completed", "completed state");
  assert.equal(h.values[captions.STATE_KEY].lastStopReason, "end-of-feed");
  assert.equal(h.values[captions.STATE_KEY].stats.valid, 3);
  assert.equal(h.values[captions.STATE_KEY].stats.arabic, 1);
  assert.equal(h.values[captions.STATE_KEY].stats.ignored, 2);
  assert.equal(h.lock.held, false);

  const stored = await captions.createStore({
    get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, h.values[k]])),
  }).readAll();
  assert.equal(stored.length, 3);
  assert.equal(stored.every((item) => !item.text.includes("https://")), true);
});

test("enforces /i/history route (rejects /i/bookmarks and /home), supports generic history URT envelopes, and respects XEngineLock exclusivity", async () => {
  const wrongRoute = createHarness({ pathname: "/i/bookmarks" });
  assert.equal((await wrongRoute.engine.start()).reason, "open-history");

  wrongRoute.location.pathname = "/home";
  assert.equal((await wrongRoute.engine.start()).reason, "open-history");

  const lock = leasePool();
  const release = await lock.acquire();
  const busy = createHarness({ lock });
  assert.equal((await busy.engine.start()).reason, "engine-busy");
  release();

  const captureBusy = createHarness({ data: { xCaptureState: { status: "capturing" } } });
  assert.equal((await captureBusy.engine.start()).reason, "engine-busy");

  // Also verify generic URT envelope on /i/history (when X does not name the field bookmark_timeline)
  const genericHistory = createHarness();
  genericHistory.emitBookmarkResponse({
    ok: true,
    status: 200,
    json: {
      data: {
        viewer: {
          user_view_history: {
            instructions: [
              {
                type: "TimelineAddEntries",
                entries: [tweetEntry("777", "History timeline caption with generic envelope", "en")],
              },
            ],
          },
        },
      },
    },
  });
  assert.equal((await genericHistory.engine.start()).ok, true);
  await until(() => genericHistory.values[captions.STATE_KEY]?.status === "completed", "generic history completed");
  assert.equal(genericHistory.values[captions.STATE_KEY].stats.valid, 1);
});

test("pause and resume preserve collected captions and ignored IDs; retry never clicks tweet Show more", async () => {
  let showMoreClicked = false;
  let timelineRetryClicked = false;

  const tweetInsideArticleRetry = {
    nodeType: 1,
    offsetParent: {},
    closest: (sel) => (sel === "article" ? {} : null),
    click: () => { showMoreClicked = true; },
  };
  const timelineRetry = {
    nodeType: 1,
    offsetParent: {},
    closest: () => null,
    click: () => { timelineRetryClicked = true; },
  };

  let holdOpen = true;
  const h = createHarness({
    retries: [tweetInsideArticleRetry, timelineRetry],
    onScroll() {
      if (holdOpen) {
        h.emitBookmarkResponse({
          ok: true,
          status: 200,
          json: timelinePayload([tweetEntry("401", "Persistent caption across pause and resume", "en")], "c1"),
        });
        holdOpen = false;
      }
    },
  });

  await h.engine.start();
  await until(() => h.values[captions.STATE_KEY]?.stats?.valid === 1, "first caption collected");
  assert.equal((await h.engine.pause()).ok, true);
  assert.equal(h.values[captions.STATE_KEY].status, "paused");
  assert.equal(h.lock.held, false);

  const resumed = await h.engine.start();
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);

  await until(() => h.values[captions.STATE_KEY]?.status === "completed", "resumed completion");
  assert.equal(showMoreClicked, false, "never clicks controls inside a tweet article");
  assert.equal(timelineRetryClicked, true, "clicks standalone timeline retry when emptyPages >= 2");
  assert.equal(h.values[captions.STATE_KEY].stats.valid, 1);
});

test("reset removes only captions records and leaves X Capture, Unfollow, and Unsave storage untouched", async () => {
  const h = createHarness({
    data: {
      xBookmarks: [{ tweet_id: "keep-bm" }],
      xUnfollowBackup: { entries: ["keep-uf"] },
      xUnsaveBackup: { ids: ["keep-us"] },
    },
  });
  h.emitBookmarkResponse({
    ok: true,
    status: 200,
    json: timelinePayload([tweetEntry("901", "Temporary caption that will be reset", "en")]),
  });

  await h.engine.start();
  await until(() => h.values[captions.STATE_KEY]?.status === "completed", "completed before reset");
  assert.equal(h.values[captions.META_KEY].total, 1);

  assert.equal((await h.engine.reset()).ok, true);
  assert.equal(captions.META_KEY in h.values, false);
  assert.equal(captions.STATE_KEY in h.values, false);
  assert.deepEqual(h.values.xBookmarks, [{ tweet_id: "keep-bm" }]);
  assert.deepEqual(h.values.xUnfollowBackup, { entries: ["keep-uf"] });
  assert.deepEqual(h.values.xUnsaveBackup, { ids: ["keep-us"] });
});

test("hydrates /i/history stub entries via TweetResultsByRestIds and role=link DOM cards without poisoning Ignored", async () => {
  const mainUser = {};
  const roleLinkWrapper = {
    parentElement: null,
    getAttribute: (k) => (k === "role" ? "link" : ""),
    contains: (node) => node === mainUser,
  };
  const domArticle = {
    nodeType: 1,
    dataset: {},
    closest: () => null,
    parentElement: { closest: () => null },
    querySelector: (sel) => (sel === '[data-testid="User-Name"]' ? mainUser : null),
    querySelectorAll(sel) {
      if (sel === 'a[href*="/status/"]') {
        return [{
          parentElement: roleLinkWrapper,
          getAttribute: (k) => (k === "href" ? "/u/status/8002" : ""),
          querySelector: () => ({}),
        }];
      }
      if (sel === '[data-testid="tweetText"]') {
        return [{
          parentElement: roleLinkWrapper,
          innerText: "",
          textContent: "سبحان الله https://t.co/vid",
          getAttribute: (k) => (k === "lang" ? "qme" : ""),
        }];
      }
      return [];
    },
  };
  roleLinkWrapper.parentElement = domArticle;

  const h = createHarness({ articles: [domArticle] });

  // 1. /i/history timeline arrives with unhydrated ID-only stubs
  h.emitBookmarkResponse({
    ok: true,
    status: 200,
    json: {
      data: {
        history_timeline: {
          timeline: {
            instructions: [
              {
                type: "TimelineAddEntries",
                entries: [
                  { entryId: "tweet-8001", content: { itemContent: { tweet_results: {} } } },
                  { entryId: "tweet-8002", content: { itemContent: { tweet_results: {} } } },
                ],
              },
            ],
          },
        },
      },
    },
  });

  // 2. X hydrates 8001 via TweetResultsByRestIds (no instructions key), while 8002 is rescued from DOM
  h.emitBookmarkResponse({
    ok: true,
    status: 200,
    json: {
      data: {
        tweetResult: [
          {
            result: {
              rest_id: "8001",
              legacy: { full_text: "Hydrated history caption", lang: "en" },
            },
          },
        ],
      },
    },
  });

  await h.engine.start();
  await until(() => h.values[captions.STATE_KEY]?.status === "completed", "stub hydration completed");
  assert.equal(h.values[captions.STATE_KEY].stats.pages, 1, "hydration batch does not inflate page count");
  assert.equal(h.values[captions.STATE_KEY].stats.valid, 2);
  assert.equal(h.values[captions.STATE_KEY].stats.arabic, 1);
  assert.equal(h.values[captions.STATE_KEY].stats.ignored, 0);
});
