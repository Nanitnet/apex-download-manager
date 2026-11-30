# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Apex Download Manager - a Windows download manager, licensed GPL-3.0-or-later (`LICENSE`). Three deliverables in one repo:

- `desktop-ui/` - the app: Tauri v2 shell, React 19 + TypeScript + Tailwind v4 frontend, native Rust download engine (`src-tauri/`). No Electron/JVM.
- `browser-extension/` - Chrome MV3 + Firefox capture extension. Plain JS, no bundler (load unpacked from the folder); store zips come from `build-zips.ps1`.
- `website/` - Vite + React landing page, prerendered at build time, with serverless `/dl`, `/stats`, `/changelog` endpoints.

## Commands

All desktop work happens in `desktop-ui/`:

```powershell
cd desktop-ui
npm install
npm run tauri dev      # full app (Rust backend + UI, hot reload)
npm run dev            # UI only in a browser - demo/tauriMock.ts fakes the backend
npm run build          # tsc typecheck + vite build (frontend only)
npm run tauri build    # MSI/NSIS installers
cd src-tauri; cargo check   # fast Rust-only verification
cd src-tauri; cargo test    # Rust unit tests (inline #[cfg(test)] modules)
cd src-tauri; cargo test sanitize  # substring filter on test names (e.g. engine::tests::sanitize_*)
```

There is no frontend test suite and no linter. Rust unit tests live inline in `engine.rs`, `models.rs`, `lib.rs`, `ytdlp.rs`, `capture.rs`. Verification = `npm run build` (tsc) + `cargo check`/`cargo test`. For engine write/resume changes also run the crash-resume test: `cargo build --features crash-test` in `src-tauri`, then `node scripts/crash-resume-test.mjs` in `desktop-ui` (force-kills Apex mid-download N times, verifies SHA-256; quit any running Apex first; CI runs it via `crash-test.yml`). The `crash-test` feature is a test-only startup hook (`APEX_CRASH_TEST_URL`) and must never be enabled in release builds. Vite is pinned to port 1420 (`strictPort`). Rust builds require VS Build Tools (C++ workload + Windows SDK).

Website (`website/`): `npm run dev` / `npm run build`. The build is `tsc -b` → client build → SSR build of `src/entry-server.tsx` → `scripts/prerender.mjs` injects the markup into `dist/index.html`, so page components must render without `window`/`document` at module or render time (live values - version, installer size, changelog - are filled in after hydration). Deploys via the Vercel git integration (dashboard project with Root Directory = `website`) - there is no CLI deploy script. `?static` URL param disables entrance animations and the live demo - used for screenshots/QA.

**Releases:** pushing a `v*` tag runs `.github/workflows/release.yml`, which builds installers + updater artifacts and publishes them to the separate **public** repo `ThembaTman0/apex-download-manager-releases` (a split from when this repo was private; it stays because every installed copy's updater endpoint, and the website's `/dl`/stats/changelog, point at that repo). Requires `RELEASES_TOKEN` and `TAURI_SIGNING_PRIVATE_KEY` secrets (the signing key has no password; there is no password secret). Keep versions in sync across `tauri.conf.json` and `src-tauri/Cargo.toml` when bumping. **Pushing the tag is the entire release procedure** - the workflow creates the release in the public repo itself (a `gh release create --target main` step, idempotent) before tauri-action runs, because tauri-action's own cross-repo creation 422s: it sends this repo's commit SHA as `target_commitish` and that SHA doesn't exist there. With the release already present it just uploads assets. A guard step fails the build early if the tag disagrees with either version file, or if `RELEASE_NOTES.md` is empty. **Update `RELEASE_NOTES.md` (repo root) before tagging** - the workflow passes it as tauri-action's `releaseBody`, which becomes both the release body and `latest.json` `notes`; the app's update toast shows the first content line as a teaser (plain text, no HTML comments - the teaser picker takes the first non-empty line after stripping markdown prefixes). The last workflow step submits the new version to winget (`ThembaTman0.ApexDownloadManager`) via a pinned, checksum-verified komac, using the optional `WINGET_TOKEN` secret (classic PAT, `public_repo`); it is skipped when unset and non-fatal. `winget/` holds the hand-submitted first manifest (1.0.9) - later versions are generated from the winget-pkgs copy, not from this folder. `bundle.publisher` ("Apex Download Manager", set in 1.0.10; earlier installers wrote the Tauri default "apex") is not cosmetic: both installers use it as the registry key `HKCU\Software\<publisher>\<productName>` that remembers the install folder, and NSIS matches an existing MSI install by DisplayName + Publisher. Changing it again orphans custom install folders - don't. The winget `Publisher` must match it. Never change `identifier` (`com.apex.download-manager`) either: it names the app data folder (`%APPDATA%/com.apex.download-manager/`, so a change loses every user's downloads and settings) and is the AppUserModelID on the MSI Start Menu shortcut, so a change also orphans taskbar pins. The MSI uses a custom WiX template, `src-tauri/windows/main.wxs` (`bundle.windows.wix.template`): Tauri's default (last synced at CLI 2.12.5, which added the keep-deleted-desktop-shortcut condition) minus `Icon="ProductIcon"` on the Start Menu shortcut, because that icon lives in a per-ProductCode folder that every MSI upgrade deletes, which broke taskbar pins. When upgrading the Tauri CLI, re-copy the new default template and drop that one attribute again. Two more release steps run before winget: the **Scoop** manifest lives in this repo at `bucket/apex-download-manager.json` (own bucket; Scoop Extras needs 100+ stars) and CI bumps it by committing to `main` as github-actions[bot], so pull after a release; the **Chocolatey** package in `packaging/chocolatey/` (MSI, per-machine) is rewritten in the runner only and pushed with the optional `CHOCO_API_KEY` secret. Both use text replacements anchored on the committed layout - keep the `"version"`/`"url"`/`"hash"` lines and the `url64bit`/`checksum64` lines in their current shape.

## Desktop app architecture

### Rust backend (`desktop-ui/src-tauri/src/`)

- `engine.rs` - the heart. `DownloadManager` (managed Tauri state) probes each URL with a ranged request, plans segments (up to 32), and writes all connections into one preallocated `.adm` temp file, renamed on completion. Segments re-split dynamically: when a connection finishes, the largest remaining range donates its second half (`SegCell.end` is atomic - workers re-read their boundary every chunk; splits stop under 2×256 KB remainders, table capped at 128). Also owns the queue/concurrency logic, speed limiting, resume validation (ETag/If-Range), pending-capture staging (dedup by URL-sans-query + filename, capped at 25), and creates the `capture` approval window dynamically.
- `capture.rs` - hand-rolled minimal HTTP/1.1 server on `127.0.0.1:43666` for the extension. Token-gated; only `cookie`/`referer`/`user-agent` headers are forwarded to the engine.
- `db.rs` - SQLite (WAL, bundled rusqlite) under `%APPDATA%/com.apex.download-manager/`. Per-segment progress is persisted so pause/resume survives restarts.
- `commands.rs` - Tauri command handlers. **Every new command must also be registered in `lib.rs` `generate_handler![]` and wrapped in `src/services/backend.ts`.**
- `ytdlp.rs` - video grabber: yt-dlp/ffmpeg probe, download, and one-click tool install.
- `lib.rs` - setup: system tray (close hides to tray, quit via tray), 15s scheduler tick, clipboard watcher (emits `clipboard:url`), autostart, single-instance.

Backend → frontend communication is via Tauri events: `download:changed`, `download:removed`, `clipboard:url`.

### Frontend (`desktop-ui/src/`)

- **One bundle, two windows.** `main.tsx` switches on the Tauri window label: `main` renders `App`, `capture` renders `CapturePopup` (the always-on-top browser-capture approval prompt). The `capture` window is on the window-state plugin **denylist** in `lib.rs` - it sizes/shows itself per capture, and restoring saved state would resurrect it invisible and mis-sized. Keep it there.
- `services/backend.ts` - the only place `invoke()` is called; converts wire-format unix-millis dates to `Date`.
- `stores/downloadsStore.ts` - single zustand store (downloads, selection, settings, speed history, dialog open flags).
- `demo/tauriMock.ts` - imported first in `main.tsx`; installs a fake IPC layer with simulated transfer progress when `window.__TAURI_INTERNALS__` is absent, so the whole UI is exercisable under plain `npm run dev` (also used for website screenshots). New commands need mock coverage to keep this working.
- Pages: `Dashboard`, `Downloads`, `Settings`. UI primitives in `components/ui/` (Radix + CVA, shadcn-style).

## Browser extension

`bg.js` cancels the browser's download immediately (during `onDeterminingFilename`, before any Save As dialog), hands the URL + cookie/referer/UA to Apex's capture endpoint, and **restarts the download in the browser if Apex is unreachable or rejects it** - nothing is ever lost. Extra care in the startup path: Chromium auto-resumes interrupted downloads before Apex is running, so a sweep erases entries Apex already owns and restored downloads that can't reach Apex are dropped (with a notification) rather than re-prompted. Pairing: token copied from Apex Settings → pasted in the extension popup.

Before an extension release, run the end-to-end test: `cd browser-extension/tests; npm install; npm test` (~90 s). It drives a throwaway Brave profile against a mock Apex on port 43667, so a running Apex is untouched. `node e2e-test.mjs <folder>` tests another copy, e.g. an older version, to prove a test catches a bug. `tests/` is outside the zip file list.

Store packages: run `powershell -File browser-extension\build-zips.ps1` after any extension change. It emits three zips at the repo root from one source: `browser-extension.zip` (Firefox/AMO, manifest as-is), `browser-extension-chromium.zip` (Edge: no `browser_specific_settings`, `service_worker` only), `browser-extension-chrome.zip` (Chrome Web Store: additionally strips the video-grab feature and `activeTab`, since CWS bans streaming-media grabbers). The grab code is fenced by `#grab-begin`/`#grab-end` markers - keep them balanced. Store copy lives in `STORE_LISTING.md` / `SUBMISSION_NOTES.md`.

## Website

Static landing page plus Vercel serverless functions in `api/`: `dl.js` (302 to the latest Windows installer asset on the public releases repo, with a warm-lambda cache and an optional anonymous total-downloads counter via Upstash/Vercel-KV REST env vars - no per-user data), `stats.js`, and `changelog.js` (three newest public releases, fetched server-side so visitors' browsers never hit GitHub; returns `[]` on failure and the site hides the section). Release headlines/teasers shown on the site come from `RELEASE_NOTES.md` via the published release body. `vercel.json` rewrites `/dl` → `/api/dl`. Hosting is Vercel by deliberate choice (Cloudflare Pages pieces were removed 2026-07-11); don't reintroduce wrangler/Pages Functions. The download counter stores no per-user or per-region data (totals, per day and per version only). The site also runs **Vercel Web Analytics** (`@vercel/analytics`, `<Analytics />` in `website/src/App.tsx`, kept by decision 2026-10-19): cookieless page-view counts, which Vercel aggregates by page, referrer, country, browser, OS and device. It is disclosed on `public/privacy.html`; any change to what the site collects must update that page in the same commit.

## Privacy constraints (product invariants)

- The desktop app is local-only: no accounts, no telemetry. Measurement lives only on the website: the download counter (aggregate counts, no per-user data) and cookieless Vercel Web Analytics, both disclosed on the privacy page.
- The extension has no content scripts and reads no page content; its host permissions (`http://*/*`, `https://*/*`) exist only for cookie handoff and stream sniffing. Never describe it as having "zero website permissions". The capture server must stay bound to 127.0.0.1 and token-gated.
- Completed files get Mark-of-the-Web so SmartScreen/Defender treat them like browser downloads.
