#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { buildSessionInspector, buildUsageReportAsync } from '../core/analytics.js';
import { formatCompact, formatNumber, formatUsd } from '../core/format.js';
import { saveTrackerSettings } from '../core/settings.js';
import type { PeriodType, SurfaceKind, UsageReport } from '../core/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://token-tracker/app.html';

function parseDataDirArg(): string | undefined {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val && val !== '${PLUGIN_DATA}') return val;
    }
  }
  return undefined;
}

const DATA_DIR = parseDataDirArg();

function resolveAppHtmlPath(): string {
  if (process.env.TOKEN_TRACKER_APP_HTML) return process.env.TOKEN_TRACKER_APP_HTML;
  const candidates = [
    path.resolve(__dirname, '..', 'ui', 'index.html'),
    path.resolve(__dirname, 'ui', 'index.html'),
    path.resolve(__dirname, 'index.html'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function readAppHtml(): string {
  const p = resolveAppHtmlPath();
  if (!fs.existsSync(p)) {
    return `<!doctype html><html lang="en"><body style="font-family:system-ui;padding:24px;"><h2>Token Tracker UI not built yet</h2><p>Expected: ${p}</p></body></html>`;
  }
  return fs.readFileSync(p, 'utf8');
}

function summarizeReport(report: UsageReport): string {
  const { summary, cacheRadar, query } = report;
  const periodDesc =
    query.period === 'date'
      ? `Date ${query.date}`
      : query.period === 'today'
        ? `Today (${query.startDate})`
        : query.period === 'week'
          ? `Last 7 days (${query.startDate} to ${query.endDate})`
          : query.period === 'month'
            ? `Last 30 days (${query.startDate} to ${query.endDate})`
            : 'All time';

  const lines = [
    `Token Tracker (${periodDesc}, Model: ${query.model}, Surface: ${query.surface})`,
    `- Requests: ${formatNumber(summary.totalRequests)} across ${summary.totalSessions} sessions`,
    `- Tokens (Reported): Input ${formatCompact(summary.inputTokens)} · Cache Read ${formatCompact(summary.cacheReadTokens)} (${summary.cacheHitRate}% hit) · Output ${formatCompact(summary.outputTokens)}`,
    `- API-Equivalent Value (Calculated): ${formatUsd(summary.estimatedCostUsd)} (Saved ${formatUsd(cacheRadar.savedUsd)} via prompt cache)`,
  ];
  if (report.quota.available && report.quota.groups.length > 0) {
    const activeQuota = report.quota.groups
      .flatMap((g) => g.buckets)
      .filter((b) => b.resetTime !== null || b.usedPct > 0);
    if (activeQuota.length > 0) {
      const parts = activeQuota.map((b) => `${b.groupName} ${b.window}: ${b.remainingPct}% left`);
      lines.push(`- Antigravity Quota (Official): ${parts.join(' · ')}`);
    }
  }
  if (report.insights.length > 0) {
    lines.push(`- Insights: ${report.insights.map((f) => f.title).join('; ')}`);
  }
  return lines.join('\n');
}

const QuerySchema = {
  period: z
    .enum(['today', 'week', 'month', 'all', 'date'])
    .optional()
    .describe('Time period: today, week (7d), month (30d), all, or date'),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe('Specific local date YYYY-MM-DD'),
  model: z.string().optional().describe('Model filter or "all"'),
  surface: z.enum(['all', 'antigravity', 'ide', 'cli']).optional().describe('Antigravity surface filter'),
  topLimit: z.number().int().min(1).max(50).optional().describe('Max sessions to include'),
};

const InspectorSchema = {
  sessionId: z.string().describe('Root session or conversation ID to inspect'),
};

const SettingsSchema = {
  dailyBudgetEnabled: z.boolean().optional().describe('Enable or disable the daily target bar'),
  dailyBudgetUsd: z.number().positive().max(10000).optional().describe('Daily API-equivalent USD target'),
};

const server = new McpServer({
  name: 'token-tracker',
  version: '2.1.0',
});

server.registerResource(
  'token-tracker-app',
  APP_URI,
  {
    title: 'Token Tracker',
    description:
      'Live token usage analytics, prompt-cache savings radar, session context inspector, and rule-based waste insights for Google Antigravity.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: readAppHtml(),
      },
    ],
  }),
);

server.registerTool(
  'open_token_tracker',
  {
    title: 'Token Tracker',
    description:
      'Open the Token Tracker v2 dashboard showing reported token usage, API-equivalent value, prompt-cache savings, model/project breakdowns, session context curves, and rule-based potential waste insights.',
    inputSchema: QuerySchema,
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Token Tracker' },
          { type: 'global', title: 'Token Tracker' },
        ],
      },
    },
  },
  async (args) => {
    const report = await buildUsageReportAsync({
      period: args.period as PeriodType | undefined,
      date: args.date,
      model: args.model,
      surface: args.surface as 'all' | SurfaceKind | undefined,
      topLimit: args.topLimit ?? 15,
      dataDir: DATA_DIR,
      nonBlockingQuota: true,
    });
    return {
      content: [{ type: 'text', text: summarizeReport(report) }],
      structuredContent: report as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'get_token_usage',
  {
    title: 'Get Token Usage Report',
    description:
      'Fetch filtered Antigravity token usage, live quota, cache savings, forecast, breakdowns, and waste insights.',
    inputSchema: QuerySchema,
    _meta: {
      ui: {
        visibility: ['app', 'model'],
      },
    },
  },
  async (args) => {
    const report = await buildUsageReportAsync({
      period: args.period as PeriodType | undefined,
      date: args.date,
      model: args.model,
      surface: args.surface as 'all' | SurfaceKind | undefined,
      topLimit: args.topLimit ?? 15,
      dataDir: DATA_DIR,
      nonBlockingQuota: true,
    });
    return {
      content: [{ type: 'text', text: summarizeReport(report) }],
      structuredContent: report as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'refresh_quota',
  {
    title: 'Refresh Antigravity Quota',
    description:
      'Force-refresh live Antigravity subscription quota via official agy usage CLI.',
    inputSchema: QuerySchema,
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    const report = await buildUsageReportAsync({
      period: args.period as PeriodType | undefined,
      date: args.date,
      model: args.model,
      surface: args.surface as 'all' | SurfaceKind | undefined,
      topLimit: args.topLimit ?? 15,
      dataDir: DATA_DIR,
      forceRefreshQuota: true,
    });
    return {
      content: [{ type: 'text', text: summarizeReport(report) }],
      structuredContent: report as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'get_session_inspector',
  {
    title: 'Inspect Session Context Curve',
    description: 'Inspect turn-by-turn context growth, compaction drops, cache hits, and heaviest turns for a session.',
    inputSchema: InspectorSchema,
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    const data = buildSessionInspector(args.sessionId);
    return {
      content: [{ type: 'text', text: `Session ${data.title}: ${data.totalRequests} turns, peak context ${formatCompact(data.peakContextTokens)}` }],
      structuredContent: data as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'save_tracker_settings',
  {
    title: 'Save Token Tracker Settings',
    description: 'Persist daily budget target preferences in plugin data storage.',
    inputSchema: SettingsSchema,
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    const saved = saveTrackerSettings(
      {
        dailyBudgetEnabled: args.dailyBudgetEnabled,
        dailyBudgetUsd: args.dailyBudgetUsd,
      },
      DATA_DIR,
    );
    return {
      content: [{ type: 'text', text: `Saved settings: daily target $${saved.dailyBudgetUsd.toFixed(2)} (${saved.dailyBudgetEnabled ? 'enabled' : 'disabled'})` }],
      structuredContent: saved as unknown as Record<string, unknown>,
    };
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Token Tracker MCP server failed:', err);
  process.exit(1);
});
