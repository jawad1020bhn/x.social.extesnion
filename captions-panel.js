/*
 * X · Captions side-panel controller.
 *
 * Mirrors `xCaptionsState` and `xCaptionsMeta` live from `chrome.storage.local`,
 * drives `captions-*` commands on the active `https://x.com/i/history` tab,
 * and exports clean UTF-8 `.txt` caption files (`ALL` + `ARABIC`).
 */
(() => {
  "use strict";

  const C = globalThis.XCaptions;
  const P = window.XPanel || null;
  if (!C || typeof chrome === "undefined" || !chrome.storage) return;

  const $ = (sel) => document.querySelector(sel);

  const el = {
    dot: $("#captionsDot"),
    card: $("#capStatusCard"),
    statusLabel: $("#capStatusLabel"),
    statusDetail: $("#capStatusDetail"),
    progressHost: $("#capProgressHost"),
    valid: $("#capValid"),
    arabic: $("#capArabic"),
    ignored: $("#capIgnored"),
    pages: $("#capPages"),
    hint: $("#capHint"),
    controls: $("#capControls"),
    startBtn: $("#capStartBtn"),
    startIcon: $("#capStartIcon"),
    startLabel: $("#capStartLabel"),
    pauseBtn: $("#capPauseBtn"),
    stopBtn: $("#capStopBtn"),
    exportBothBtn: $("#capExportBothBtn"),
    exportBothLabel: $("#capExportBothLabel"),
    exportAllBtn: $("#capExportAllBtn"),
    exportAllLabel: $("#capExportAllLabel"),
    exportArabicBtn: $("#capExportArabicBtn"),
    exportArabicLabel: $("#capExportArabicLabel"),
    resetBtn: $("#capResetBtn"),
  };
  if (!el.startBtn) return;

  const ICON_PLAY =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>';
  const ICON_RESUME =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></svg>';

  const STATUS = {
    idle:             { tone: "idle",             label: "Idle",       detail: "No caption harvest yet." },
    running:          { tone: "running",          label: "Extracting", detail: "Reading bookmark responses + DOM fallback…" },
    paused:           { tone: "paused",           label: "Paused",     detail: "Progress is saved. Resume to continue harvesting." },
    completed:        { tone: "completed",        label: "Completed",  detail: "Reached the end of your bookmark feed. Ready to export TXT." },
    stopped_by_user:  { tone: "stopped_by_user",  label: "Stopped",    detail: "Stopped by you; collected captions are preserved." },
    stopped_by_error: { tone: "stopped_by_error", label: "Stopped",    detail: "Stopped on an error; collected captions are preserved." },
  };

  const REASONS = {
    "end-of-feed": "Reached the bottom after repeated quiet checks. Export TXT below.",
    "stopped-by-user": "Stopped by you. Export TXT or resume any time.",
    "left-history": "Tab left x.com/i/history. Re-open History and resume.",
    "open-history": "Open https://x.com/i/history in the active tab first.",
    "engine-busy": "Another X engine (Capture, Unfollow, or Unsave) is active. Stop it first.",
    "already-running": "Caption extraction is already running.",
    "no-responses-seen": "No timeline responses or posts were seen. Reload x.com/i/history and retry.",
    "auth-error": "X rejected the session. Check that you are signed in on x.com.",
    "too-many-errors": "Too many non-fatal DOM/network errors. Collected captions are safe to export.",
    "storage-error": "Could not write caption chunks to extension storage. Free space and retry.",
    "capture-error": "Unexpected error during harvest. Saved captions remain intact.",
    "stop-first": "Pause or stop caption extraction before clearing data.",
  };

  const store = C.createStore(chrome.storage.local);
  let capState = null;
  let metaSummary = { count: 0, arabic: 0, ignored: 0, chunks: 0 };
  let exporting = false;
  let startingBusy = false;

  const fmt = (n) => (Number(n) || 0).toLocaleString();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (msg, level) => { if (P) P.log(msg, level); };
  const toast = (msg, opts) => { if (P) P.snackbar.show(msg, opts); };
  const setStat = (slot, value) => {
    if (!slot) return;
    if (P) P.setStat(slot, value);
    else slot.textContent = fmt(value);
  };

  const isHistoryUrl = (url) => /^https:\/\/(?:www\.)?x\.com\/i\/history(?:[/?#]|$)/i.test(String(url || ""));

  async function activeTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab || null;
    } catch {
      return null;
    }
  }

  async function send(type) {
    const tab = await activeTab();
    if (!tab || !isHistoryUrl(tab.url)) {
      toast(REASONS["open-history"], { error: true });
      log("Open x.com/i/history to extract captions.", "warn");
      return null;
    }
    try {
      return await chrome.tabs.sendMessage(tab.id, { type });
    } catch {
      toast("Can't reach the x.com tab. Reload it and try again.", { error: true });
      log("Captions engine unreachable — reload x.com/i/history.", "error");
      return null;
    }
  }

  async function loadStored() {
    try {
      const [stateData, summary] = await Promise.all([
        chrome.storage.local.get({ [C.STATE_KEY]: null }),
        store.summary(),
      ]);
      capState = stateData[C.STATE_KEY] || null;
      metaSummary = summary;
    } catch {
      capState = null;
      metaSummary = { count: 0, arabic: 0, ignored: 0, chunks: 0 };
    }
    render();
  }

  function render() {
    const s = capState || {};
    const statusKey = STATUS[s.status] ? s.status : "idle";
    const meta = STATUS[statusKey];
    const st = s.stats || {};

    const running = statusKey === "running";
    const paused = statusKey === "paused";
    const resumable = paused || statusKey === "stopped_by_user" || statusKey === "stopped_by_error";

    const validCount = running || paused ? Math.max(Number(st.valid) || 0, metaSummary.count) : metaSummary.count || Number(st.valid) || 0;
    const arabicCount = running || paused ? Math.max(Number(st.arabic) || 0, metaSummary.arabic) : metaSummary.arabic || Number(st.arabic) || 0;
    const ignoredCount = Number(st.ignored) || metaSummary.ignored || 0;
    const pagesCount = Number(st.pages) || 0;
    const upgradedCount = Number(st.upgraded) || 0;
    const warningsCount = Number(st.warnings) || 0;

    const rateLimited = running && (
      (Number(s.rateLimitedUntil) || 0) > Date.now() ||
      String(s.lastStopReason || "").startsWith("rate-limited")
    );

    let tone = rateLimited ? "rate-limited" : meta.tone;
    let detail = meta.detail;

    if (rateLimited) {
      const remSecs = (Number(s.rateLimitedUntil) || 0) > Date.now()
        ? Math.max(1, Math.ceil((s.rateLimitedUntil - Date.now()) / 1000))
        : null;
      detail = remSecs
        ? `Rate limited by X — waiting ${remSecs}s before continuing…`
        : "Rate limited by X — waiting before continuing…";
    } else if (running) {
      const parts = [];
      if (validCount > 0) parts.push(`${fmt(validCount)} valid`);
      if (arabicCount > 0) parts.push(`${fmt(arabicCount)} Arabic`);
      if (ignoredCount > 0) parts.push(`${fmt(ignoredCount)} ignored`);
      if (st.emptyPages > 0) parts.push(`quiet ${st.emptyPages}/${st.maxEmptyPages || C.CONFIG.MAX_EMPTY_PAGES}`);
      else if (pagesCount > 0) parts.push(`${fmt(pagesCount)} ${pagesCount === 1 ? "page" : "pages"}`);
      detail = parts.join(" · ") || meta.detail;
    } else if (s.lastStopReason && REASONS[s.lastStopReason]) {
      detail = REASONS[s.lastStopReason];
    } else if (s.lastStopReason && statusKey !== "idle") {
      detail = "Stopped: " + s.lastStopReason;
    }

    if (s.updatedAt && statusKey !== "idle") {
      const t = new Date(s.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      detail += " · " + t;
    }

    el.card.dataset.status = tone;
    el.statusLabel.textContent = rateLimited ? "Rate limited" : meta.label;
    el.statusDetail.textContent = detail;
    if (el.progressHost) el.progressHost.hidden = !running;
    if (P) P.setTabSignal(el.dot, running ? "running" : paused ? "paused" : "");

    setStat(el.valid, validCount);
    setStat(el.arabic, arabicCount);
    setStat(el.ignored, ignoredCount);
    setStat(el.pages, pagesCount);

    if (el.hint) {
      if (validCount > 0 || ignoredCount > 0) {
        const hintParts = [];
        if (validCount > 0) {
          const pct = Math.round((arabicCount / validCount) * 100);
          hintParts.push(arabicCount > 0 ? `${fmt(arabicCount)} Arabic (${pct}%)` : "No Arabic captions yet");
        }
        if (upgradedCount > 0) hintParts.push(`${fmt(upgradedCount)} API-upgraded`);
        if (warningsCount > 0) hintParts.push(`${fmt(warningsCount)} warning${warningsCount === 1 ? "" : "s"}`);
        if (!hintParts.length) hintParts.push(`${fmt(ignoredCount)} filtered out so far`);
        el.hint.textContent = hintParts.join(" · ");
      } else {
        el.hint.textContent = "Keeps ≥3 words (≥1 non-tag, ≥8 chars) · strips URLs";
      }
    }

    const ctx = P?.getContext?.();
    el.startBtn.dataset.ready = String(!!ctx?.onBookmarks);
    el.startBtn.disabled = startingBusy || running;
    el.startBtn.hidden = running;
    el.startBtn.classList.toggle("m3e-button--loading", startingBusy);
    el.startBtn.setAttribute("aria-busy", String(startingBusy));
    if (el.startIcon) el.startIcon.style.display = startingBusy ? "none" : "";
    if (el.controls) el.controls.dataset.running = String(running);

    if (startingBusy) {
      el.startLabel.textContent = "Starting…";
    } else {
      el.startLabel.textContent = resumable ? "Resume extraction" : "Start extraction";
      if (el.startIcon) el.startIcon.innerHTML = resumable ? ICON_RESUME : ICON_PLAY;
    }

    el.pauseBtn.disabled = !running;
    el.stopBtn.disabled = !running && !paused;

    const hasAny = validCount > 0;
    const hasArabic = arabicCount > 0;
    el.exportBothBtn.disabled = exporting || !hasAny;
    el.exportAllBtn.disabled = exporting || !hasAny;
    el.exportArabicBtn.disabled = exporting || !hasArabic;

    if (el.exportBothLabel) {
      el.exportBothLabel.textContent = hasArabic
        ? `Export TXT (All + Arabic)`
        : `Export TXT`;
    }
    if (el.exportAllLabel) {
      el.exportAllLabel.textContent = hasAny ? `All TXT (${fmt(validCount)})` : "All TXT";
    }
    if (el.exportArabicLabel) {
      el.exportArabicLabel.textContent = hasArabic ? `Arabic TXT (${fmt(arabicCount)})` : "Arabic TXT";
    }

    el.resetBtn.disabled = running || (!hasAny && !ignoredCount && statusKey === "idle");
  }

  /* ------------------------------------------------------------------------ *
   * Transport & Export handlers
   * ------------------------------------------------------------------------ */

  el.startBtn.addEventListener("click", async () => {
    startingBusy = true;
    render();
    const res = await send("captions-start");
    startingBusy = false;
    if (!res) {
      render();
      return;
    }
    if (res.ok) {
      log(res.resumed ? "Captions harvest resumed." : "Captions harvest started.");
    } else {
      const reason = res.reason || "unknown";
      toast(REASONS[reason] || reason, { error: true });
      log("Captions start refused: " + reason, "error");
    }
    await loadStored();
  });

  el.pauseBtn.addEventListener("click", async () => {
    el.pauseBtn.disabled = true;
    const res = await send("captions-pause");
    if (res?.ok) log("Captions harvest paused — progress saved.");
    else if (res) toast(REASONS[res.reason] || res.reason, { error: true });
    await loadStored();
  });

  el.stopBtn.addEventListener("click", async () => {
    el.stopBtn.disabled = true;
    const res = await send("captions-stop");
    if (res?.ok) log("Captions harvest stopped — export available.");
    else if (res) toast(REASONS[res.reason] || res.reason, { error: true });
    await loadStored();
  });

  async function saveTxtFile(fileObj) {
    if (P?.download) {
      await P.download(fileObj.filename, fileObj.content, "text/plain", { saveAs: false });
      return;
    }
    const blobUrl = URL.createObjectURL(new Blob([fileObj.content], { type: "text/plain;charset=utf-8" }));
    try {
      await chrome.downloads.download({ url: blobUrl, filename: fileObj.filename, saveAs: false });
    } catch {
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = fileObj.filename;
      a.hidden = true;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  }

  async function runCaptionExport(mode) {
    if (exporting) return;
    exporting = true;
    render();
    try {
      const items = await store.readAll();
      const built = C.buildTxtFiles(items);
      if (!built.all) {
        toast("No valid captions to export yet.");
        return;
      }

      if (mode === "arabic") {
        if (!built.arabic) {
          toast("No Arabic captions found in the collected set.");
          return;
        }
        await saveTxtFile(built.arabic);
        toast(`Exported ${fmt(built.arabicCount)} Arabic captions.`);
        log(`Downloaded ${built.arabic.filename}.`);
        return;
      }

      if (mode === "all") {
        await saveTxtFile(built.all);
        toast(`Exported ${fmt(built.allCount)} captions.`);
        log(`Downloaded ${built.all.filename}.`);
        return;
      }

      // mode === "both": export ALL first, then ARABIC if present (throttled).
      await saveTxtFile(built.all);
      if (built.arabic) {
        await sleep(C.CONFIG.DOWNLOAD_THROTTLE_MS);
        await saveTxtFile(built.arabic);
        toast(`Exported ${fmt(built.allCount)} total + ${fmt(built.arabicCount)} Arabic captions.`);
        log(`Downloaded ${built.all.filename} and ${built.arabic.filename}.`);
      } else {
        toast(`Exported ${fmt(built.allCount)} captions (no Arabic found).`);
        log(`Downloaded ${built.all.filename} (0 Arabic).`);
      }
    } catch (err) {
      toast("Caption export failed.", { error: true });
      log("Caption export failed: " + String(err?.message || err), "error");
    } finally {
      exporting = false;
      render();
    }
  }

  el.exportBothBtn.addEventListener("click", () => runCaptionExport("both"));
  el.exportAllBtn.addEventListener("click", () => runCaptionExport("all"));
  el.exportArabicBtn.addEventListener("click", () => runCaptionExport("arabic"));

  el.resetBtn.addEventListener("click", () => {
    const doReset = async () => {
      if (capState?.status === "running") {
        toast(REASONS["stop-first"], { error: true });
        return;
      }
      const tab = await activeTab();
      if (tab && tab.id && isHistoryUrl(tab.url)) {
        try { await chrome.tabs.sendMessage(tab.id, { type: "captions-reset" }); } catch { /* tab offline */ }
      }
      await store.clear();
      await chrome.storage.local.remove([C.STATE_KEY, C.SESSION_KEY]);
      capState = null;
      metaSummary = { count: 0, arabic: 0, ignored: 0, chunks: 0 };
      render();
      toast("Collected captions cleared.");
      log("Cleared collected captions.", "warn");
    };

    if (P?.confirmDialog) {
      P.confirmDialog({
        title: "Clear collected captions?",
        body: "Deletes all extracted captions and counters from this extension's storage. Exported .txt files, your X bookmarks, and your X Capture library are untouched.",
        confirmLabel: "Clear captions",
        destructive: true,
        onConfirm: doReset,
      });
    } else {
      doReset();
    }
  });

  /* ------------------------------------------------------------------------ *
   * Live updates
   * ------------------------------------------------------------------------ */

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "captions-state") {
        capState = msg.state || null;
        render();
      }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      let changed = false;
      if (changes[C.STATE_KEY]) {
        capState = changes[C.STATE_KEY].newValue || null;
        changed = true;
      }
      if (changes[C.META_KEY]) {
        metaSummary = C.summaryFromMeta(changes[C.META_KEY].newValue) || { count: 0, arabic: 0, ignored: 0, chunks: 0 };
        changed = true;
      }
      if (changed) render();
    });
  } catch { /* outside extension context */ }

  if (P?.onContext) {
    P.onContext(() => render());
  }

  loadStored();
})();
