/*
 * Captions harvest engine · isolated world (`https://x.com/*`).
 *
 * Combines X's authenticated Bookmarks GraphQL stream (forwarded from MAIN
 * world by `page.js` at `document_start`) with an isolated, fault-tolerant DOM
 * fallback (`article[data-testid="tweet"]`).
 *
 * Fixes all failure modes of standalone console scripts:
 *   - Enforces the `https://x.com/i/history` route.
 *   - Caches history/timeline GraphQL pages that arrive before Start is pressed
 *     so the initial batch is never lost.
 *   - Shares the browser-owned `XEngineLock` so Capture, Captions, Unfollow,
 *     and Unsave never fight over scrolling or rate limits.
 *   - Never clicks tweet "Show more" links (which navigate away to `/status/`
 *     and abort the harvest); only clicks X's timeline `[data-testid="retry"]`.
 *   - Attaches `MutationObserver` only while a harvest is live and `document.body`
 *     exists, disconnecting cleanly on pause/stop/finish.
 *   - Persists captions in 256-item chunks (`xCaptionsMeta` / `xCaptionsChunk.*`)
 *     so closing the side panel or reloading keeps all collected captions safe.
 */
const XC = (() => {
  "use strict";

  const C = globalThis.XCaptions;
  const T = globalThis.XBookmarkTimeline;
  const CONFIG = C.CONFIG;
  const STATE_KEY = C.STATE_KEY;
  const SESSION_KEY = C.SESSION_KEY;

  const PRE_START_LIMIT = 5000;
  const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const FLUSH_INTERVAL_MS = 2500;

  const preStartTweets = new Map();
  let preStartPages = 0;

  let activeRun = null;
  let starting = false;
  let activeLease = null;
  let responseQueue = Promise.resolve();
  let stateWriteQueue = Promise.resolve();

  const isHistoryRoute = () =>
    /^https?:\/\/(?:www\.)?x\.com$/i.test(location.origin) &&
    /^\/i\/history(?:\/|$)/i.test(location.pathname);

  const defaultStats = () => ({
    valid: 0,
    arabic: 0,
    ignored: 0,
    upgraded: 0,
    pages: 0,
    requests: 0,
    warnings: 0,
    rateLimits: 0,
    emptyPages: 0,
    maxEmptyPages: CONFIG.MAX_EMPTY_PAGES,
  });

  function enqueueResponse(fn) {
    responseQueue = responseQueue.then(fn).catch((err) => {
      if (activeRun) recordWarning(activeRun, "response queue error", err);
    });
    return responseQueue;
  }

  async function getState() {
    const data = await chrome.storage.local.get(STATE_KEY);
    return (
      data[STATE_KEY] || {
        status: "idle",
        startedAt: null,
        updatedAt: null,
        lastStopReason: null,
        rateLimitedUntil: 0,
        stats: defaultStats(),
      }
    );
  }

  function setState(patch) {
    const write = stateWriteQueue.then(async () => {
      const current = await getState();
      const resolved = typeof patch === "function" ? patch(current) : patch;
      const next = {
        ...current,
        ...resolved,
        stats: { ...defaultStats(), ...(current.stats || {}), ...(resolved?.stats || {}) },
        updatedAt: new Date().toISOString(),
      };
      await chrome.storage.local.set({ [STATE_KEY]: next });
      try {
        chrome.runtime.sendMessage({ type: "captions-state", state: next }).catch(() => {});
      } catch { /* side panel closed */ }
      return next;
    });
    stateWriteQueue = write.catch(() => {});
    return write;
  }

  /* ------------------------------------------------------------------------ *
   * Safe DOM & scroll helpers
   * ------------------------------------------------------------------------ */

  function isVisible(node) {
    try {
      return !!node && node.nodeType === 1 && node.offsetParent !== null;
    } catch {
      return false;
    }
  }

  function safeClick(node) {
    if (!isVisible(node)) return false;
    try {
      node.click();
      return true;
    } catch {
      return false;
    }
  }

  function recordWarning(run, label, err) {
    if (!run) return;
    run.warnings++;
    run.softErrors++;
    if (run.warnings <= 10 && typeof console !== "undefined" && console.warn) {
      console.warn(`[x-captions] ${label}:`, err?.message || err);
    }
  }

  function scrollMetrics() {
    const inner = typeof document !== "undefined" ? document.querySelector?.('div[data-testid="scrollable"]') : null;
    if (inner && (Number(inner.scrollHeight) || 0) > (Number(inner.clientHeight) || 0) + 50) {
      const height = Number(inner.scrollHeight) || 0;
      const viewport = Math.max(1, Number(inner.clientHeight) || 800);
      const y = Math.max(0, Number(inner.scrollTop) || 0);
      return { target: inner, isRoot: false, height, viewport, y, bottom: Math.max(0, height - viewport) };
    }
    const root =
      (typeof document !== "undefined" && (document.scrollingElement || document.documentElement || document.body)) ||
      null;
    const height = Math.max(
      Number(root?.scrollHeight) || 0,
      Number(typeof document !== "undefined" ? document.body?.scrollHeight : 0) || 0,
      Number(typeof document !== "undefined" ? document.documentElement?.scrollHeight : 0) || 0,
    );
    const viewport = Math.max(
      1,
      Number(typeof window !== "undefined" ? window.innerHeight : 0) ||
        Number(typeof document !== "undefined" ? document.documentElement?.clientHeight : 0) ||
        Number(root?.clientHeight) ||
        800,
    );
    const y = Math.max(
      Number(typeof window !== "undefined" ? window.scrollY : 0) || 0,
      Number(root?.scrollTop) || 0,
    );
    return { target: root, isRoot: true, height, viewport, y, bottom: Math.max(0, height - viewport) };
  }

  function atBottom() {
    try {
      const { y, bottom } = scrollMetrics();
      return bottom - y <= 50;
    } catch {
      return false;
    }
  }

  async function scrollToBottomAdaptive(run) {
    const started = Date.now();
    let steps = 0;
    while (
      !run.stop &&
      !run.pause &&
      steps < CONFIG.MAX_SCROLL_STEPS_PER_PASS &&
      Date.now() - started < CONFIG.MAX_PASS_DURATION_MS
    ) {
      if (Date.now() < run.rateLimitedUntil) break;
      scanDom(run);
      const { target, isRoot, viewport, y, bottom } = scrollMetrics();
      const remaining = bottom - y;
      if (remaining <= 5) break;

      // Cruise quickly through mounted rows; brake near the infinite-scroll
      // trigger so X mounts the next page and issues its cursor query cleanly.
      const nearBottom = remaining <= viewport * 2.25;
      const multiplier = nearBottom ? CONFIG.NEAR_BOTTOM_STEP_VIEWPORTS : CONFIG.FAST_STEP_VIEWPORTS;
      const step = Math.min(remaining, Math.max(300, Math.round(viewport * multiplier)));
      if (isRoot) {
        if (typeof window.scrollTo === "function") window.scrollTo(0, y + step);
        else if (typeof window.scrollBy === "function") window.scrollBy(0, step);
        else if (target) target.scrollTop = y + step;
      } else if (target) {
        if (typeof target.scrollTo === "function") target.scrollTo(0, y + step);
        else target.scrollTop = y + step;
      }
      steps++;
      await waitRun(run, nearBottom ? CONFIG.NEAR_BOTTOM_STEP_DELAY_MS : CONFIG.FAST_STEP_DELAY_MS);
    }

    scanDom(run);
    const { y, bottom } = scrollMetrics();
    return { steps, reachedBottom: bottom - y <= 5 };
  }

  /**
   * Click X's timeline retry control when stalled — NEVER click anything inside
   * a tweet `<article>` (such as "Show more", which navigates away to `/status/`).
   */
  function clickRetryIfNeeded(run) {
    if (run.emptyPages < 2) return false;
    const retries = document.querySelectorAll?.('[data-testid="retry"]') || [];
    for (let i = 0; i < retries.length; i++) {
      const btn = retries[i];
      if (btn.closest?.("article")) continue;
      if (safeClick(btn)) return true;
    }
    return false;
  }

  function hasTimelineSpinner() {
    try {
      const scope = document.querySelector?.('[data-testid="primaryColumn"]') || document;
      const spinners = scope.querySelectorAll?.('[data-testid="spinner"], [role="progressbar"]') || [];
      for (let i = 0; i < spinners.length; i++) {
        if (spinners[i].closest?.("article")) continue;
        if (isVisible(spinners[i])) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------------ *
   * Wait / wake primitives
   * ------------------------------------------------------------------------ */

  function wakeRun(run) {
    if (!run) return;
    for (const wake of [...run.waiters]) wake();
    if (run.batchWaiters.length) {
      const pending = run.batchWaiters.splice(0, run.batchWaiters.length);
      for (const waiter of pending) waiter({ added: 0, interrupted: true });
    }
  }

  function waitRun(run, ms) {
    if (!run || run.stop || run.pause || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        run.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      run.waiters.add(finish);
    });
  }

  function notifyBatch(run, changes) {
    if (!run) return;
    const count = Number(changes) || 0;
    if (run.batchWaiters.length) {
      const waiters = run.batchWaiters.splice(0, run.batchWaiters.length);
      for (const resolve of waiters) resolve({ added: count });
    } else if (count > 0) {
      run.unclaimedBatchChanges += count;
    }
  }

  function waitForBatch(run, timeoutMs) {
    if (!run || run.stop || run.pause) return Promise.resolve({ added: 0, interrupted: true });
    if (run.unclaimedBatchChanges > 0) {
      const claimed = run.unclaimedBatchChanges;
      run.unclaimedBatchChanges = 0;
      return Promise.resolve({ added: claimed });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = run.batchWaiters.indexOf(finish);
        if (idx !== -1) run.batchWaiters.splice(idx, 1);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ added: 0, timeout: true }), timeoutMs);
      run.batchWaiters.push(finish);
    });
  }

  const nextFrame = (run) =>
    typeof requestAnimationFrame === "function"
      ? new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      : waitRun(run, 16);

  /* ------------------------------------------------------------------------ *
   * DOM fallback (active only during a live harvest)
   * ------------------------------------------------------------------------ */

  function scanArticle(run, article) {
    if (!run || run.stop || run.pause || !article || article.nodeType !== 1) return 0;
    try {
      if (article.dataset?.xCapDone === "full") return 0;
      const parsed = C.extractDomArticle(article);
      if (!parsed || !parsed.id) return 0;
      run.domSeen = (run.domSeen || 0) + 1;
      if (article.dataset) {
        article.dataset.xCapDone = parsed.text ? "full" : "empty";
      }
      if (!parsed.text && run.collector.has(parsed.id)) return 0;
      const outcome = run.collector.add({
        id: parsed.id,
        text: parsed.text,
        lang: parsed.lang,
        source: "dom",
      });
      if (outcome.added || outcome.updated || outcome.ignored) {
        run.dirty = true;
      }
      return outcome.added || outcome.updated ? 1 : 0;
    } catch (err) {
      recordWarning(run, "extractArticle skipped node", err);
      return 0;
    }
  }

  function scanDom(run, root) {
    if (!run || run.stop || run.pause) return 0;
    let changed = 0;
    try {
      const scope = root || (typeof document !== "undefined" ? document : null);
      if (!scope?.querySelectorAll) return 0;
      const articles = scope.querySelectorAll('article[data-testid="tweet"]');
      for (let i = 0; i < articles.length; i++) {
        changed += scanArticle(run, articles[i]);
      }
    } catch (err) {
      recordWarning(run, "scanDom failed", err);
    }
    return changed;
  }

  function attachDomObserver(run) {
    if (typeof MutationObserver !== "function" || typeof document === "undefined" || !document.body) {
      return null;
    }
    try {
      const observer = new MutationObserver((mutations) => {
        if (!run || run.stop || run.pause) return;
        for (const mutation of mutations) {
          const nodes = mutation.addedNodes || [];
          for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (!node || node.nodeType !== 1) continue;
            try {
              if (node.matches?.('article[data-testid="tweet"]')) {
                scanArticle(run, node);
              }
              if (node.querySelectorAll) {
                const nested = node.querySelectorAll('article[data-testid="tweet"]');
                for (let j = 0; j < nested.length; j++) scanArticle(run, nested[j]);
              }
            } catch (err) {
              recordWarning(run, "mutation handler error", err);
            }
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return observer;
    } catch (err) {
      recordWarning(run, "observer attach failed", err);
      return null;
    }
  }

  /* ------------------------------------------------------------------------ *
   * Storage & session checkpoints
   * ------------------------------------------------------------------------ */

  function statsOf(run) {
    return {
      valid: run.collector.size,
      arabic: run.collector.arabic,
      ignored: run.collector.ignored,
      upgraded: run.collector.upgraded,
      pages: run.pages,
      requests: run.requests,
      warnings: run.warnings,
      rateLimits: run.rateLimits,
      emptyPages: run.emptyPages,
      maxEmptyPages: CONFIG.MAX_EMPTY_PAGES,
    };
  }

  const SESSION_VERSION = 2;

  async function saveSession(run) {
    if (!run) {
      await chrome.storage.local.remove(SESSION_KEY);
      return;
    }
    await chrome.storage.local.set({
      [SESSION_KEY]: {
        version: SESSION_VERSION,
        startedAt: run.startedAt,
        savedAt: Date.now(),
        invalidIds: run.collector.invalidIds(),
        pages: run.pages,
        requests: run.requests,
        warnings: run.warnings,
        rateLimits: run.rateLimits,
        emptyPages: run.emptyPages,
      },
    });
  }

  async function loadSession() {
    const data = await chrome.storage.local.get(SESSION_KEY);
    const session = data[SESSION_KEY];
    if (
      !session ||
      session.version !== SESSION_VERSION ||
      Date.now() - Number(session.savedAt || 0) > SESSION_MAX_AGE_MS
    ) {
      if (session) await chrome.storage.local.remove(SESSION_KEY);
      return null;
    }
    return session;
  }

  async function flushStore(run, force = false) {
    if (!run || (!run.dirty && !force)) return;
    try {
      await run.store.writeAll(run.collector.values(), { ignored: run.collector.ignored });
      run.dirty = false;
      run.lastFlushAt = Date.now();
    } catch (err) {
      run.reason = "storage-error";
      run.stop = true;
      wakeRun(run);
      throw err;
    }
  }

  /* ------------------------------------------------------------------------ *
   * GraphQL response handling
   * ------------------------------------------------------------------------ */

  function cachePreStart(extracted) {
    if (!isHistoryRoute() || !extracted.recognized) return;
    if (!extracted.hydrationOnly) preStartPages++;
    for (const item of extracted.items) {
      const prev = preStartTweets.get(item.id);
      if (prev && prev.text && !item.text) continue;
      if (preStartTweets.has(item.id)) preStartTweets.delete(item.id);
      preStartTweets.set(item.id, item);
    }
    while (preStartTweets.size > PRE_START_LIMIT) {
      const oldest = preStartTweets.keys().next().value;
      preStartTweets.delete(oldest);
    }
  }

  function applyRateLimit(run, ms = CONFIG.RATE_LIMIT_PAUSE_MS) {
    run.rateLimits++;
    run.rateLimitedUntil = Math.max(run.rateLimitedUntil, Date.now() + ms);
    notifyBatch(run, 0);
  }

  async function handleResponse(payload) {
    if (!payload) return;

    if (payload.ok === false) {
      const run = activeRun;
      if (!run || run.stop || run.pause) return;
      run.requests++;
      const status = Number(payload.status) || 0;
      if (status === 429) {
        applyRateLimit(run);
        await setState({
          status: "running",
          rateLimitedUntil: run.rateLimitedUntil,
          lastStopReason: "rate-limited",
          stats: statsOf(run),
        });
        return;
      }
      if (status === 401 || status === 403) {
        run.reason = "auth-error";
        run.errorStop = true;
        run.stop = true;
        wakeRun(run);
        return;
      }
      if (status >= 500) {
        recordWarning(run, `HTTP ${status}`, new Error(`Bookmark endpoint returned ${status}`));
        notifyBatch(run, 0);
      }
      return;
    }

    const json = payload.json;
    if (!json || typeof json !== "object") return;

    const extracted = C.extractTimelineTweets(json, T, { allowGeneric: isHistoryRoute() });
    const run = activeRun;
    if (!run || run.stop || run.pause) {
      cachePreStart(extracted);
      return;
    }

    if (extracted.rateLimited) {
      run.requests++;
      applyRateLimit(run);
      await setState({
        status: "running",
        rateLimitedUntil: run.rateLimitedUntil,
        lastStopReason: "rate-limited",
        stats: statsOf(run),
      });
      return;
    }

    if (!extracted.recognized) return;

    run.requests++;
    if (!extracted.hydrationOnly) run.pages++;
    run.activityVersion = (run.activityVersion || 0) + 1;

    let changed = 0;
    for (const item of extracted.items) {
      const res = run.collector.add({
        id: item.id,
        text: item.text,
        lang: item.lang,
        source: "api",
        unhydrated: Boolean(item.unhydrated),
      });
      if (res.added || res.updated) changed++;
      if (res.added || res.updated || res.ignored) run.dirty = true;
    }

    const cursorAdvanced =
      extracted.bottomCursor &&
      extracted.bottomCursor !== run.lastBottomCursor;
    if (extracted.bottomCursor) run.lastBottomCursor = extracted.bottomCursor;

    // Wake the boundary waiter immediately when X delivers a timeline/hydration page.
    notifyBatch(run, changed || (extracted.items.length > 0 || cursorAdvanced ? 1 : 0));

    if (run.dirty && Date.now() - run.lastFlushAt >= FLUSH_INTERVAL_MS) {
      await flushStore(run);
    }

    await setState({
      status: "running",
      rateLimitedUntil: run.rateLimitedUntil,
      stats: statsOf(run),
    });
  }

  /* ------------------------------------------------------------------------ *
   * Main harvest loop
   * ------------------------------------------------------------------------ */

  async function runHarvestLoop(run) {
    if (run.freshStart && !run.stop && !run.pause) {
      try { window.scrollTo?.(0, 0); } catch { /* ignore */ }
      await waitRun(run, 80);
      run.freshStart = false;
    }

    let observer = attachDomObserver(run);
    scanDom(run);
    if (run.dirty) await flushStore(run);
    await setState({ status: "running", lastStopReason: null, stats: statsOf(run) });

    try {
      while (!run.stop && !run.pause) {
        try {
          if (!isHistoryRoute()) {
            run.pause = true;
            run.reason = "left-history";
            break;
          }

          if (!observer && typeof document !== "undefined" && document.body) {
            observer = attachDomObserver(run);
          }

          if (Date.now() < run.rateLimitedUntil) {
            const secs = Math.max(1, Math.ceil((run.rateLimitedUntil - Date.now()) / 1000));
            await setState({
              status: "running",
              rateLimitedUntil: run.rateLimitedUntil,
              lastStopReason: `rate-limited (${secs}s)`,
              stats: statsOf(run),
            });
            await waitRun(run, Math.min(1000, run.rateLimitedUntil - Date.now()));
            continue;
          }
          if (run.rateLimitedUntil) {
            run.rateLimitedUntil = 0;
            await setState({ status: "running", rateLimitedUntil: 0, lastStopReason: null, stats: statsOf(run) });
          }

          const validBefore = run.collector.size;
          const ignoredBefore = run.collector.ignored;
          const pagesBefore = run.pages;
          const activityBefore = run.activityVersion || 0;
          const cursorBefore = run.lastBottomCursor;
          const heightBefore = scrollMetrics().height;

          let scrollResult = { steps: 0, reachedBottom: true };
          try {
            scrollResult = await scrollToBottomAdaptive(run);
          } catch (err) {
            recordWarning(run, "scrollToBottomAdaptive failed", err);
          }
          if (run.stop || run.pause) break;
          run.scrollBatches = (run.scrollBatches || 0) + 1;

          if (!scrollResult.reachedBottom) {
            run.emptyPages = 0;
            await responseQueue;
            if (run.dirty && Date.now() - run.lastFlushAt >= FLUSH_INTERVAL_MS) {
              await flushStore(run);
            }
            await setState({ status: "running", rateLimitedUntil: run.rateLimitedUntil, stats: statsOf(run) });
            continue;
          }

          // Wait only at the pagination boundary; handleResponse wakes this
          // immediately when X delivers the next page.
          try { clickRetryIfNeeded(run); } catch (err) { recordWarning(run, "clickRetry failed", err); }
          await waitForBatch(run, CONFIG.RESPONSE_WAIT_MS);
          if (run.stop || run.pause) break;
          await nextFrame(run);
          await responseQueue;

          scanDom(run);

          const validAdded = run.collector.size - validBefore;
          const ignoredAdded = run.collector.ignored - ignoredBefore;
          const { height: heightAfter, viewport } = scrollMetrics();
          const significantGrowth = heightAfter - heightBefore > viewport * 1.25;
          const responseProgressed =
            (run.activityVersion || 0) > activityBefore &&
            (validAdded > 0 || ignoredAdded > 0 || run.pages > pagesBefore || run.lastBottomCursor !== cursorBefore);

          if (validAdded > 0 || ignoredAdded > 0 || responseProgressed || significantGrowth) {
            run.emptyPages = 0;
          } else {
            run.emptyPages++;
          }

          if (run.dirty && Date.now() - run.lastFlushAt >= FLUSH_INTERVAL_MS) {
            await flushStore(run);
          }

          await setState({
            status: "running",
            rateLimitedUntil: run.rateLimitedUntil,
            stats: statsOf(run),
          });

          if (run.emptyPages >= CONFIG.MAX_EMPTY_PAGES && atBottom() && !hasTimelineSpinner()) {
            run.completed = true;
            run.reason = "end-of-feed";
            break;
          }

          if (run.softErrors > CONFIG.MAX_SOFT_ERRORS) {
            run.errorStop = true;
            run.reason = "too-many-errors";
            break;
          }
        } catch (loopErr) {
          recordWarning(run, "loop iteration recovered", loopErr);
          await waitRun(run, 1000);
          if (run.softErrors > CONFIG.MAX_SOFT_ERRORS) {
            run.errorStop = true;
            run.reason = "too-many-errors";
            break;
          }
        }
      }
    } finally {
      try { observer?.disconnect(); } catch { /* ignore */ }
    }

    await responseQueue;
    try {
      await flushStore(run, true);
    } catch {
      run.errorStop = true;
      run.reason = run.reason || "storage-error";
    }

    let finalStatus = "completed";
    if (run.pause) finalStatus = "paused";
    else if (run.errorStop) finalStatus = "stopped_by_error";
    else if (run.stop) finalStatus = "stopped_by_user";
    else if (run.completed) finalStatus = "completed";

    if (finalStatus === "completed" && run.pages === 0 && !run.domSeen && run.collector.size === 0) {
      finalStatus = "stopped_by_error";
      run.reason = "no-responses-seen";
    }

    await setState({
      status: finalStatus,
      rateLimitedUntil: 0,
      lastStopReason: run.reason || (run.stop ? "stopped-by-user" : null),
      stats: statsOf(run),
    });

    if (finalStatus === "paused" || finalStatus === "stopped_by_user" || finalStatus === "stopped_by_error") {
      await saveSession(run);
      if (finalStatus !== "paused" && activeRun === run) activeRun = null;
    } else {
      await chrome.storage.local.remove(SESSION_KEY);
      if (activeRun === run) activeRun = null;
    }
  }

  function launchLoop(run) {
    if (run.loopPromise) return run.loopPromise;
    run.loopPromise = runHarvestLoop(run)
      .catch(async (err) => {
        recordWarning(run, "fatal harvest error", err);
        try { await flushStore(run, true); } catch { /* preserve session */ }
        await setState({
          status: "stopped_by_error",
          rateLimitedUntil: 0,
          lastStopReason: run.reason || "capture-error",
          stats: statsOf(run),
        });
        await saveSession(run).catch(() => {});
        if (activeRun === run) activeRun = null;
      })
      .finally(() => {
        run.loopPromise = null;
        activeLease?.();
        activeLease = null;
      });
    return run.loopPromise;
  }

  /* ------------------------------------------------------------------------ *
   * Commands
   * ------------------------------------------------------------------------ */

  async function otherEngineBusy() {
    const data = await chrome.storage.local.get(["xCaptureState", "xUnfollowState", "xUnsaveState"]);
    if (data.xCaptureState?.status === "capturing") return true;
    if (["running", "navigating"].includes(data.xUnfollowState?.status)) return true;
    if (["running", "navigating"].includes(data.xUnsaveState?.status)) return true;
    return false;
  }

  async function start() {
    if (starting || (activeRun && !activeRun.pause && !activeRun.stop)) {
      return { ok: false, reason: "already-running" };
    }
    if (!isHistoryRoute()) {
      return { ok: false, reason: "open-history" };
    }
    if (await otherEngineBusy()) {
      return { ok: false, reason: "engine-busy" };
    }

    starting = true;
    let lease = null;
    try {
      lease = await globalThis.XEngineLock.acquire();
      if (!lease) return { ok: false, reason: "engine-busy" };
      activeLease = lease;

      // In-memory paused run in this same tab: resume directly.
      if (activeRun && activeRun.pause) {
        const run = activeRun;
        if (run.loopPromise) await run.loopPromise;
        run.pause = false;
        run.stop = false;
        run.errorStop = false;
        run.reason = null;
        run.emptyPages = 0;
        run.softErrors = 0;
        await setState({ status: "running", lastStopReason: null, stats: statsOf(run) });
        launchLoop(run);
        return { ok: true, resumed: true };
      }

      await responseQueue;
      const store = C.createStore(chrome.storage.local);
      const [existingItems, session] = await Promise.all([store.readAll(), loadSession()]);

      const collector = C.createCollector({
        items: existingItems,
        invalidIds: session?.invalidIds || [],
      });

      const run = {
        store,
        collector,
        stop: false,
        pause: false,
        completed: false,
        errorStop: false,
        freshStart: !session,
        startedAt: session?.startedAt || new Date().toISOString(),
        lastPageAt: 0,
        lastFlushAt: Date.now(),
        rateLimitedUntil: 0,
        emptyPages: 0,
        softErrors: 0,
        pages: Number(session?.pages) || 0,
        requests: Number(session?.requests) || 0,
        warnings: Number(session?.warnings) || 0,
        rateLimits: Number(session?.rateLimits) || 0,
        lastBottomCursor: "",
        unclaimedBatchChanges: 0,
        dirty: false,
        reason: null,
        waiters: new Set(),
        batchWaiters: [],
        loopPromise: null,
      };

      // Drain pre-start GraphQL bookmark/history pages captured before Start was clicked.
      if (preStartTweets.size > 0 || preStartPages > 0) {
        run.pages += preStartPages;
        run.requests += preStartPages;
        for (const item of preStartTweets.values()) {
          const res = run.collector.add({
            id: item.id,
            text: item.text,
            lang: item.lang,
            source: "api",
            unhydrated: Boolean(item.unhydrated),
          });
          if (res.added || res.updated || res.ignored) run.dirty = true;
        }
        preStartTweets.clear();
        preStartPages = 0;
      }

      // Reset DOM scan markers on fresh start so visible cards are inspected cleanly.
      if (!session && typeof document !== "undefined" && document.querySelectorAll) {
        const prev = document.querySelectorAll('article[data-x-cap-done]');
        for (let i = 0; i < prev.length; i++) {
          delete prev[i].dataset.xCapDone;
        }
      }

      activeRun = run;
      await responseQueue;
      if (run.dirty) await flushStore(run, true);

      await setState({
        status: "running",
        startedAt: run.startedAt,
        lastStopReason: null,
        rateLimitedUntil: 0,
        stats: statsOf(run),
      });

      launchLoop(run);
      return { ok: true, resumed: !!session };
    } catch (err) {
      lease?.();
      activeLease = null;
      throw err;
    } finally {
      starting = false;
    }
  }

  async function pause() {
    if (!activeRun || activeRun.pause || activeRun.stop) {
      return { ok: false, reason: "not-running" };
    }
    const run = activeRun;
    run.pause = true;
    run.reason = null;
    wakeRun(run);
    if (run.loopPromise) await run.loopPromise;
    return { ok: true };
  }

  async function stop() {
    if (!activeRun) {
      const current = await getState();
      if (current.status === "running" || current.status === "paused") {
        await setState({ status: "stopped_by_user", lastStopReason: "stopped-by-user", rateLimitedUntil: 0 });
        return { ok: true };
      }
      return { ok: false, reason: "idle" };
    }
    const run = activeRun;
    run.stop = true;
    run.pause = false;
    run.reason = "stopped-by-user";
    wakeRun(run);
    if (run.loopPromise) await run.loopPromise;
    return { ok: true };
  }

  async function reset() {
    if (activeRun && !activeRun.pause && !activeRun.stop) {
      return { ok: false, reason: "stop-first" };
    }
    if (activeRun) {
      const run = activeRun;
      run.stop = true;
      run.pause = false;
      wakeRun(run);
      if (run.loopPromise) await run.loopPromise;
      activeRun = null;
    }
    preStartTweets.clear();
    preStartPages = 0;
    const store = C.createStore(chrome.storage.local);
    await store.clear();
    await chrome.storage.local.remove([STATE_KEY, SESSION_KEY]);
    return { ok: true };
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.source !== "x-bookmark-exporter" || data.type !== "bookmarks-response") return;
    const payload = data.payload;
    if (payload?.ok !== false && !T?.findTimeline?.(payload?.json) && !C.detectRateLimit(payload?.json) && !isHistoryRoute()) {
      return;
    }
    enqueueResponse(() => handleResponse(payload));
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const reply = (promise) => {
      promise
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, reason: String(err?.message || err) }));
      return true;
    };
    switch (msg?.type) {
      case "captions-start": return reply(start());
      case "captions-pause": return reply(pause());
      case "captions-stop": return reply(stop());
      case "captions-get-state": return reply(getState());
      case "captions-reset": return reply(reset());
      default: return false;
    }
  });

  return { start, pause, stop, getState, reset };
})();
