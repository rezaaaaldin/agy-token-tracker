import { buildUsageReportAsync } from '../core/analytics.js';
import { formatCompact, formatNumber, formatUsd, reportToCsv } from '../core/format.js';
import type { PeriodType, SurfaceKind } from '../core/types.js';

function printHelp(): void {
  process.stdout.write(`agy-tokens — Token analytics, live quota & cache savings CLI for Google Antigravity

Usage:
  agy-tokens [today|week|month|all] [options]

Options:
  --date YYYY-MM-DD                  Filter a specific local date
  --model <name>                     Filter by model identifier
  --surface <all|antigravity|ide|cli> Filter by Antigravity surface
  --refresh-quota                    Force-refresh live Antigravity quota via agy usage
  --json                             Print full UsageReport JSON
  --csv                              Print CSV breakdown
  -h, --help                         Show this help message
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let period: PeriodType = 'today';
  let date: string | undefined;
  let model = 'all';
  let surface: 'all' | SurfaceKind = 'all';
  let refreshQuota = false;
  let json = false;
  let csv = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      printHelp();
      return;
    }
    if (a === 'today' || a === 'week' || a === 'month' || a === 'all') period = a;
    else if (a === '--date' && argv[i + 1]) {
      date = argv[++i];
      period = 'date';
    } else if (a === '--model' && argv[i + 1]) model = argv[++i];
    else if (a === '--surface' && argv[i + 1]) surface = argv[++i] as 'all' | SurfaceKind;
    else if (a === '--refresh-quota') refreshQuota = true;
    else if (a === '--json') json = true;
    else if (a === '--csv') csv = true;
  }

  const report = await buildUsageReportAsync({
    period,
    date,
    model,
    surface,
    forceRefreshQuota: refreshQuota,
  });
  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  if (csv) {
    process.stdout.write(reportToCsv(report));
    return;
  }

  const s = report.summary;
  process.stdout.write(`\nAntigravity Token Tracker (${report.query.period}, surface: ${report.query.surface})\n`);
  process.stdout.write(`Requests:   ${formatNumber(s.totalRequests)} (${s.totalSessions} sessions)\n`);
  process.stdout.write(`Input:      ${formatCompact(s.inputTokens)} fresh · ${formatCompact(s.cacheReadTokens)} cached (${s.cacheHitRate}% hit)\n`);
  process.stdout.write(`Output:     ${formatCompact(s.outputTokens)} · Total: ${formatCompact(s.totalTokens)}\n`);
  process.stdout.write(`API Value:  ${formatUsd(s.estimatedCostUsd)} (Calculated · Saved ${formatUsd(report.cacheRadar.savedUsd)} via cache)\n`);

  if (report.quota.available && report.quota.groups.length > 0) {
    const active = report.quota.groups
      .flatMap((g) => g.buckets)
      .filter((b) => b.resetTime !== null || b.usedPct > 0);
    if (active.length > 0) {
      process.stdout.write(`\nAntigravity Quota (Official · ${report.quota.source}):\n`);
      for (const b of active) {
        const resetStr = b.resetTime ? `resets ${new Date(b.resetTime).toLocaleString()}` : 'ready';
        process.stdout.write(
          `  - ${(b.groupName + ' · ' + b.window).padEnd(28)} ${String(b.remainingPct).padStart(3)}% left (${String(b.usedPct).padStart(3)}% used)  ${resetStr}\n`,
        );
      }
    }
  }

  if (report.byModel.length > 0) {
    process.stdout.write(`\nBy Model:\n`);
    for (const m of report.byModel) {
      const label = m.effort ? `${m.modelDisplay} (${m.effort})` : m.modelDisplay;
      process.stdout.write(
        `  - ${label.padEnd(28)} ${String(m.requests).padStart(4)} req  ${formatCompact(m.totalTokens).padStart(7)} tok  ${m.cacheHitRate.toFixed(0).padStart(3)}% cache  ${formatUsd(m.estimatedCostUsd).padStart(8)}\n`,
      );
    }
  }
  if (report.insights.length > 0) {
    process.stdout.write(`\nPotential Waste Insights:\n`);
    for (const f of report.insights) {
      process.stdout.write(`  [${f.confidence.toUpperCase()}] ${f.title} — ${f.evidence}\n`);
    }
  }
  process.stdout.write('\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
