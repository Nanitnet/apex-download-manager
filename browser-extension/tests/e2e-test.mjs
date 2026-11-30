// End-to-end test of the Apex extension in a throwaway Brave profile.
// Mock Apex on 43667 (never the real 43666), slow file server on 8765, so a
// running Apex and your own browser profile are left alone. Takes ~90 s.
//
//   cd browser-extension/tests
//   npm install
//   node e2e-test.mjs                # tests ../ (this extension)
//   node e2e-test.mjs <ext-folder>   # e.g. an older version, to compare
//
// BROWSER=<path to a Chromium exe> overrides the default Brave path.
// Scenarios: normal capture; a captured URL reappearing within 60 s of a
// hard-killed browser's restart is dropped (the 1.3.8 zombie fix; fails on
// 1.3.7); the same link clicked after 60 s still goes to Apex; with Apex
// unreachable the browser keeps the download.
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const BROWSER = process.env.BROWSER || "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe";
const EXT = path.resolve(process.argv[2] || fileURLToPath(new URL("..", import.meta.url)));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "apex-ext-test-"));
const DL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "apex-ext-dl-"));
const MOCK_PORT = 43667, FILE_PORT = 8765;

let adds = [];
let apexUp = true;
const mock = http.createServer((req, res) => {
  if (!apexUp) { req.socket.destroy(); return; }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/add") adds.push(JSON.parse(body || "{}").url);
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify({ ok: true, pending: true, id: String(adds.length), version: "test" }));
  });
}).listen(MOCK_PORT, "127.0.0.1");

// Slow file: 20 MB at ~200 KB/s, ranges ignored (fine for the browser).
const files = http.createServer((req, res) => {
  if (req.url.startsWith("/page")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<a id=a href="/file/big.bin">big</a> <a id=b href="/file/small.bin">small</a>`);
    return;
  }
  const size = req.url.includes("big") ? 20e6 : 200e3;
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": size,
    "content-disposition": `attachment; filename="${path.basename(req.url)}"` });
  let sent = 0;
  const t = setInterval(() => {
    if (sent >= size || res.destroyed) { clearInterval(t); res.end(); return; }
    const n = Math.min(20e3, size - sent); sent += n; res.write(Buffer.alloc(n));
  }, 100);
  res.on("close", () => clearInterval(t));
}).listen(FILE_PORT, "127.0.0.1");

const base = `http://127.0.0.1:${FILE_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch() {
  return puppeteer.launch({
    executablePath: BROWSER, headless: false, pipe: true,
    enableExtensions: true, userDataDir: PROFILE,
    args: ["--no-first-run", "--no-default-browser-check"],
  });
}
async function worker(browser) {
  const t = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().endsWith("bg.js"), { timeout: 15000 });
  return t.worker();
}
async function click(browser, id) {
  const page = await browser.newPage();
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL_DIR });
  await page.goto(`${base}/page`);
  await page.click(`#${id}`);
  await sleep(3000);
  await page.close();
}
const downloads = (w) => w.evaluate(() => new Promise((r) => chrome.downloads.search({}, (i) => r(i.map((x) => ({ url: x.url, state: x.state }))))));
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`); };

// --- Session 1 ---
let browser = await launch();
const extId = await browser.installExtension(EXT);
let w = await worker(browser);
const ver = await w.evaluate(() => chrome.runtime.getManifest().version);
console.log("extension", extId, "version", ver);
await w.evaluate((p) => chrome.storage.local.set({ token: "testtoken", port: p }), MOCK_PORT);
await sleep(500);

// 2. Normal capture
await click(browser, "a");
let dl = await downloads(w);
check("normal capture goes to Apex", adds.includes(`${base}/file/big.bin`) && !dl.some((d) => d.url.endsWith("big.bin") && d.state !== "interrupted"),
  `adds=${adds.length} browser=${JSON.stringify(dl)}`);

// Kill the browser hard (like Task Manager), keep the profile.
browser.process().kill("SIGKILL");
await sleep(2000);

// --- Session 2: the same URL reappears within 60 s of startup (the revival) ---
adds = [];
browser = await launch();
try { w = await worker(browser); }
catch { console.log("(re-loading unpacked extension for session 2)"); await browser.installExtension(EXT); w = await worker(browser); }
console.log("session 2 captured ledger:", JSON.stringify(await w.evaluate(() => chrome.storage.local.get("captured"))));
await click(browser, "a");
dl = await downloads(w);
check("revived URL within 60 s is dropped silently", adds.length === 0 && !dl.some((d) => d.url.endsWith("big.bin") && d.state === "in_progress"),
  `adds=${adds.length} browser=${JSON.stringify(dl)}`);

// 4. Deliberate re-download after the window still prompts
console.log("waiting 62 s for the startup window to pass...");
await sleep(62000);
await click(browser, "a");
check("same link clicked after 60 s still goes to Apex", adds.includes(`${base}/file/big.bin`), `adds=${adds.length}`);

// 5. Apex unreachable: browser keeps the download
apexUp = false;
await click(browser, "b");
await sleep(4000);
dl = await downloads(w);
const small = dl.find((d) => d.url.endsWith("small.bin"));
check("Apex down: browser downloads it itself", !!small && small.state !== "interrupted", `browser=${JSON.stringify(small)}`);

await browser.close();
mock.close(); files.close();
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
