// The roadmap shown at the hidden /roadmap page. Edit this file as plans move:
// change a phase's status, tick an item done, add the next release. Order is
// top to bottom, oldest first. Copy rules as everywhere on the site: plain
// facts, no em dashes, nothing promised with a date that isn't agreed.

export type Status = "shipped" | "now" | "next" | "later";

export type Item = {
  text: string;
  done?: boolean;
  /** Short context shown beside the item: an issue number, "waiting", ... */
  tag?: string;
};

export type Phase = {
  id: string;
  title: string;
  /** When: a date for shipped work, a month or "Later" for the rest. */
  when: string;
  status: Status;
  summary: string;
  items: Item[];
};

export const UPDATED = "1 December 2026";

export const PHASES: Phase[] = [
  {
    id: "1.2.0",
    title: "1.2.0",
    when: "23 Nov 2026",
    status: "shipped",
    summary: "Reliability you can verify.",
    items: [
      { text: "Portable mode, plus --minimized, --help and --version", done: true },
      { text: "Signed build attestations and SHA256SUMS for every installer", done: true },
      { text: "Crash-resume test: kill Apex mid-download, check every byte", done: true },
      { text: "Settings redesign with search", done: true },
    ],
  },
  {
    id: "1.2.1",
    title: "1.2.1",
    when: "24 Nov 2026",
    status: "shipped",
    summary: "Find anything with Ctrl+K.",
    items: [
      { text: "Command palette", done: true },
      { text: "Fresh installs show the welcome tour, not What's New", done: true },
    ],
  },
  {
    id: "1.2.2",
    title: "1.2.2",
    when: "26 Nov 2026",
    status: "shipped",
    summary: "Downloads no longer start over on a confusing server answer.",
    items: [
      { text: "Keep progress when a server ignores If-Range", done: true },
      { text: "Say why when a download really has to start over", done: true },
      { text: "Local diagnostic log, never sent anywhere", done: true },
      { text: "Buffered disk writes", done: true, tag: "#54" },
    ],
  },
  {
    id: "ext-1.3.8",
    title: "Extension 1.3.8",
    when: "30 Nov 2026",
    status: "shipped",
    summary: "No surprise prompts after a browser restart.",
    items: [
      { text: "Drop downloads the browser revives from an earlier session", done: true },
      { text: "End-to-end test in a throwaway Brave profile", done: true },
      { text: "Firefox, Edge and Chrome store review", tag: "in review" },
    ],
  },
  {
    id: "1.2.3",
    title: "1.2.3",
    when: "This week",
    status: "now",
    summary: "A cleaner download prompt and an About page.",
    items: [
      { text: "Restyled browser capture prompt", done: true },
      { text: "Settings > About", done: true },
      { text: "Library updates, incl. Tauri CLI 2.12.6", done: true },
      { text: "Tag, release, VirusTotal scan, winget / Scoop / Chocolatey" },
    ],
  },
  {
    id: "december",
    title: "Launch prep",
    when: "December",
    status: "next",
    summary: "Proof before reach.",
    items: [
      { text: "Honest benchmark: method, raw numbers, where Apex loses" },
      { text: "README rewrite: privacy first, one honest number" },
      { text: "Short demo video: capture, 32 connections, reboot, resume" },
      { text: "Code signing application" },
    ],
  },
  {
    id: "launch",
    title: "Wider launch",
    when: "12-13 Jan 2027",
    status: "next",
    summary: "One concentrated launch day.",
    items: [
      { text: "Show HN and r/rust, then r/software and r/windows" },
      { text: "OpenAlternative listing" },
    ],
  },
  {
    id: "1.3",
    title: "1.3",
    when: "After launch",
    status: "later",
    summary: "Multi-mirror downloads.",
    items: [
      { text: "One file from several mirrors at once", tag: "#59" },
      { text: "Mirror identity check: same size, sampled bytes must match" },
      { text: "A failing mirror is dropped, its work moves to the others" },
    ],
  },
  {
    id: "later",
    title: "Later",
    when: "No date",
    status: "later",
    summary: "On the list, not yet scheduled.",
    items: [
      { text: "Translations, starting with Arabic, Persian, Indonesian, Hindi, Turkish, Spanish, Portuguese" },
      { text: "Speed per connection in Properties" },
      { text: "Portable mode that writes nothing to the profile" },
      { text: "Reproducible builds" },
      { text: "Arch package", tag: "#62, waiting" },
      { text: "Torrents", tag: "#5, undecided" },
    ],
  },
];
