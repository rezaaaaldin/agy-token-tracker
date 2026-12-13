# Token Tracker (`agy-token-tracker`)

[![CI](https://github.com/rezaaaaldin/agy-token-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/rezaaaaldin/agy-token-tracker/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A local-first **Live Quota, Token Usage Analytics, Prompt-Cache Savings Radar, Session Context Inspector, and Rule-Based Waste Insights** plugin (MCP App + CLI) for **Google Antigravity**.

**100% local metadata only — zero AI calls, zero prompt or source-code upload.**

<!-- Preview: save a screenshot or GIF at docs/preview.gif and uncomment below
![Token Tracker Preview](./docs/preview.gif)
-->

## Features

- **Live Antigravity Quota (`agy >= 1.5.22`):** Displays official subscription quota (`Weekly Limit` & `5-Hour Limit` remaining %, live local countdowns, and active-window token/USD spend) right at the top of `Overview`. Uses a polite 3-minute cache and non-blocking background sync via `agy usage --json` so opening the panel stays instant.
- **Accuracy-First Provenance:** Clearly labels **Official** quota (`agy usage --json`), **Reported** log counts (`input_tokens`, `cache_read_tokens`, `output_tokens`), **Calculated** API-equivalent USD values (versioned rate card), **Inferred** project names, and **Estimated** monthly run-rate forecasts.
- **Prompt-Cache Savings & Warmth Radar:** Tracks Cache Hit Rate %, estimated USD saved via prompt caching, cold-cache drop penalties, and live session cache warmth (`Warm` / `Cooling` / `Cold`).
- **Optional Daily Target & Monthly Forecast:** Persist a custom daily API-equivalent USD target in `${PLUGIN_DATA}` and view a 7-day moving-average monthly run-rate range.
- **Interactive Daily Trend:** Toggle between stacked `Tokens` (`Fresh Input` · `Cache Read` · `Output`) and `Cost ($)`, and click any date bar to filter.
- **Model, Project & Multi-Agent Breakdown:** Clean model display (`Gemini 4 Neon · xhigh`, `Gemini 4 Hydrogen · high`), cache hit %, error rate %, inferred project totals, and Main vs Subagent cost attribution.
- **Session Context Inspector:** Click any session to view its SVG context growth curve, compaction markers, and heaviest turns.
- **Rule-Based Potential Waste Radar (0 AI Calls):** Detects Cold-Cache Drops, Heavy Context Turns (`>180K`), Error/Retry Loops, and Repeated File Reads with evidence, confidence levels, and caveats.
- **One-Click CSV Export & CLI (`agy-tokens`):** Copy/download CSV reports or inspect usage and live quota from the terminal.

## Prerequisites

- **Node.js** `>= 20`
- **Google Antigravity** (App, IDE, or CLI)
- *(Optional, for Live Quota card)* **Antigravity CLI (`agy >= 1.5.22`)** signed into a Pro/Ultra subscription account

## Quick Install

```bash
git clone https://github.com/rezaaaaldin/agy-token-tracker.git
cd agy-token-tracker
npm install
npm run build
npm test
npm run install-plugin
```

This installs a self-contained plugin into `~/.gemini/config/plugins/token-tracker`.

### Opening in Antigravity App / IDE

Click **`+`** in the Side Pane (or open the left sidebar) and select **Token Tracker**, or ask the agent:
> "Open Token Tracker"

### CLI Usage

```bash
node ~/.gemini/config/plugins/token-tracker/dist/cli/agy-tokens.mjs [today|week|month|all]
```

Options: `--date YYYY-MM-DD`, `--model <name>`, `--surface <all|antigravity|ide|cli>`, `--refresh-quota`, `--json`, `--csv`.

### Custom Model Pricing

Create `~/.gemini/token-tracker-pricing.json` to override default API-equivalent rates (USD per 1M tokens):

```json
{
  "gemini-4-neon": { "input": 1.25, "cacheRead": 0.3125, "output": 10.0 },
  "gemini-4-hydrogen": { "input": 2.5, "cacheRead": 0.625, "output": 15.0 }
}
```

## Uninstall

Remove `~/.gemini/config/plugins/token-tracker` and restart or refresh MCP servers in Antigravity.

## Related Antigravity Plugins

- **[`agy-filetree`](https://github.com/rezaaaaldin/agy-filetree)** — Real-time file & folder monitor with inline git diff preview and split-pane CLI TUI.
- **[`agy-flightdeck`](https://github.com/rezaaaaldin/agy-flightdeck)** — Live multi-agent HUD, pixel-art Mochi characters, build progress, and GATE execution telemetry.

## License

[MIT](./LICENSE)
