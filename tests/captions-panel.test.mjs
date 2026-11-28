import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync, existsSync } from "node:fs";
import captions from "../captions.js";

const panelCode = readFileSync(new URL("../captions-panel.js", import.meta.url), "utf8");

test("manifest.json and popup.html reference existing, syntactically valid scripts and matching panel IDs", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const xContent = manifest.content_scripts.find(
    (entry) => entry.world !== "MAIN" && entry.matches.includes("https://x.com/*"),
  );
  assert.ok(xContent.js.includes("captions.js"), "manifest includes captions.js");
  assert.ok(xContent.js.includes("captions-engine.js"), "manifest includes captions-engine.js");
  assert.ok(xContent.js.indexOf("captions.js") < xContent.js.indexOf("captions-engine.js"));

  for (const cs of manifest.content_scripts) {
    for (const file of cs.js) {
      const fullUrl = new URL(`../${file}`, import.meta.url);
      assert.equal(existsSync(fullUrl), true, `${file} exists`);
      new vm.Script(readFileSync(fullUrl, "utf8"), { filename: file });
    }
  }

  const popupHtml = readFileSync(new URL("../popup.html", import.meta.url), "utf8");
  for (const match of popupHtml.matchAll(/<script\s+src="([^"]+)"/g)) {
    const file = match[1];
    const fullUrl = new URL(`../${file}`, import.meta.url);
    assert.equal(existsSync(fullUrl), true, `popup script ${file} exists`);
    new vm.Script(readFileSync(fullUrl, "utf8"), { filename: file });
  }

  for (const requiredId of [
    "tabCaptions",
    "captionsDot",
    "panelCaptions",
    "capStatusCard",
    "capStatusLabel",
    "capStatusDetail",
    "capProgressHost",
    "capValid",
    "capArabic",
    "capIgnored",
    "capPages",
    "capHint",
    "capControls",
    "capStartBtn",
    "capStartIcon",
    "capStartLabel",
    "capPauseBtn",
    "capStopBtn",
    "capExportBothBtn",
    "capExportAllBtn",
    "capExportArabicBtn",
    "capResetBtn",
  ]) {
    assert.match(popupHtml, new RegExp(`id="${requiredId}"`), `popup.html has #${requiredId}`);
  }
});

test("captions-panel drives start/pause/stop, exports ALL + ARABIC UTF-8 TXT files, and resets behind confirmation", async () => {
  const elements = new Map();
  function makeEl(id) {
    const listeners = new Map();
    const classes = new Set();
    const attrs = new Map();
    return {
      id,
      hidden: false,
      disabled: false,
      textContent: "",
      innerHTML: "",
      style: {},
      dataset: {},
      classList: {
        toggle(cls, force) {
          if (force) classes.add(cls);
          else classes.delete(cls);
        },
        contains: (cls) => classes.has(cls),
      },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async click() {
        for (const fn of listeners.get("click") || []) await fn();
      },
    };
  }

  for (const id of [
    "#captionsDot", "#capStatusCard", "#capStatusLabel", "#capStatusDetail",
    "#capProgressHost", "#capValid", "#capArabic", "#capIgnored", "#capPages",
    "#capHint", "#capControls", "#capStartBtn", "#capStartIcon", "#capStartLabel",
    "#capPauseBtn", "#capStopBtn", "#capExportBothBtn", "#capExportBothLabel",
    "#capExportAllBtn", "#capExportAllLabel", "#capExportArabicBtn", "#capExportArabicLabel",
    "#capResetBtn",
  ]) {
    elements.set(id, makeEl(id));
  }

  const values = {};
  const storageListeners = [];
  const downloads = [];
  const commands = [];
  let lastDialog = null;
  let dotState = "";

  const emit = (key, value) => {
    const oldValue = values[key];
    if (value === undefined) delete values[key];
    else values[key] = structuredClone(value);
    for (const fn of storageListeners) fn({ [key]: { oldValue, newValue: values[key] } }, "local");
  };

  const storage = {
    async get(keys) {
      if (typeof keys === "string") return keys in values ? { [keys]: structuredClone(values[keys]) } : {};
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, structuredClone(values[k])]));
      return {
        ...keys,
        ...Object.fromEntries(
          Object.keys(keys || values)
            .filter((k) => k in values)
            .map((k) => [k, structuredClone(values[k])]),
        ),
      };
    },
    async set(patch) { for (const [k, v] of Object.entries(patch)) emit(k, v); },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) emit(k, undefined); },
  };

  const fastCaptions = {
    ...captions,
    CONFIG: { ...captions.CONFIG, DOWNLOAD_THROTTLE_MS: 1 },
  };

  const window = {
    XPanel: {
      log() {},
      snackbar: { show() {} },
      setTabSignal(_dot, state) { dotState = state; },
      setStat(slot, val) { slot.textContent = String(val); },
      getContext: () => ({ onBookmarks: true }),
      onContext() {},
      async download(filename, content, mime, opts) {
        downloads.push({ filename, content, mime, opts });
      },
      confirmDialog(cfg) { lastDialog = cfg; },
    },
  };

  const context = vm.createContext({
    window,
    document: { querySelector: (sel) => elements.get(sel) || null },
    chrome: {
      storage: { local: storage, onChanged: { addListener: (fn) => storageListeners.push(fn) } },
      runtime: { onMessage: { addListener() {} } },
      tabs: {
        query: async () => [{ id: 12, url: "https://x.com/i/history" }],
        async sendMessage(_tabId, msg) {
          commands.push(msg.type);
          if (msg.type === "captions-start") {
            await fastCaptions.createStore(storage).writeAll([
              { tweet_id: "1", text: "Clean exported English caption text", lang: "en", arabic: false },
              { tweet_id: "2", text: "سبحان الله وبحمده سبحان الله العظيم", lang: "ar", arabic: true },
            ], { ignored: 3 });
            emit(captions.STATE_KEY, {
              status: "running",
              updatedAt: new Date().toISOString(),
              stats: { valid: 2, arabic: 1, ignored: 3, pages: 2, upgraded: 1, warnings: 0 },
            });
          } else if (msg.type === "captions-pause") {
            emit(captions.STATE_KEY, {
              status: "paused",
              updatedAt: new Date().toISOString(),
              stats: { valid: 2, arabic: 1, ignored: 3, pages: 2 },
            });
          } else if (msg.type === "captions-stop") {
            emit(captions.STATE_KEY, {
              status: "stopped_by_user",
              lastStopReason: "stopped-by-user",
              updatedAt: new Date().toISOString(),
              stats: { valid: 2, arabic: 1, ignored: 3, pages: 2 },
            });
          }
          return { ok: true };
        },
      },
    },
    XCaptions: fastCaptions,
    setTimeout,
    clearTimeout,
    Date,
  });
  context.globalThis = context;

  vm.runInContext(panelCode, context);
  await new Promise((r) => setTimeout(r, 10));

  await elements.get("#capStartBtn").click();
  assert.equal(dotState, "running");
  assert.equal(elements.get("#capValid").textContent, "2");
  assert.equal(elements.get("#capArabic").textContent, "1");
  assert.equal(elements.get("#capIgnored").textContent, "3");
  assert.equal(elements.get("#capStartBtn").hidden, true);

  await elements.get("#capPauseBtn").click();
  assert.equal(dotState, "paused");
  assert.equal(elements.get("#capStartLabel").textContent, "Resume extraction");

  await elements.get("#capStopBtn").click();
  assert.equal(dotState, "");

  // Export Both downloads ALL + ARABIC with UTF-8 BOM and saveAs: false
  await elements.get("#capExportBothBtn").click();
  assert.equal(downloads.length, 2);
  assert.match(downloads[0].filename, /^X_Bookmarks_ALL_\d{4}-\d{2}-\d{2}_2\.txt$/);
  assert.match(downloads[1].filename, /^X_Bookmarks_ARABIC_\d{4}-\d{2}-\d{2}_1\.txt$/);
  assert.equal(downloads[0].mime, "text/plain");
  assert.equal(downloads[0].opts.saveAs, false);
  assert.equal(downloads[0].content.startsWith("\uFEFF"), true);

  // Reset requires confirmation, then clears storage
  await elements.get("#capResetBtn").click();
  assert.ok(lastDialog, "opens confirmation dialog before clearing");
  await lastDialog.onConfirm();
  assert.equal(captions.META_KEY in values, false);
  assert.equal(elements.get("#capValid").textContent, "0");
  assert.deepEqual(commands, ["captions-start", "captions-pause", "captions-stop", "captions-reset"]);
});
