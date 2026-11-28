/*
 * Bookmark timeline response reader.
 * Only the authenticated Bookmarks timeline is accepted; generic GraphQL Tweet
 * objects (recommendations, sidebars, etc.) are intentionally ignored.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.XBookmarkTimeline = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const TIMELINE_PATHS = [
    ["data", "bookmark_timeline_v2", "timeline"],
    ["data", "bookmark_timeline", "timeline"],
    ["data", "bookmark_collection_timeline", "timeline"],
    ["data", "history_timeline_v2", "timeline"],
    ["data", "history_timeline", "timeline"],
    ["data", "browse_history_timeline", "timeline"],
    ["data", "content_history_timeline", "timeline"],
    ["data", "viewer", "history_timeline", "timeline"],
    ["data", "viewer", "history_timeline_v2", "timeline"],
    ["data", "viewer_v2", "history_timeline", "timeline"],
    ["data", "viewer", "timeline_response", "timeline"],
    ["data", "viewer_v2", "timeline_response", "timeline"],
    ["data", "timeline_by_id", "timeline"],
    ["data", "timeline_v2", "timeline"],
    ["data", "timeline", "timeline"],
    ["data", "timeline_response", "timeline"],
    ["data", "bookmark_timeline_v2"],
    ["data", "bookmark_timeline"],
    ["data", "bookmark_collection_timeline"],
    ["data", "history_timeline_v2"],
    ["data", "history_timeline"],
    ["data", "browse_history_timeline"],
    ["data", "content_history_timeline"],
    ["data", "timeline_by_id"],
    ["data", "timeline_v2"],
    ["data", "timeline"],
    ["data", "timeline_response"],
  ];

  const IGNORED_ROOT_KEYS = new Set([
    "home",
    "explore",
    "quoted_status_result",
    "retweeted_status_result",
  ]);

  function atPath(object, path) {
    let value = object;
    for (const key of path) {
      if (!value || typeof value !== "object") return null;
      value = value[key];
    }
    return value && typeof value === "object" ? value : null;
  }

  function findHistorySubtree(node, path = ["data"], depth = 0) {
    if (!node || typeof node !== "object" || Array.isArray(node) || depth > 5) return null;
    for (const [key, value] of Object.entries(node)) {
      if (IGNORED_ROOT_KEYS.has(key) || !value || typeof value !== "object") continue;
      const nextPath = [...path, key];
      if (/history/i.test(key)) {
        const instructions = Array.isArray(value.instructions)
          ? value.instructions
          : Array.isArray(value.timeline?.instructions)
            ? value.timeline.instructions
            : null;
        if (instructions) {
          return {
            path: Array.isArray(value.instructions) ? nextPath.join(".") : [...nextPath, "timeline"].join("."),
            timeline: Array.isArray(value.instructions) ? value : value.timeline,
            instructions,
          };
        }
      }
      const nested = findHistorySubtree(value, nextPath, depth + 1);
      if (nested) return nested;
    }
    return null;
  }

  function findTimeline(json) {
    for (const path of TIMELINE_PATHS) {
      const candidate = atPath(json, path);
      if (!candidate) continue;
      const instructions = Array.isArray(candidate.instructions)
        ? candidate.instructions
        : Array.isArray(candidate.timeline?.instructions)
          ? candidate.timeline.instructions
          : null;
      if (instructions) return { path: path.join("."), timeline: candidate, instructions };
    }
    return json?.data && typeof json.data === "object" ? findHistorySubtree(json.data) : null;
  }

  function asTweet(result) {
    if (!result || typeof result !== "object") return null;
    if (result.__typename === "TweetTombstone" || result.__typename === "TweetUnavailable") {
      const deadId = result.rest_id || result.tweet?.rest_id;
      if (deadId && /^\d+$/.test(String(deadId))) {
        return { __typename: "Tweet", rest_id: String(deadId), legacy: {}, core: {}, __unavailable: true };
      }
      return null;
    }
    if (result.tweet && typeof result.tweet === "object") {
      return asTweet(result.tweet);
    }
    if (result.result && typeof result.result === "object") {
      return asTweet(result.result);
    }
    const rawId = result.rest_id ?? result.id_str ?? result.legacy?.id_str;
    if (rawId && /^\d+$/.test(String(rawId))) {
      const id = String(rawId);
      const hasBody = Boolean(
        (result.legacy && Object.keys(result.legacy).length > 0) ||
        result.note_tweet ||
        result.core ||
        typeof result.full_text === "string" ||
        typeof result.text === "string" ||
        result.article ||
        result.rich_text
      );
      if (hasBody || result.__typename === "Tweet") {
        return result.rest_id === id ? result : { ...result, rest_id: id };
      }
      // Preserve deleted/unhydrated timeline slot identity without discarding
      // real tweet fields when present.
      return { __typename: "Tweet", rest_id: id, legacy: {}, core: {}, __unhydrated: true };
    }
    return null;
  }

  function unwrapTweetContainer(container) {
    if (!container || typeof container !== "object") return [];
    if (Array.isArray(container)) {
      return container.map((item) => asTweet(item)).filter(Boolean);
    }
    if (Object.prototype.hasOwnProperty.call(container, "result")) {
      const t = asTweet(container.result);
      return t ? [t] : [];
    }
    const direct = asTweet(container);
    return direct ? [direct] : [];
  }

  function tweetsFromEntry(entry, globalTweets = null) {
    const tweets = [];
    const stack = [entry?.content || entry];
    const visited = new Set();
    const hasTombstone = Boolean(entry?.content?.tombstone);
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object" || visited.has(node)) continue;
      visited.add(node);
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
        continue;
      }

      const resultHolder =
        node.tweet_results ||
        node.tweetResult ||
        node.tweet_result ||
        node.post_results ||
        node.postResult;
      if (resultHolder && typeof resultHolder === "object") {
        const found = unwrapTweetContainer(resultHolder);
        if (found.length) tweets.push(...found);
        // Do not walk into the tweet itself: its quoted/retweeted post is not a
        // separate timeline entry.
        continue;
      }

      const nodeId = node.rest_id ?? node.id_str;
      if (
        nodeId &&
        /^\d+$/.test(String(nodeId)) &&
        (node.__typename === "Tweet" || node.legacy || node.note_tweet || typeof node.full_text === "string")
      ) {
        const tweet = asTweet(node);
        if (tweet) tweets.push(tweet);
        continue;
      }
      if (node.__typename === "TweetWithVisibilityResults" && node.tweet) {
        const tweet = asTweet(node);
        if (tweet) tweets.push(tweet);
        continue;
      }

      if (globalTweets && (node.tweetId || node.id_str || node.id)) {
        const refId = String(node.tweetId || node.id_str || node.id);
        if (/^\d+$/.test(refId) && globalTweets[refId]) {
          const hydrated = asTweet({ rest_id: refId, ...globalTweets[refId], legacy: globalTweets[refId] });
          if (hydrated) {
            tweets.push(hydrated);
            continue;
          }
        }
      }

      for (const [key, value] of Object.entries(node)) {
        if (
          key === "tweet_results" ||
          key === "tweetResult" ||
          key === "tweet_result" ||
          key === "post_results" ||
          key === "postResult" ||
          key === "quoted_status_result" ||
          key === "legacy" ||
          key === "core"
        ) {
          continue;
        }
        if (value && typeof value === "object") stack.push(value);
      }
    }

    if (!tweets.length) {
      const entryId = String(entry?.entryId || "");
      const match = entryId.match(/^(?:tweet|history-tweet|seen-tweet|post)-(\d+)(?:$|[-_])/i);
      if (match) {
        const id = match[1];
        if (globalTweets && globalTweets[id]) {
          const hydrated = asTweet({ rest_id: id, ...globalTweets[id], legacy: globalTweets[id] });
          if (hydrated) tweets.push(hydrated);
        } else {
          tweets.push({
            __typename: "Tweet",
            rest_id: id,
            legacy: {},
            core: {},
            ...(hasTombstone ? { __unavailable: true } : { __unhydrated: true }),
          });
        }
      }
    }
    return tweets;
  }

  function entriesFromInstruction(instruction) {
    const entries = [];
    if (Array.isArray(instruction?.entries)) entries.push(...instruction.entries);
    if (instruction?.entry && typeof instruction.entry === "object") entries.push(instruction.entry);
    if (Array.isArray(instruction?.moduleItems)) entries.push(...instruction.moduleItems);
    return entries;
  }

  function collectCursor(entry, cursors) {
    const entryId = String(entry?.entryId || "");
    let type = /cursor-bottom/i.test(entryId) ? "Bottom" : /cursor-top/i.test(entryId) ? "Top" : "";
    const stack = [entry?.content || entry];
    const visited = new Set();
    let value = "";
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object" || visited.has(node)) continue;
      visited.add(node);
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
        continue;
      }
      if (node.cursorType) type = String(node.cursorType);
      if (typeof node.value === "string" && (node.cursorType || type)) value = node.value;
      if (node.cursor && typeof node.cursor === "object") {
        if (node.cursor.cursorType) type = String(node.cursor.cursorType);
        if (typeof node.cursor.value === "string") value = node.cursor.value;
      }
      for (const [key, child] of Object.entries(node)) {
        if (key === "tweet_results" || key === "legacy" || key === "core") continue;
        if (child && typeof child === "object") stack.push(child);
      }
    }
    if (type || value || /^cursor-/i.test(entryId)) {
      if (!type) type = /bottom/i.test(entryId) ? "Bottom" : /top/i.test(entryId) ? "Top" : "Unknown";
      cursors.push({ type, value, entryId });
    }
  }

  function extractPage(json) {
    const found = findTimeline(json);
    if (!found) {
      return { recognized: false, path: null, tweets: [], cursors: [], hasBottomCursor: false, bottomCursor: "", entryCount: 0 };
    }

    const globalTweets =
      (json?.globalObjects?.tweets && typeof json.globalObjects.tweets === "object" ? json.globalObjects.tweets : null) ||
      (found.timeline?.globalObjects?.tweets && typeof found.timeline.globalObjects.tweets === "object" ? found.timeline.globalObjects.tweets : null);

    const candidates = [];
    const cursors = [];
    for (const instruction of found.instructions) {
      for (const entry of entriesFromInstruction(instruction)) {
        candidates.push(...tweetsFromEntry(entry, globalTweets));
        collectCursor(entry, cursors);
      }
    }

    const byId = new Map();
    for (const tweet of candidates) {
      const id = String(tweet?.rest_id || "");
      if (id && !byId.has(id)) byId.set(id, tweet);
    }
    const bottom = [...cursors].reverse().find((cursor) => /bottom/i.test(cursor.type));

    return {
      recognized: true,
      path: found.path,
      tweets: [...byId.values()],
      cursors,
      hasBottomCursor: !!bottom,
      bottomCursor: bottom?.value || "",
      entryCount: found.instructions.reduce((sum, instruction) => sum + entriesFromInstruction(instruction).length, 0),
    };
  }

  return { extractPage, findTimeline, asTweet };
});
