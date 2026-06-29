# Ad Slot Auditor

A Chrome extension that reproduces the manual workflow: paste a list of URLs,
click **Run audit**, and it drives a browser window through every URL in a
desktop and a mobile size, reads the Google Publisher Tag (GPT) ad slots on each
page, and downloads a CSV.

For every slot it records: **page, URL, viewport, div ID, ID-or-Class, sizes,
container classes, GPT ad-unit path, source, notes.**

## Install (Load unpacked)

1. Unzip this folder somewhere permanent.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top-right).
4. Click **Load unpacked** and select the `ad-slot-auditor` folder.
5. Pin the extension and click its icon to open the popup.

## Use

1. Paste URLs into the box, one per line.
2. Choose viewports (Desktop 1440×900, Mobile 414×896) and the per-page wait.
3. Click **Run audit**. A separate window opens and walks the list.
4. When it finishes, the CSV downloads automatically. You can reopen the popup
   any time to watch progress or download the file again.

The audit runs in the background, so you can close the popup while it works.

## How it reads the slots

The extractor is injected into each page's **MAIN world** (via
`chrome.scripting.executeScript({ world: "MAIN" })`), which is what lets it see
the page's own `googletag` object. On each page it waits for GPT to be ready,
scrolls to the bottom to trigger lazy slots, then reads
`googletag.pubads().getSlots()` for each slot's element ID, sizes, and ad-unit
path. GPT slots are always addressed **by div ID**, so `ID or Class?` is `ID`
for them; the container's CSS classes are captured separately.

## Notes & limits

- **Sites where GPT never loads** (e.g. some live-timing apps): the extractor
  falls back to scanning the DOM for ad containers and reports their IDs and
  classes, inferring the size from the ID where possible (`ad_300x250_flex_1`
  → 300×250). Those rows are marked `source = dom`. Live GPT sizes / ad-unit
  paths aren't available in that case.
- **Mobile width.** By default the mobile pass resizes the window to 414 px
  wide. On macOS, Chrome clamps windows to ~500 px minimum — still below typical
  mobile breakpoints, so mobile slots load, but it is not a pixel-true phone.
- **Accurate mobile emulation (optional toggle).** Tick *Accurate mobile
  emulation* to run the mobile pass through the `chrome.debugger` API instead:
  it applies real device metrics (412×915 @2.625x), touch emulation, and an
  Android Chrome user-agent with matching client hints, so `window.innerWidth`
  and any user-agent / width branching behave like a real phone. Chrome shows a
  "Ad Slot Auditor started debugging this browser" banner on the audit window
  while it runs; the extension detaches automatically when the pass finishes,
  on Stop, and when the window closes. If it can't attach (e.g. DevTools is
  already open on the tab), it logs a warning and falls back to window resize.
  This is why the extension requests the **debugger** permission — Chrome will
  warn about "Access the page debugger backend" at install time.
- **Hard refresh.** With *Hard refresh each page* on (default), every page is
  loaded and then reloaded with the cache bypassed before the slots are read, so
  the ad stack initialises fresh each time. This adds one extra load per page;
  untick it for a faster, cache-allowed run.
- **Frozen / heavy pages.** Each page has a hard timeout; if a page hangs, the
  run logs an error row and moves on instead of stalling.
- The extension needs broad host access (`http/https`) to navigate to arbitrary
  URLs and inject the reader.

## Files

- `manifest.json` — MV3 manifest and permissions
- `popup.html` / `popup.css` / `popup.js` — the popup UI and controller
- `background.js` — service worker: navigation loop, extractor, CSV builder
