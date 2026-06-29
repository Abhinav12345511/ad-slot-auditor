const $ = (id) => document.getElementById(id);

const els = {
  urls: $("urls"),
  vpDesktop: $("vp-desktop"),
  vpMobile: $("vp-mobile"),
  accurateMobile: $("accurate-mobile"),
  wait: $("wait"),
  waitOut: $("wait-out"),
  closeWindow: $("close-window"),
  hardRefresh: $("hard-refresh"),
  run: $("run"),
  stop: $("stop"),
  status: $("status"),
  bar: $("bar"),
  count: $("count"),
  phase: $("phase"),
  log: $("log"),
  download: $("download"),
  clearUrls: $("clear-urls"),
};

// Restore saved inputs
chrome.storage.local.get(["urls", "opts"], ({ urls, opts }) => {
  if (urls) els.urls.value = urls;
  if (opts) {
    els.vpDesktop.checked = opts.desktop ?? true;
    els.vpMobile.checked = opts.mobile ?? true;
    els.wait.value = opts.waitSec ?? 15;
    els.closeWindow.checked = opts.closeWindow ?? true;
    els.hardRefresh.checked = opts.hardRefresh ?? true;
    els.accurateMobile.checked = opts.accurateMobile ?? false;
  }
  els.waitOut.textContent = els.wait.value + "s";
  syncAccurate();
});

function syncAccurate() {
  els.accurateMobile.disabled = !els.vpMobile.checked;
}
els.vpMobile.addEventListener("change", syncAccurate);

els.wait.addEventListener("input", () => {
  els.waitOut.textContent = els.wait.value + "s";
});

function renderLog(lines) {
  els.log.innerHTML = (lines || [])
    .map((l) => `<span class="${l.kind || "dim"}">${escapeHtml(l.text)}</span>`)
    .join("\n");
  els.log.scrollTop = els.log.scrollHeight;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

function applyState(st) {
  if (!st) return;
  els.status.hidden = false;
  els.bar.style.width = (st.total ? Math.round((st.done / st.total) * 100) : 0) + "%";
  els.count.textContent = `${st.done} / ${st.total}`;
  els.phase.textContent = st.phase || "";
  renderLog(st.log);
  const running = st.running;
  els.run.disabled = running;
  els.run.textContent = running ? "Running\u2026" : "Run audit";
  els.stop.hidden = !running;
  els.download.hidden = !(st.csv && !running);
}

// Load any in-progress / finished state when popup opens
chrome.storage.session.get("state", ({ state }) => applyState(state));

// Live updates while popup is open
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "STATE") applyState(msg.state);
});

function normalizeUrl(u) {
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith("//")) return "https:" + u;
  return "https://" + u;
}

els.run.addEventListener("click", () => {
  const urls = els.urls.value
    .split("\n")
    .map((u) => u.trim())
    .filter(Boolean)
    .map(normalizeUrl);

  if (!urls.length) {
    els.status.hidden = false;
    renderLog([{ kind: "err", text: "Add at least one URL, one per line." }]);
    return;
  }
  if (!els.vpDesktop.checked && !els.vpMobile.checked) {
    els.status.hidden = false;
    renderLog([{ kind: "err", text: "Pick at least one viewport." }]);
    return;
  }

  const opts = {
    desktop: els.vpDesktop.checked,
    mobile: els.vpMobile.checked,
    waitSec: Number(els.wait.value),
    closeWindow: els.closeWindow.checked,
    hardRefresh: els.hardRefresh.checked,
    accurateMobile: els.accurateMobile.checked && els.vpMobile.checked,
  };
  chrome.storage.local.set({ urls: els.urls.value, opts });

  els.status.hidden = false;
  renderLog([{ kind: "dim", text: "Starting\u2026" }]);
  chrome.runtime.sendMessage({ type: "START", urls, opts });
});

els.clearUrls.addEventListener("click", () => {
  els.urls.value = "";
  chrome.storage.local.remove("urls");
  els.urls.focus();
});

els.stop.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "STOP" });
});

els.download.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "DOWNLOAD" });
});
