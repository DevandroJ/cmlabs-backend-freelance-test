# CMLABS Backend Test

Configurable web crawler built with **TypeScript** and **Playwright**. Designed to save fully-rendered HTML snapshots of target URLs — including SPA/PWA content — to the local filesystem.

---

## Features

- **Parallel crawling** with a configurable concurrency cap
- **Retry with exponential backoff** for resilience on flaky connections
- **Asset blocking** — optionally skip images, fonts, and media to save bandwidth
- **SPA/PWA support** — waits for `networkidle` before capturing HTML
- **`<base>` tag injection** — saved files resolve relative URLs when opened locally
- **Real Chrome User-Agent** — avoids bot-detection on modern sites
- **Structured logging** — timestamped, levelled output for every crawl operation

---

## Prerequisites

| Tool | Version |
|------|---------|
| Node.js | `>= 18.0.0` |
| npm | `>= 9.0.0` |

---

## Setup

```bash
# 1. Install Node dependencies
npm install

# 2. Install the Playwright Chromium browser binary
npx playwright install chromium
```

---

## Usage

```bash
npm start
```

Crawled HTML files are saved to the `results/` directory:

```
results/
├── cmlabs.co.html
├── sequence.day.html
└── github.com.html
```

---

## Configuration

All settings live in the `main()` function at the bottom of `index.ts`. Pass any subset of `CrawlerConfig` to override the defaults.

```ts
const crawler = new WebCrawler({
  includeAssets: false, // ← TOGGLE: true to load all assets
});
```

| Field | Type | Default | Description |
|---|---|---|---|
| `targets` | `string[]` | 3 preset URLs | URLs to crawl |
| `outputDir` | `string` | `./results` | Directory for saved HTML |
| `includeAssets` | `boolean` | `false` | `false` = block images/fonts/media; `true` = allow all |
| `concurrency` | `number` | `3` | Max simultaneous pages |
| `maxRetries` | `number` | `2` | Retries per URL on failure |
| `timeout` | `number` | `60000` | Network idle timeout (ms) |
| `userAgent` | `string` | Chrome 124 UA | Browser User-Agent string |

---

## Sample Output

```
[2026-04-24 10:23:01] ℹ  Starting crawler  |  targets: 3  |  concurrency: 3  |  assets: no images/fonts/media
[2026-04-24 10:23:01] ℹ  Navigating → https://cmlabs.co
[2026-04-24 10:23:01] ℹ  Navigating → https://sequence.day
[2026-04-24 10:23:01] ℹ  Navigating → https://github.com
[2026-04-24 10:23:05] ✓  https://sequence.day  →  sequence.day.html  [312.47 KB]  (3.81s)
[2026-04-24 10:23:07] ✓  https://cmlabs.co  →  cmlabs.co.html  [487.23 KB]  (6.14s)
[2026-04-24 10:23:09] ✓  https://github.com  →  github.com.html  [201.88 KB]  (8.02s)

────────────────────────────────────────────────────────────
[2026-04-24 10:23:09] ℹ  Crawl complete  |  ✓ 3 succeeded  |  ✗ 0 failed
────────────────────────────────────────────────────────────
```

---

## Project Structure

```
cmlabs-backend-freelance-test/
├── index.ts          # WebCrawler class, helpers, and main entry point
├── package.json      # Dependencies, scripts, and Node engine requirement
├── tsconfig.json     # TypeScript compiler configuration
├── .eslintrc.json    # ESLint rules (@typescript-eslint/recommended)
├── .prettierrc       # Prettier formatting rules
├── .gitignore        # Excludes node_modules/ and dist/
└── results/          # Crawled HTML output (committed for reviewer inspection)
    ├── cmlabs.co.html
    ├── sequence.day.html
    └── github.com.html
```

---

## Available Scripts

| Command | Description |
|---|---|
| `npm start` | Run the crawler |
| `npm run lint` | Lint TypeScript source with ESLint |
| `npm run format` | Format source files with Prettier |
