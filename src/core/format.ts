import type { UsageReport } from './types.js';

export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatCompact(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatUsd(usd: number): string {
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function csvCell(val: string | number): string {
  const s = String(val);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function reportToCsv(report: UsageReport): string {
  const rows: Array<Array<string | number>> = [
    ['Section', 'Name', 'Requests', 'Input Tokens', 'Cache Read Tokens', 'Output Tokens', 'Total Tokens', 'Cache Hit %', 'API-Eq USD'],
  ];
  for (const m of report.byModel) {
    rows.push([
      'Model',
      m.effort ? `${m.modelDisplay} (${m.effort})` : m.modelDisplay,
      m.requests,
      m.inputTokens,
      m.cacheReadTokens,
      m.outputTokens,
      m.totalTokens,
      m.cacheHitRate,
      m.estimatedCostUsd.toFixed(4),
    ]);
  }
  for (const d of report.byDate) {
    const inp = d.inputTokens + d.cacheReadTokens;
    const hit = inp > 0 ? Number(((d.cacheReadTokens / inp) * 100).toFixed(1)) : 0;
    rows.push([
      'Daily',
      d.date,
      d.requests,
      d.inputTokens,
      d.cacheReadTokens,
      d.outputTokens,
      d.totalTokens,
      hit,
      d.estimatedCostUsd.toFixed(4),
    ]);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}
