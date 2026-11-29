// Apex Download Manager - capture service worker.
//
// Strategy: cancel the browser's download IMMEDIATELY, then hand the URL to
// Apex. On Chromium the cancel happens during filename determination
// (onDeterminingFilename), which runs before the Save As dialog - so the
// browser's download UI never appears at all. If Apex turns out to be
// unreachable or rejects the URL, the download is restarted in the browser
// so nothing is ever lost.
// While capture is active we also disable the browser's download bubble via
// downloads.setUiOptions (re-enabled whenever a download is handed back).
//
// Startup: downloads interrupted by a browser/OS shutdown are auto-resumed by
// Chromium at the next launch - typically before Apex is running. Left alone,
// each of those resumes re-enters capture, fails to reach Apex, and gets
// restarted in the browser, popping a Save As dialog with no user action at
// every boot. Two defenses: a startup sweep erases leftover entries for URLs
// Apex already owns, and a restored (old-startTime) download is never sent to
// Apex as a new one: a leftover Apex owns is erased, anything else is left to
// finish in the browser.

const DEFAULTS = { enabled: true, port: 43666, token: "", hideShelf: true };

// Cached so onCreated can decide without an async storage read on every event.
let config = { ...DEFAULTS };
const configReady = migrateFromSync().then(
  () =>
    new Promise((resolve) =>
      chrome.storage.local.get(DEFAULTS, (cfg) => {
        config = cfg;
        applyShelf();
        resolve();
      })
    )
);

// Settings used to live in storage.sync, which copies the pairing token to
// the browser account and every other machine signed into it. Move them to
// storage.local once, then clear the synced copy.
async function migrateFromSync() {
  try {
    const keys = Object.keys(DEFAULTS);
    const old = await chrome.storage.sync.get(keys);
    if (!Object.keys(old).length) return;
    const local = await chrome.storage.local.get(keys);
    const carry = {};
    for (const k of keys) if (k in old && !(k in local)) carry[k] = old[k];
    await chrome.storage.local.set(carry);
    await chrome.storage.sync.remove(keys);
  } catch {
    // Sync storage unavailable: nothing to migrate.
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  // storage.local also holds the captured-URL ledger; only settings matter here.
  for (const [key, change] of Object.entries(changes)) {
    if (key in DEFAULTS) config[key] = change.newValue;
  }
  applyShelf();
});

// Hide the browser's download bubble/shelf while capture is on. Global to the
// profile, so it is re-enabled the moment capture is off or unconfigured.
function applyShelf() {
  if (!chrome.downloads.setUiOptions) return; // older browser: leave UI alone
  const hide = config.enabled && config.hideShelf && !!config.token;
  chrome.downloads
    .setUiOptions({ enabled: !hide })
    .catch(() => {});
}

async function apexFetch(path, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    return await fetch(`http://127.0.0.1:${config.port}${path}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        "x-apex-token": config.token,
        ...(options.headers || {}),
      },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function sendToApex(url, fileName, referrer) {
  const res = await apexFetch("/add", {
    method: "POST",
    body: JSON.stringify({
      url,
      fileName: fileName || null,
      headers: await collectHeaders(url, referrer),
    }),
  });
  if (!res.ok) {
    const err = new Error(`apex responded ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// A 401 means Apex is running but our token is stale (e.g. the user clicked
// Regenerate in Apex Settings after pairing). Unlike "unreachable", retrying
// won't help - tell the user to re-pair, at most once per throttle window so
// a burst of captures doesn't stack toasts. In-memory is fine: a service-
// worker restart re-arming the notice just means one extra toast.
const BAD_TOKEN_NOTICE_MS = 5 * 60 * 1000;
let lastBadTokenNotice = 0;

function notifyBadToken() {
  const now = Date.now();
  if (now - lastBadTokenNotice < BAD_TOKEN_NOTICE_MS) return;
  lastBadTokenNotice = now;
  chrome.notifications.create({
    type: "basic",
    iconUrl: "icons/128.png",
    title: "Apex Download Manager",
    message:
      "Apex rejected the pairing token. It was probably regenerated; open the extension popup and pair again.",
  });
}

// Browser context Apex needs to fetch URLs behind a login: the site's
// cookies (incl. HttpOnly - that's why the cookies permission exists),
// the page that linked the file, and the browser's user-agent so the
// server sees the same client that held the session.
async function collectHeaders(url, referrer) {
  const headers = { "user-agent": navigator.userAgent };
  if (referrer && /^https?:\/\//i.test(referrer)) headers.referer = referrer;
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (cookies.length) {
      headers.cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    }
  } catch {
    // cookies permission unavailable: still send referer + UA
  }
  return headers;
}

function basename(path) {
  if (!path) return null;
  const clean = path.replace(/\\/g, "/");
  const last = clean.substring(clean.lastIndexOf("/") + 1);
  return last || null;
}

// Downloads we cancelled ourselves. suggest() on one of these is reported
// through runtime.lastError ("Invalid downloadId"), which no try/catch can
// silence, so the filename handler skips them instead.
const cancelledByUs = new Set();

function cancelAndErase(id) {
  cancelledByUs.add(id);
  chrome.downloads.cancel(id, () => {
    void chrome.runtime.lastError;
    chrome.downloads.erase({ id }, () => void chrome.runtime.lastError);
  });
}

// --- Captured-download records (persisted) ------------------------------

// URLs successfully handed to Apex, kept in storage.local so they survive
// service-worker restarts. The cancel+erase after a capture is fire-and-
// forget; if the browser exits before it lands, the download entry survives
// as shutdown-interrupted and Chromium auto-resumes it at the next launch.
// These records let the startup sweep recognize and erase such zombies.
const CAPTURED_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function rememberCaptured(url) {
  chrome.storage.local.get({ captured: {} }, ({ captured }) => {
    const now = Date.now();
    for (const [u, t] of Object.entries(captured)) {
      if (now - t > CAPTURED_TTL_MS) delete captured[u];
    }
    captured[url] = now;
    chrome.storage.local.set({ captured });
  });
}

// A hand-back means the browser owns this URL again; drop the record so the
// startup sweep can't kill a browser download the user is relying on.
function forgetCaptured(url) {
  chrome.storage.local.get({ captured: {} }, ({ captured }) => {
    if (!(url in captured)) return;
    delete captured[url];
    chrome.storage.local.set({ captured });
  });
}

chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.get({ captured: {} }, ({ captured }) => {
    const urls = new Set(Object.keys(captured));
    if (!urls.size) return;
    for (const state of ["in_progress", "interrupted"]) {
      chrome.downloads.search({ state }, (items) => {
        void chrome.runtime.lastError;
        for (const item of items || []) {
          if (urls.has(item.finalUrl || item.url) || urls.has(item.url)) {
            cancelAndErase(item.id);
          }
        }
      });
    }
  });
});

// --- Intercept browser downloads ---------------------------------------

// URLs we handed back to the browser after Apex failed; their onCreated
// event must pass through untouched or we'd loop cancel/restart forever.
const handedBack = new Set();

// Absorb only the double-fire of a single click (some pages emit two
// download events for one click). Anything slower goes straight to Apex,
// which owns dedup: a repeat while the prompt is up refreshes that prompt, an
// actively-downloading duplicate is acknowledged silently, and an
// already-completed one re-prompts with a "download again?" warning. Longer
// windows here made second clicks feel dead - the prompt must be instant.
const RESEND_WINDOW_MS = 1_500;
const recentSends = new Map(); // key -> ms of last attempt

function isDuplicateSend(url, fileName) {
  const key = `${url.split(/[?#]/)[0]}|${(fileName || "").toLowerCase()}`;
  const now = Date.now();
  for (const [k, t] of recentSends) {
    if (now - t > RESEND_WINDOW_MS) recentSends.delete(k);
  }
  const dup = recentSends.has(key);
  recentSends.set(key, now);
  return dup;
}

// When this browser session began: stamped by the first service-worker boot
// of the session (storage.session is wiped when the browser closes, so later
// worker restarts keep the first stamp). A download that started before it
// was revived from an earlier session, however quickly the browser was
// reopened. Stamped here rather than in onStartup, which can fire after the
// revived download's own event.
const sessionStartReady = (async () => {
  if (!chrome.storage.session) return null;
  try {
    const { sessionStart } = await chrome.storage.session.get("sessionStart");
    if (sessionStart) return sessionStart;
    const now = Date.now();
    await chrome.storage.session.set({ sessionStart: now });
    return now;
  } catch {
    return null;
  }
})();

// A click can wake the worker a moment after its download was created, so
// only a start clearly before the session counts as revived.
const SESSION_START_SLACK_MS = 2_000;

// Fallback when storage.session is unavailable: a download whose startTime is
// this far in the past was not started by a click just now.
const RESTORED_AGE_MS = 60_000;

async function isRevived(item) {
  const started = item.startTime ? Date.parse(item.startTime) : NaN;
  if (Number.isNaN(started)) return false;
  const sessionStart = await sessionStartReady;
  if (sessionStart) return started < sessionStart - SESSION_START_SLACK_MS;
  return Date.now() - started > RESTORED_AGE_MS;
}

// How long after a browser session begins a reappearing capture still counts
// as revived rather than clicked. Long enough to cover a slow startup with
// several downloads being restored, short enough that a deliberate
// re-download a minute later still prompts.
const ZOMBIE_WINDOW_MS = 60_000;

/**
 * isRevived trusts the resumed download to report its original startTime.
 * Observed 2026-11-25: after a scheduled shutdown mid-session, Brave revived
 * a capture at the next launch with a startTime recent enough to read as a
 * fresh click, so the user was prompted to approve a link that had expired
 * overnight.
 *
 * Our own record does not depend on the browser's timestamp. A URL this
 * extension captured in an earlier session, arriving again in the first
 * moments of a new one, was revived by the browser: the cancel and erase
 * after that capture never landed before the browser closed.
 */
async function isZombieOfPreviousSession(url, rawUrl) {
  const sessionStart = await sessionStartReady;
  // Without storage.session there are no session boundaries to compare
  // against; isRevived's own age fallback is the only defence available.
  if (!sessionStart) return false;
  if (Date.now() - sessionStart > ZOMBIE_WINDOW_MS) return false;

  const { captured } = await chrome.storage.local.get({ captured: {} });
  const capturedAt = captured[url] ?? captured[rawUrl];
  return typeof capturedAt === "number" && capturedAt < sessionStart;
}

async function captureDownload(item) {
  await configReady;
  if (!config.enabled || !config.token) return;

  const url = item.finalUrl || item.url;
  if (!/^https?:\/\//i.test(url)) return; // leave blob:, data:, file: alone
  if (url.startsWith(`http://127.0.0.1:${config.port}`)) return;
  if (handedBack.delete(url)) return;

  // Revived from an earlier session by our own record, whatever startTime
  // says. Checked before isRevived because it catches the case isRevived
  // misses: a resumed download that reports a fresh start.
  if (await isZombieOfPreviousSession(url, item.url)) {
    cancelAndErase(item.id);
    return;
  }

  // A download the browser revived from an earlier session, not a click just
  // now: never prompt for it. If Apex already took it over, it is a leftover
  // whose erase didn't land before the browser closed (the startup sweep can
  // lose the race with this event), so erase it here. Otherwise it was the
  // browser's own download, and it finishes in the browser, untouched.
  if (await isRevived(item)) {
    const { captured } = await chrome.storage.local.get({ captured: {} });
    if (captured[url] || captured[item.url]) cancelAndErase(item.id);
    return;
  }

  // Take it away from the browser right away so its UI never settles in.
  cancelAndErase(item.id);

  // A retry of something we sent to Apex moments ago: already canceled
  // above (so the page's loop stays quiet), but don't prompt again.
  if (isDuplicateSend(url, basename(item.filename))) return;

  try {
    await sendToApex(url, basename(item.filename), item.referrer);
    rememberCaptured(url);
  } catch (e) {
    if (e && e.status === 401) notifyBadToken();
    // Apex unavailable - give the download back to the browser, with its UI
    // visible so the user can see it happening.
    forgetCaptured(url);
    handedBack.add(url);
    if (chrome.downloads.setUiOptions) {
      await chrome.downloads.setUiOptions({ enabled: true }).catch(() => {});
      setTimeout(applyShelf, 15000);
    }
    chrome.downloads.download({ url }, () => {
      if (chrome.runtime.lastError) handedBack.delete(url);
    });
  }
}

// Chromium: intercept during filename determination. This event fires BEFORE
// the "Ask where to save each file" dialog, and the browser holds that dialog
// until suggest() is called - so cancelling here means the Save As prompt
// never opens. Cancelling from onCreated is too late for users with that
// setting on: the native dialog is already up, and cancel() doesn't close it.
const seenByDeterminer = new Set();
if (chrome.downloads.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    seenByDeterminer.add(item.id);
    captureDownload(item)
      .catch(() => {})
      .finally(() => {
        // Releases the downloads we passed on; ours are already cancelled.
        if (cancelledByUs.delete(item.id)) return;
        try {
          suggest();
        } catch {
          // determination already over (download cancelled/erased)
        }
      });
    return true; // suggest() is called asynchronously
  });
}

// Fallback: Firefox has no onDeterminingFilename, and Chromium dispatches it
// to only one extension - if another extension owns it, ours never fires. So
// give the determiner a moment to claim the download, then handle it here.
chrome.downloads.onCreated.addListener((item) => {
  if (!chrome.downloads.onDeterminingFilename) {
    captureDownload(item);
    return;
  }
  setTimeout(() => {
    if (!seenByDeterminer.delete(item.id)) captureDownload(item);
  }, 500);
});

// --- Context menu -------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "apex-link",
    title: "Download with Apex",
    contexts: ["link"],
  });
  chrome.contextMenus.create({
    id: "apex-media",
    title: "Download media with Apex",
    contexts: ["image", "video", "audio"],
  });
  // #grab-begin
  chrome.contextMenus.create({
    id: "apex-grab-page",
    title: "Grab video on this page with Apex",
    contexts: ["page"],
  });
  // #grab-end
});

// #grab-begin
// The page site's cookies, structured (domain/path/expiry) so Apex can hand
// them to yt-dlp if the user opts in for a sign-in-gated video. They go to
// 127.0.0.1 only and Apex keeps them in memory, never on disk.
async function collectGrabCookies(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    return cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain || "",
      path: c.path || "/",
      secure: !!c.secure,
      expires: c.expirationDate ? Math.floor(c.expirationDate) : 0,
    }));
  } catch {
    // cookies permission unavailable: the grab still works, minus the
    // sign-in retry option in the app
    return [];
  }
}

// Stream sniffing. Many players build the stream URL in script and play it
// through MSE, so neither the page HTML nor video.src (a blob:) holds it,
// and the stream host often 403s without the player's Referer. Watching the
// tab's own requests is the only reliable way to see the manifest and the
// headers it was fetched with. Observe-only: nothing is blocked or changed,
// and nothing leaves the browser until the user picks "Grab video".
const MANIFEST_RE = /\.(m3u8|mpd)$/i;
const MAX_TAB_STREAMS = 10;
// tabId -> [{ url, referer }], oldest first. Mirrored to storage.session so
// a service worker restart between playback and the click doesn't lose it.
const tabStreams = new Map();
const streamsReady = chrome.storage.session
  .get("tabStreams")
  .then(({ tabStreams: saved }) => {
    for (const [id, list] of Object.entries(saved || {})) tabStreams.set(Number(id), list);
  })
  .catch(() => {});

function saveStreams() {
  chrome.storage.session
    .set({ tabStreams: Object.fromEntries(tabStreams) })
    .catch(() => {});
}

function headerValue(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : "";
}

async function onStreamRequest(details) {
  if (details.tabId < 0) return;
  let path;
  try {
    path = new URL(details.url).pathname;
  } catch {
    return;
  }
  if (!MANIFEST_RE.test(path)) return;
  await streamsReady;
  // The header itself when the browser shows it; otherwise the document that
  // made the request, which is what the browser sends as Referer by default.
  const referer =
    headerValue(details.requestHeaders, "referer") ||
    details.documentUrl ||
    details.initiator ||
    "";
  const list = (tabStreams.get(details.tabId) || []).filter((s) => s.url !== details.url);
  list.push({ url: details.url, referer });
  tabStreams.set(details.tabId, list.slice(-MAX_TAB_STREAMS));
  saveStreams();
}

{
  const filter = { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest", "media", "other"] };
  try {
    // Chromium hides Referer from webRequest unless "extraHeaders" is asked for.
    chrome.webRequest.onSendHeaders.addListener(onStreamRequest, filter, ["requestHeaders", "extraHeaders"]);
  } catch {
    // Firefox has no "extraHeaders" and shows Referer without it
    chrome.webRequest.onSendHeaders.addListener(onStreamRequest, filter, ["requestHeaders"]);
  }
}

// A new page in the tab means its old streams are stale.
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (!change.url) return;
  await streamsReady;
  if (tabStreams.delete(tabId)) saveStreams();
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await streamsReady;
  if (tabStreams.delete(tabId)) saveStreams();
});

// The stream to grab: an HLS master or DASH manifest is requested before
// its variant playlists, so the earliest one seen carries every quality.
async function streamForTab(tabId) {
  await streamsReady;
  const list = tabStreams.get(tabId);
  return list && list.length ? list[0] : null;
}

// Page-level grab: hand the page URL to Apex's yt-dlp grabber. The app opens
// its Grab Video dialog pre-filled; the user picks a quality there. When the
// tab has played a stream, that stream and the Referer it was fetched with
// go along, since the page URL alone fails on script-built players.
async function grabPage(url, tabId) {
  if (!url || !/^https?:\/\//i.test(url)) return;
  await configReady;
  const sniffed = tabId >= 0 ? await streamForTab(tabId) : null;
  const stream = sniffed && {
    url: sniffed.url,
    referer: sniffed.referer || url,
    userAgent: navigator.userAgent,
  };
  try {
    const res = await apexFetch("/grab", {
      method: "POST",
      body: JSON.stringify({ url, cookies: await collectGrabCookies(url), stream }),
    });
    if (res.status === 401) {
      notifyBadToken();
      return;
    }
    if (res.status === 404) {
      chrome.notifications.create({
        type: "basic",
        iconUrl: "icons/128.png",
        title: "Apex Download Manager",
        message: "Grabbing videos from a page needs Apex 1.0.8 or newer. Update the app.",
      });
      return;
    }
    if (!res.ok) throw new Error(`apex responded ${res.status}`);
  } catch {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icons/128.png",
      title: "Apex Download Manager",
      message: "Couldn't reach Apex. Is the app running?",
    });
  }
}
// #grab-end

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  // #grab-begin
  // A blob: video is an MSE player: the URL only exists inside this tab, so
  // grab the page (and its sniffed stream) instead of failing on the blob.
  if (
    info.menuItemId === "apex-grab-page" ||
    (info.menuItemId === "apex-media" && /^blob:/i.test(info.srcUrl || ""))
  ) {
    grabPage(info.pageUrl, tab ? tab.id : -1);
    return;
  }
  // #grab-end
  const url = info.menuItemId === "apex-link" ? info.linkUrl : info.srcUrl;
  if (!url) return;
  await configReady;
  try {
    await sendToApex(url, null, info.frameUrl || info.pageUrl);
  } catch (e) {
    if (e && e.status === 401) {
      notifyBadToken();
      return;
    }
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icons/128.png",
      title: "Apex Download Manager",
      message:
        "Couldn't reach Apex. Is the app running, and is the token in the extension popup correct?",
    });
  }
});

// --- Pairing ------------------------------------------------------------

// The popup asks; the request runs here. Clicking Apex's Allow dialog moves
// focus off the browser, which closes the popup and kills any fetch it owns,
// so a popup-side request saved nothing (Apex counted itself paired while the
// extension never stored the token). The worker outlives the popup. Progress
// goes to storage.session so a reopened popup can show where it got to.
const PAIR_TIMEOUT_MS = 120_000;
let pairing = false;

// A fresh worker has no pairing in flight, so a leftover "waiting" means the
// last one died mid-request; without this the popup's button stays disabled.
chrome.storage.session
  .get("pairing")
  .then(({ pairing: p }) => {
    if (p && p.state === "waiting" && !pairing) {
      chrome.storage.session.set({ pairing: { state: "failed", error: "" } });
    }
  })
  .catch(() => {});

async function pairWithApex(port) {
  if (pairing) return;
  pairing = true;
  const setState = (state, error) =>
    chrome.storage.session.set({ pairing: { state, error: error || "" } }).catch(() => {});
  // A pending fetch alone doesn't keep an MV3 worker alive; an extension API
  // call every 20 s resets the idle timer while the user decides.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20_000);
  await setState("waiting");
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PAIR_TIMEOUT_MS);
    const res = await fetch(`http://127.0.0.1:${port}/pair`, {
      method: "POST",
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok && data.token) {
      await chrome.storage.local.set({ token: data.token, port });
      await setState("paired");
      chrome.notifications.create({
        type: "basic",
        iconUrl: "icons/128.png",
        title: "Apex Download Manager",
        message: "Paired with Apex. Downloads you click now go to the app.",
      });
    } else if (data.error === "denied") {
      await setState("denied");
    } else {
      await setState("failed", data.error);
    }
  } catch {
    await setState("failed");
  } finally {
    clearInterval(keepAlive);
    pairing = false;
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "pair") pairWithApex(parseInt(msg.port, 10) || DEFAULTS.port);
});
