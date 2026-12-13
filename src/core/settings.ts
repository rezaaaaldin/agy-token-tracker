import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TrackerSettings } from './types.js';

const SETTINGS_FILE = 'settings.json';
const FALLBACK_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'token-tracker', '.data');

export const DEFAULT_SETTINGS: TrackerSettings = {
  dailyBudgetEnabled: true,
  dailyBudgetUsd: 5,
};

export function resolveDataDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) return explicitDir.trim();
  if (process.env.TOKEN_TRACKER_DATA_DIR?.trim()) return process.env.TOKEN_TRACKER_DATA_DIR.trim();
  if (process.env.PLUGIN_DATA?.trim()) return process.env.PLUGIN_DATA.trim();
  return FALLBACK_DIR;
}

export function readTrackerSettings(dataDir?: string): TrackerSettings {
  const filePath = path.join(resolveDataDir(dataDir), SETTINGS_FILE);
  try {
    if (!fs.existsSync(filePath)) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<TrackerSettings>;
    const budget = Number(parsed.dailyBudgetUsd);
    return {
      dailyBudgetEnabled:
        typeof parsed.dailyBudgetEnabled === 'boolean'
          ? parsed.dailyBudgetEnabled
          : DEFAULT_SETTINGS.dailyBudgetEnabled,
      dailyBudgetUsd: Number.isFinite(budget) && budget > 0 ? Math.min(10_000, budget) : DEFAULT_SETTINGS.dailyBudgetUsd,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveTrackerSettings(
  patch: Partial<TrackerSettings>,
  dataDir?: string,
): TrackerSettings {
  const current = readTrackerSettings(dataDir);
  const nextBudget = patch.dailyBudgetUsd != null ? Number(patch.dailyBudgetUsd) : current.dailyBudgetUsd;
  const next: TrackerSettings = {
    dailyBudgetEnabled:
      typeof patch.dailyBudgetEnabled === 'boolean'
        ? patch.dailyBudgetEnabled
        : current.dailyBudgetEnabled,
    dailyBudgetUsd:
      Number.isFinite(nextBudget) && nextBudget > 0 ? Math.min(10_000, nextBudget) : current.dailyBudgetUsd,
  };
  const dir = resolveDataDir(dataDir);
  const filePath = path.join(dir, SETTINGS_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    // Non-fatal if storage is read-only
  }
  return next;
}
