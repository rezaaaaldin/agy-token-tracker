import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveDataDir } from './settings.js';
import type {
  NormalizedUsageEvent,
  QuotaBucket,
  QuotaGroup,
  QuotaState,
} from './types.js';

const execFileAsync = promisify(execFile);

const QUOTA_FILE = 'quota-cache.json';
const COOLDOWN_MS = 3 * 60 * 1000; // Polite 3-minute cache cooldown (no aggressive polling)
const MIN_ATTEMPT_GAP_MS = 60 * 1000; // Backoff after failure or while an expired bucket rolls over
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

let lastCliAttemptMs = 0;
let lastCliError: string | null = null;
let inFlightCli: Promise<QuotaState> | null = null;

interface StoredQuotaCache {
  lastFetchedAt: string | null;
  cachedGroups: QuotaGroup[];
}

interface RawAgyBucket {
  id?: string;
  name?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface RawAgyGroup {
  name?: string;
  description?: string;
  buckets?: RawAgyBucket[];
}

interface RawAgyUsageJson {
  status?: string;
  command?: {
    name?: string;
    data?: {
      groups?: RawAgyGroup[];
    };
  };
}

export function resolveAgyBinary(): string {
  if (process.env.AGY_CLI_PATH?.trim()) return process.env.AGY_CLI_PATH.trim();

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localApp, 'agy', 'bin', 'agy.exe'),
      path.join(localApp, 'Programs', 'agy', 'agy.exe'),
    );
  } else {
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'agy';
}

function isValidResetIso(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  // Antigravity returns 1970-01-01T00:00:00Z for untouched 100% buckets
  if (!Number.isFinite(ms) || ms < 946_684_800_000) return null; // before year 2000
  return new Date(ms).toISOString();
}

function windowDurationMs(win: string): number {
  return win === '5h' ? FIVE_HOURS_MS : ONE_WEEK_MS;
}

export function parseAgyUsageJson(rawStdout: string): QuotaGroup[] {
  const trimmed = rawStdout.trim();
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart < 0) {
    throw new Error('Unexpected agy usage output (no JSON object found)');
  }
  const parsed = JSON.parse(trimmed.slice(jsonStart)) as RawAgyUsageJson;
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups)) {
    throw new Error('agy usage output missing quota groups');
  }

  const groups: QuotaGroup[] = [];
  for (const g of rawGroups) {
    const groupName = g.name?.trim() || 'Models';
    const buckets: QuotaBucket[] = [];
    for (const b of g.buckets ?? []) {
      const id = b.id?.trim() || `${groupName.toLowerCase()}-${b.window ?? 'limit'}`;
      const win = (b.window ?? 'weekly').trim();
      const frac = Math.max(0, Math.min(1, Number(b.remaining_fraction ?? 1)));
      const remainingPct = Math.round(frac * 100);
      const usedPct = Math.max(0, Math.min(100, 100 - remainingPct));
      const resetTime = isValidResetIso(b.reset_time);
      const windowStartTime = resetTime
        ? new Date(Date.parse(resetTime) - windowDurationMs(win)).toISOString()
        : null;

      buckets.push({
        id,
        groupName,
        name: b.name?.trim() || (win === '5h' ? '5-Hour Limit' : 'Weekly Limit'),
        window: win,
        remainingPct,
        usedPct,
        resetTime,
        windowStartTime,
        windowTokens: 0,
        windowRequests: 0,
        windowCostUsd: 0,
      });
    }
    if (buckets.length > 0) {
      groups.push({
        name: groupName,
        description: g.description?.trim() ?? '',
        buckets,
      });
    }
  }
  return groups;
}

function matchesBucketFamily(bucketId: string, groupName: string, model: string): boolean {
  const b = `${bucketId} ${groupName}`.toLowerCase();
  const m = model.toLowerCase();
  if (b.includes('gemini')) return m.includes('gemini') || (!m.includes('claude') && !m.includes('gpt') && !m.startsWith('o3') && !m.startsWith('o4'));
  if (b.includes('3p') || b.includes('claude') || b.includes('gpt')) {
    return m.includes('claude') || m.includes('gpt') || m.startsWith('o3') || m.startsWith('o4');
  }
  return true;
}

function correlateWindowUsage(
  events: NormalizedUsageEvent[],
  bucketId: string,
  groupName: string,
  windowStartIso: string,
  windowEndIso: string,
): { totalTokens: number; requests: number; estimatedCostUsd: number; cacheSavingsUsd: number } {
  const startMs = Date.parse(windowStartIso);
  const endMs = Date.parse(windowEndIso);
  let totalTokens = 0;
  let requests = 0;
  let estimatedCostUsd = 0;
  let cacheSavingsUsd = 0;

  for (const ev of events) {
    const t = Date.parse(ev.timestamp);
    if (t < startMs || t > endMs) continue;
    if (!matchesBucketFamily(bucketId, groupName, ev.model)) continue;
    totalTokens += ev.totalTokens;
    requests++;
    estimatedCostUsd += ev.costUsd;
    cacheSavingsUsd += ev.cacheSavingsUsd;
  }

  return { totalTokens, requests, estimatedCostUsd, cacheSavingsUsd };
}

export function attachWindowStats(
  groups: QuotaGroup[],
  events: NormalizedUsageEvent[],
  nowMs: number,
): QuotaGroup[] {
  return groups.map((g) => ({
    ...g,
    buckets: g.buckets.map((b) => {
      if (!b.windowStartTime || !b.resetTime) {
        return { ...b, windowTokens: 0, windowRequests: 0, windowCostUsd: 0 };
      }
      const endIso = new Date(Math.min(nowMs, Date.parse(b.resetTime))).toISOString();
      const stats = correlateWindowUsage(events, b.id, b.groupName, b.windowStartTime, endIso);
      return {
        ...b,
        windowTokens: stats.totalTokens,
        windowRequests: stats.requests,
        windowCostUsd: stats.estimatedCostUsd,
      };
    }),
  }));
}

function readQuotaCache(dataDir?: string): StoredQuotaCache {
  const filePath = path.join(resolveDataDir(dataDir), QUOTA_FILE);
  try {
    if (!fs.existsSync(filePath)) {
      return { lastFetchedAt: null, cachedGroups: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<StoredQuotaCache>;
    return {
      lastFetchedAt: parsed.lastFetchedAt ?? null,
      cachedGroups: Array.isArray(parsed.cachedGroups) ? parsed.cachedGroups : [],
    };
  } catch {
    return { lastFetchedAt: null, cachedGroups: [] };
  }
}

function writeQuotaCache(cache: StoredQuotaCache, dataDir?: string): void {
  const dir = resolveDataDir(dataDir);
  const filePath = path.join(dir, QUOTA_FILE);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    // Non-fatal on read-only storage
  }
}

function hasExpiredCachedBucket(groups: QuotaGroup[], nowMs: number): boolean {
  for (const g of groups) {
    for (const b of g.buckets) {
      if (b.resetTime && Date.parse(b.resetTime) <= nowMs) return true;
    }
  }
  return false;
}

export async function fetchQuotaState(
  events: NormalizedUsageEvent[],
  options: {
    dataDir?: string;
    forceRefresh?: boolean;
    nonBlocking?: boolean;
    now?: Date;
    skipCli?: boolean;
  } = {},
): Promise<QuotaState> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const cache = readQuotaCache(options.dataDir);

  const cachedResponse = (syncing: boolean, reason?: string): QuotaState => ({
    available: cache.cachedGroups.length > 0,
    source: cache.cachedGroups.length > 0 ? 'cached' : 'unavailable',
    fetchedAt: cache.lastFetchedAt,
    syncing,
    unavailableReason: reason,
    groups: attachWindowStats(cache.cachedGroups, events, nowMs),
  });

  if (options.skipCli) {
    return cachedResponse(false);
  }

  if (inFlightCli) {
    return options.nonBlocking ? cachedResponse(true) : inFlightCli;
  }

  const lastMs = cache.lastFetchedAt ? Date.parse(cache.lastFetchedAt) : 0;
  const withinCooldown = cache.cachedGroups.length > 0 && nowMs - lastMs < COOLDOWN_MS;
  const expired = hasExpiredCachedBucket(cache.cachedGroups, nowMs);
  const recentAttempt = lastCliAttemptMs > 0 && nowMs - lastCliAttemptMs < MIN_ATTEMPT_GAP_MS;
  const recentError = lastCliError !== null && nowMs - lastCliAttemptMs < COOLDOWN_MS;

  if (!options.forceRefresh && (recentAttempt || recentError || (withinCooldown && !expired))) {
    return cachedResponse(false, recentError ? (lastCliError ?? undefined) : undefined);
  }

  lastCliAttemptMs = nowMs;
  inFlightCli = (async (): Promise<QuotaState> => {
    try {
      const bin = resolveAgyBinary();
      const { stdout } = await execFileAsync(bin, ['usage', '--json'], {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const freshGroups = parseAgyUsageJson(stdout);
      const fetchedAt = new Date().toISOString();
      writeQuotaCache({ lastFetchedAt: fetchedAt, cachedGroups: freshGroups }, options.dataDir);
      lastCliError = null;
      return {
        available: true,
        source: 'agy-cli',
        fetchedAt,
        syncing: false,
        groups: attachWindowStats(freshGroups, events, Date.now()),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const shortReason = /ENOENT|not recognized/i.test(msg)
        ? 'Install Antigravity CLI (agy >= 1.5.22) signed into a Pro/Ultra account to view live quota.'
        : 'Live quota unavailable (requires signed-in Antigravity CLI subscription account).';
      lastCliError = shortReason;
      return cachedResponse(false, shortReason);
    } finally {
      inFlightCli = null;
    }
  })();

  if (options.nonBlocking) {
    void inFlightCli.catch(() => {});
    return cachedResponse(true);
  }

  return inFlightCli;
}
