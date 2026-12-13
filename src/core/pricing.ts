import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelRate } from './types.js';

export const PRICING_VERSION = '2026-12';

// API-equivalent USD rates per 1M tokens (overridable via ~/.gemini/token-tracker-pricing.json)
export const DEFAULT_PRICING: Record<string, ModelRate> = {
  'gemini-4-hydrogen': { input: 2.5, cacheRead: 0.625, output: 15.0 },
  'gemini-4-neon': { input: 1.25, cacheRead: 0.3125, output: 10.0 },
  'gemini-4': { input: 1.25, cacheRead: 0.3125, output: 10.0 },
  'gemini-3-pro': { input: 1.25, cacheRead: 0.3125, output: 10.0 },
  'gemini-2.5-pro': { input: 1.25, cacheRead: 0.3125, output: 10.0 },
  'claude-opus': { input: 15.0, cacheRead: 1.5, output: 75.0 },
  'claude-sonnet': { input: 3.0, cacheRead: 0.3, output: 15.0 },
  'claude-haiku': { input: 0.8, cacheRead: 0.08, output: 4.0 },
  'gpt-4o': { input: 2.5, cacheRead: 1.25, output: 10.0 },
  'gpt-4.1': { input: 2.0, cacheRead: 0.5, output: 8.0 },
  default: { input: 1.25, cacheRead: 0.3125, output: 10.0 },
};

let cachedCustom: Record<string, ModelRate> | null = null;
let cachedMtime = -1;

export function getCustomPricingPath(): string {
  return path.join(os.homedir(), '.gemini', 'token-tracker-pricing.json');
}

export function loadPricingState(): { table: Record<string, ModelRate>; usingCustom: boolean } {
  const customPath = getCustomPricingPath();
  try {
    const st = fs.statSync(customPath);
    if (st.mtimeMs !== cachedMtime) {
      cachedCustom = JSON.parse(fs.readFileSync(customPath, 'utf8')) as Record<string, ModelRate>;
      cachedMtime = st.mtimeMs;
    }
    return { table: { ...DEFAULT_PRICING, ...(cachedCustom ?? {}) }, usingCustom: true };
  } catch {
    return { table: DEFAULT_PRICING, usingCustom: false };
  }
}

export function resolveModelRate(
  model: string,
  table: Record<string, ModelRate> = loadPricingState().table,
): ModelRate {
  const norm = model.toLowerCase().trim();
  if (table[norm]) return table[norm];
  const keys = Object.keys(table)
    .filter((k) => k !== 'default')
    .sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (norm.includes(k.toLowerCase())) return table[k];
  }
  return table.default ?? DEFAULT_PRICING.default;
}

export function calculateCostAndSavings(
  model: string,
  inputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
  table?: Record<string, ModelRate>,
): { costUsd: number; cacheSavingsUsd: number; coldPenaltyPerToken: number } {
  const rate = resolveModelRate(model, table);
  const costUsd =
    (inputTokens * rate.input + cacheReadTokens * rate.cacheRead + outputTokens * rate.output) /
    1_000_000;
  const deltaPerMillion = Math.max(0, rate.input - rate.cacheRead);
  const cacheSavingsUsd = (cacheReadTokens * deltaPerMillion) / 1_000_000;
  return {
    costUsd: Number.isFinite(costUsd) ? costUsd : 0,
    cacheSavingsUsd: Number.isFinite(cacheSavingsUsd) ? cacheSavingsUsd : 0,
    coldPenaltyPerToken: deltaPerMillion / 1_000_000,
  };
}

export function parseModelLabel(rawModel: string): { display: string; effort: string } {
  const raw = (rawModel || '').trim();
  if (!raw || raw === 'unknown') return { display: 'Unknown Model', effort: '' };
  let base = raw;
  let effort = '';
  const m = raw.match(/[-_\s](xhigh|high|medium|low)$/i);
  if (m) {
    effort = m[1].toLowerCase();
    base = raw.slice(0, m.index).trim();
  }
  const display = base
    .split(/[-_]+/)
    .filter(Boolean)
    .map((p) => (/^\d/.test(p) ? p : p[0].toUpperCase() + p.slice(1)))
    .join(' ');
  return { display: display || raw, effort };
}
