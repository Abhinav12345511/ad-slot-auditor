// ---------- State ----------
let state = null;
let cancel = false;

// Keep the MV3 service worker alive while an audit is running.
// Chrome terminates idle service workers after ~30 s; the alarm fires
// every 20 s so there is always recent activity and the worker stays up.
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === "keepAlive") { /* no-op heartbeat */ } });
function startKeepAlive() { chrome.alarms.create("keepAlive", { periodInMinutes: 1 / 3 }); }
function stopKeepAlive()  { chrome.alarms.clear("keepAlive"); }

const VIEWPORTS = {
  desktop: { w: 1440, h: 900 },
  mobile: { w: 414, h: 896 },
};

// Profile used for accurate mobile emulation (Android Chrome on a Pixel 7).
const MOBILE_DEVICE = {
  w: 412,
  h: 915,
  dsf: 2.625,
  ua: "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  uaMeta: {
    brands: [
      { brand: "Chromium", version: "124" },
      { brand: "Google Chrome", version: "124" },
      { brand: "Not-A.Brand", version: "99" },
    ],
    fullVersion: "124.0.0.0",
    platform: "Android",
    platformVersion: "13.0.0",
    architecture: "",
    model: "Pixel 7",
    mobile: true,
  },
};

const DBG_VERSION = "1.3";
let attachedTab = null;

chrome.debugger.onDetach.addListener((src) => {
  if (attachedTab && src.tabId === attachedTab) attachedTab = null;
});

function dbgSend(target, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(target, method, params || {}, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(res);
    });
  });
}

function dbgAttach(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, DBG_VERSION, () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve();
    });
  });
}

function dbgDetach(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); });
  });
}

async function enableMobileEmulation(tabId) {
  await dbgAttach(tabId);
  attachedTab = tabId;
  const d = MOBILE_DEVICE;
  await dbgSend({ tabId }, "Emulation.setDeviceMetricsOverride", {
    width: d.w, height: d.h, deviceScaleFactor: d.dsf, mobile: true,
    screenWidth: d.w, screenHeight: d.h, positionX: 0, positionY: 0,
  });
  try { await dbgSend({ tabId }, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }); } catch {}
  try { await dbgSend({ tabId }, "Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" }); } catch {}
  await dbgSend({ tabId }, "Emulation.setUserAgentOverride", { userAgent: d.ua, userAgentMetadata: d.uaMeta });
}

async function disableMobileEmulation(tabId) {
  try { await dbgSend({ tabId }, "Emulation.clearDeviceMetricsOverride", {}); } catch {}
  await dbgDetach(tabId);
  if (attachedTab === tabId) attachedTab = null;
}

function freshState(total) {
  return { running: true, total, done: 0, phase: "", log: [], rows: [], csv: "", filename: "" };
}

function log(text, kind = "dim") {
  if (!state) return;
  state.log.push({ text, kind });
  if (state.log.length > 400) state.log.shift();
}

async function push() {
  await chrome.storage.session.set({ state });
  // Best-effort live update to the popup (ignored if popup is closed)
  chrome.runtime.sendMessage({ type: "STATE", state }).catch(() => {});
}

// ---------- Messaging ----------
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "START") {
    runJob(msg.urls, msg.opts);
  } else if (msg.type === "STOP") {
    cancel = true;
    if (state) { state.phase = "Stopping\u2026"; log("Stop requested.", "warn"); push(); }
  } else if (msg.type === "DOWNLOAD") {
    if (state && state.csv) triggerDownload(state.csv, state.filename);
  }
});

// ---------- Injected extractor (runs in the PAGE's MAIN world) ----------
// Self-contained: cannot reference anything outside its own body.
async function extractAdSlots(maxWaitMs) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const gptReady = () =>
    !!(window.googletag &&
       typeof googletag.pubads === "function" &&
       googletag.apiReady &&
       googletag.pubads().getSlots);
  try {
    const t0 = Date.now();
    while (Date.now() - t0 < maxWaitMs) {
      if (gptReady() && googletag.pubads().getSlots().length) break;
      await sleep(400);
    }
    // Scroll to trigger lazy-defined slots, then return to top.
    const H = document.body ? document.body.scrollHeight : 0;
    for (let y = 0; y <= H; y += 800) { window.scrollTo(0, y); await sleep(160); }
    await sleep(1200);
    window.scrollTo(0, 0);
    await sleep(300);

    let slots = [];
    let source = "none";

    if (gptReady()) {
      try {
        const s = googletag.pubads().getSlots();
        if (s.length) {
          source = "gpt";
          slots = s.map((x) => {
            const id = x.getSlotElementId();
            const el = document.getElementById(id);
            const sizes = (x.getSizes() || []).map((z) =>
              z && z.getWidth ? z.getWidth() + "x" + z.getHeight() : String(z)
            );
            return { id, sizes, unit: x.getAdUnitPath(), classes: el ? String(el.className) : "", note: "" };
          });
        }
      } catch (e) { /* fall through to DOM */ }
    }

    if (!slots.length) {
      // Fallback: find likely ad containers in the DOM (covers sites whose
      // GPT library does not initialise during automation).
      source = "dom";
      const sel = [
        '[id^="div-gpt"]', '[id*="gpt-ad"]', '[data-google-query-id]',
        '.adslot-container', '[class*="ad-slot"]', '[class*="adslot"]',
        '[id^="ad_"]', '[id$="_atf"]', '[id$="_btf"]',
        '[id*="leaderboard"]', '[id*="rectangle"]', 'ins.adsbygoogle'
      ].join(",");
      const seen = new Set();
      slots = [...document.querySelectorAll(sel)].map((e) => {
        const sizeFromId = (e.id || "").match(/(\d{2,4})x(\d{2,4})/);
        return {
          id: e.id || "(no-id)",
          sizes: sizeFromId ? [sizeFromId[1] + "x" + sizeFromId[2]] : [],
          unit: "",
          classes: String(e.className || ""),
          note: "from DOM (GPT not initialised); size inferred from id where present",
        };
      }).filter((r) => {
        const key = r.id + "|" + r.classes;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    return { ok: true, innerWidth: window.innerWidth, source, slots };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

// ---------- Helpers ----------
function navigateAndWait(tabId, url, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(ok);
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(true); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }).catch(() => finish(false));
  });
}

function reloadAndWait(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(ok);
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(true); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    // bypassCache = true => hard refresh (re-fetch everything, ignore cache)
    chrome.tabs.reload(tabId, { bypassCache: true }).catch(() => finish(false));
  });
}

// Point the tab at the URL, then hard-refresh it (cache bypassed) so the page
// and its ad stack load completely fresh before we record anything.
async function hardLoad(tabId, url, timeoutMs) {
  const navOk = await navigateAndWait(tabId, url, timeoutMs);
  // small gap so the reload targets the committed URL, not the prior page
  await new Promise((r) => setTimeout(r, 250));
  const reloadOk = await reloadAndWait(tabId, timeoutMs);
  return navOk || reloadOk;
}

async function extractWithTimeout(tabId, maxWaitMs, hardTimeoutMs) {
  const inject = chrome.scripting
    .executeScript({ target: { tabId }, world: "MAIN", func: extractAdSlots, args: [maxWaitMs] })
    .then((res) => (res && res[0] ? res[0].result : { ok: false, error: "no result" }))
    .catch((e) => ({ ok: false, error: String(e && e.message ? e.message : e) }));
  const timeout = new Promise((res) =>
    setTimeout(() => res({ ok: false, error: "timed out (page may be frozen or blocking)" }), hardTimeoutMs)
  );
  return Promise.race([inject, timeout]);
}

function shortUrl(u) {
  try { const x = new URL(u); return x.host + x.pathname; } catch { return u; }
}

// ---------- Main job ----------
async function runJob(urls, opts) {
  cancel = false;
  startKeepAlive();
  const passes = [];
  if (opts.desktop) passes.push("desktop");
  if (opts.mobile) passes.push("mobile");

  state = freshState(urls.length * passes.length);
  state.phase = "Opening audit window\u2026";
  await push();

  const maxWaitMs = Math.max(3, Number(opts.waitSec) || 15) * 1000;
  const loadTimeoutMs = maxWaitMs + 8000;
  const hardTimeoutMs = maxWaitMs + 15000;

  let win, tabId;
  try {
    win = await chrome.windows.create({ url: "about:blank", focused: true, width: VIEWPORTS.desktop.w, height: VIEWPORTS.desktop.h });
    tabId = win.tabs[0].id;
  } catch (e) {
    log("Could not open a window: " + e, "err");
    state.running = false; state.phase = "Failed"; await push(); return;
  }

  for (const pass of passes) {
    if (cancel) break;
    const accurate = pass === "mobile" && opts.accurateMobile;
    let emulationOn = false;

    if (accurate) {
      try {
        await enableMobileEmulation(tabId);
        emulationOn = true;
        log(`\u2014 mobile pass (emulated ${MOBILE_DEVICE.w}\u00d7${MOBILE_DEVICE.h} @${MOBILE_DEVICE.dsf}x, mobile UA) \u2014`, "dim");
      } catch (e) {
        log("Accurate emulation unavailable (" + e.message + "); falling back to window resize.", "warn");
      }
    }
    if (!emulationOn) {
      const vp = VIEWPORTS[pass];
      try { await chrome.windows.update(win.id, { width: vp.w, height: vp.h }); } catch {}
      log(`\u2014 ${pass} pass (${vp.w}\u00d7${vp.h}) \u2014`, "dim");
    }
    state.phase = `${pass[0].toUpperCase() + pass.slice(1)} pass`;
    await push();
    // settle after resize / emulation
    await new Promise((r) => setTimeout(r, 500));

    for (const url of urls) {
      if (cancel) break;
      const label = shortUrl(url);
      const ok = opts.hardRefresh
        ? await hardLoad(tabId, url, loadTimeoutMs)
        : await navigateAndWait(tabId, url, loadTimeoutMs);
      let result;
      if (!ok) {
        result = { ok: false, error: "page did not finish loading" };
      } else {
        result = await extractWithTimeout(tabId, maxWaitMs, hardTimeoutMs);
      }

      if (result && result.ok) {
        const vw = result.innerWidth;
        for (const s of result.slots) {
          const hasId = s.id && s.id !== "(no-id)";
          state.rows.push({
            page: label, url, viewport: pass, viewport_px: vw,
            div_id: hasId ? s.id : "", id_or_class: hasId ? "ID" : "Class",
            sizes: (s.sizes || []).join(";"),
            classes: s.classes || "",
            ad_unit: s.unit || "",
            source: result.source,
            notes: s.note || "",
          });
        }
        const n = result.slots.length;
        const kind = result.source === "gpt" ? "ok" : "warn";
        log(`${pass} \u00b7 ${label} \u2192 ${n} slot${n === 1 ? "" : "s"} (${result.source})`, kind);
      } else {
        state.rows.push({
          page: label, url, viewport: pass, viewport_px: "",
          div_id: "", id_or_class: "", sizes: "", classes: "", ad_unit: "",
          source: "error", notes: (result && result.error) || "unknown error",
        });
        log(`${pass} \u00b7 ${label} \u2192 ${(result && result.error) || "error"}`, "err");
      }

      state.done += 1;
      await push();
    }

    if (emulationOn) {
      await disableMobileEmulation(tabId);
    }
  }

  // Build + download CSV
  state.csv = buildCsv(state.rows);
  state.filename = "ad_slot_audit_" + stamp() + ".csv";
  if (state.rows.length) {
    triggerDownload(state.csv, state.filename);
    log(`Done. ${state.rows.length} rows \u2192 ${state.filename}`, "ok");
  } else {
    log("Finished with no rows.", "warn");
  }

  if (attachedTab) { try { await disableMobileEmulation(attachedTab); } catch {} }
  if (opts.closeWindow) { try { await chrome.windows.remove(win.id); } catch {} }

  stopKeepAlive();
  state.running = false;
  state.phase = cancel ? "Stopped" : "Done";
  await push();
}

// ---------- CSV ----------
function buildCsv(rows) {
  const cols = ["page", "url", "viewport", "viewport_px", "div_id", "id_or_class", "sizes", "classes", "ad_unit", "source", "notes"];
  const header = ["Page", "URL", "Viewport", "Viewport width (px)", "Div ID", "ID or Class?", "Sizes", "Container classes", "GPT ad-unit path", "Source", "Notes"];
  const esc = (v) => {
    const s = String(v == null ? "" : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [header.map(esc).join(",")];
  for (const r of rows) lines.push(cols.map((c) => esc(r[c])).join(","));
  return lines.join("\r\n");
}

function triggerDownload(csv, filename) {
  const url = "data:text/csv;charset=utf-8," + encodeURIComponent(csv);
  chrome.downloads.download({ url, filename, saveAs: false }).catch((e) => {
    log("Download failed: " + e, "err");
  });
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "_" + p(d.getHours()) + p(d.getMinutes());
}
