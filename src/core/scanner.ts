import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  calculateCostAndSavings,
  loadPricingState,
  parseModelLabel,
  PRICING_VERSION,
} from './pricing.js';
import type {
  ModelRate,
  NormalizedUsageEvent,
  RepeatedReadSignal,
  SurfaceKind,
} from './types.js';

export interface BrainRoot {
  surface: SurfaceKind;
  dir: string;
}

export function getDefaultBrainDirs(): BrainRoot[] {
  const gemini = path.join(os.homedir(), '.gemini');
  return [
    { surface: 'antigravity', dir: path.join(gemini, 'antigravity', 'brain') },
    { surface: 'ide', dir: path.join(gemini, 'antigravity-ide', 'brain') },
    { surface: 'cli', dir: path.join(gemini, 'antigravity-cli', 'brain') },
  ];
}

export function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function toLocalDateString(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso.slice(0, 10);
  return formatLocalDate(parsed);
}

interface RawToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface RawTranscriptLine {
  type?: string;
  source?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  content?: string;
  tool_calls?: RawToolCall[];
}

interface RawEventStub {
  eventId: string;
  timestamp: string;
  localDate: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  tools: string[];
  hadError: boolean;
}

interface CachedTranscript {
  mtimeMs: number;
  size: number;
  conversationId: string;
  surface: SurfaceKind;
  title: string;
  projectName: string;
  isSubagent: boolean;
  parentId: string | null;
  spawnedChildren: Array<{ childId: string; role: string }>;
  events: RawEventStub[];
  repeatedReads: Array<{ fileName: string; readCount: number; localDate: string; model: string }>;
}

const fileCache = new Map<string, CachedTranscript>();
const MAX_CACHE = 450;

export function clearScannerCache(): void {
  fileCache.clear();
}

function unquoteArg(val: unknown): string {
  if (typeof val !== 'string') return val == null ? '' : String(val);
  const t = val.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      const p = JSON.parse(t);
      if (typeof p === 'string') return p;
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
}

function extractTitle(raw: string, fallbackId: string): string {
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const text = (m?.[1] ?? raw)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return `Session ${fallbackId.slice(0, 8)}`;
  return text.length > 68 ? `${text.slice(0, 65)}...` : text;
}

function inferProjectName(paths: string[]): string {
  const counts = new Map<string, number>();
  for (const raw of paths) {
    const norm = raw.replace(/\\/g, '/');
    if (norm.includes('/.gemini/') || norm.includes('/AppData/') || norm.startsWith('/tmp/')) {
      continue;
    }
    const parts = norm.split('/').filter(Boolean);
    // Pick top-level workspace folder (e.g. D:/token_tracker/agy-flightdeck -> token_tracker, or /Users/me/proj -> proj)
    let proj = '';
    if (/^[a-zA-Z]:$/.test(parts[0] ?? '') && parts.length >= 2) {
      proj = parts[1];
    } else if (parts[0] === 'Users' || parts[0] === 'home') {
      proj = parts[2] ?? parts[1] ?? '';
    } else if (parts.length >= 1) {
      proj = parts[0];
    }
    if (proj && proj.length >= 2) {
      counts.set(proj, (counts.get(proj) ?? 0) + 1);
    }
  }
  let best = 'General';
  let bestCount = 0;
  for (const [name, c] of counts) {
    if (c > bestCount) {
      best = name;
      bestCount = c;
    }
  }
  return best;
}

function detectToolError(content?: string, status?: string): boolean {
  if (status && /error|fail/i.test(status)) return true;
  if (!content) return false;
  return (
    /Encountered error in tool execution/i.test(content) ||
    /Command exited with code [1-9]\d*/i.test(content) ||
    /"isError"\s*:\s*true/i.test(content)
  );
}

function parseTranscriptCached(
  filePath: string,
  conversationId: string,
  surface: SurfaceKind,
): CachedTranscript | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return null;
  }

  const hit = fileCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  let title = '';
  let isSubagent = false;
  let parentId: string | null = null;
  const spawnedChildren: Array<{ childId: string; role: string }> = [];
  const pendingSpawnRoles: string[] = [];
  const touchedPaths: string[] = [];
  const events: RawEventStub[] = [];

  // Track consecutive file reads without an edit in between (for Potential Waste detection)
  const streakByFile = new Map<string, { fileName: string; count: number; maxCount: number; lastDate: string; model: string }>();
  let lastModel = 'unknown';
  let lastEventIdx = -1;
  let evSeq = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: RawTranscriptLine;
    try {
      entry = JSON.parse(trimmed) as RawTranscriptLine;
    } catch {
      continue;
    }

    if (entry.type === 'USER_INPUT' && entry.content) {
      if (!title) {
        if (entry.source === 'SUBAGENT' || /<SUBAGENT_PROMPT|parent\s+conversation/i.test(entry.content)) {
          isSubagent = true;
          const pid = entry.content.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
          if (pid) parentId = pid[1];
        }
        title = extractTitle(entry.content, conversationId);
      }
      continue;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      const model =
        typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : lastModel;
      lastModel = model;
      const timestamp =
        typeof entry.created_at === 'string' && entry.created_at.trim()
          ? entry.created_at.trim()
          : new Date(st.mtimeMs).toISOString();
      const localDate = toLocalDateString(timestamp);

      const calls = entry.tool_calls ?? [];
      const toolNames: string[] = [];
      for (const tc of calls) {
        const name = tc.name ?? '';
        if (!name) continue;
        toolNames.push(name);
        if (name === 'invoke_subagent') {
          pendingSpawnRoles.push(unquoteArg(tc.args?.Role) || unquoteArg(tc.args?.TypeName) || 'Subagent');
        }
        const fp =
          unquoteArg(tc.args?.Path) ||
          unquoteArg(tc.args?.TargetFile) ||
          unquoteArg(tc.args?.AbsolutePath) ||
          unquoteArg(tc.args?.path);
        if (fp) {
          touchedPaths.push(fp);
          const normKey = fp.replace(/\\/g, '/').toLowerCase();
          const base = path.posix.basename(fp.replace(/\\/g, '/'));
          const n = name.toLowerCase();
          if (n === 'read_file' || n === 'view_file') {
            const cur = streakByFile.get(normKey) ?? {
              fileName: base,
              count: 0,
              maxCount: 0,
              lastDate: localDate,
              model,
            };
            cur.count++;
            if (cur.count > cur.maxCount) cur.maxCount = cur.count;
            cur.lastDate = localDate;
            cur.model = model;
            streakByFile.set(normKey, cur);
          } else if (n.includes('edit') || n.includes('write') || n.includes('replace')) {
            // Reset unedited read streak when file is edited
            const cur = streakByFile.get(normKey);
            if (cur) cur.count = 0;
          }
        }
      }

      if (typeof entry.input_tokens === 'number' || typeof entry.output_tokens === 'number') {
        const inputTokens = Math.max(0, Number(entry.input_tokens ?? 0));
        const cacheReadTokens = Math.max(0, Number(entry.cache_read_tokens ?? 0));
        const outputTokens = Math.max(0, Number(entry.output_tokens ?? 0));
        events.push({
          eventId: `${conversationId.slice(0, 8)}-${++evSeq}`,
          timestamp,
          localDate,
          model,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          tools: toolNames,
          hadError: false,
        });
        lastEventIdx = events.length - 1;
      }
      continue;
    }

    if (entry.type === 'GENERIC' || entry.type === 'TOOL_RESULT') {
      if (lastEventIdx >= 0 && detectToolError(entry.content, entry.status)) {
        events[lastEventIdx].hadError = true;
      }
      if (pendingSpawnRoles.length > 0 && entry.content && /Created the following subagent/i.test(entry.content)) {
        const idMatches = Array.from(
          entry.content.matchAll(
            /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi,
          ),
        );
        const ids =
          idMatches.length > 0
            ? idMatches.map((m) => m[1])
            : Array.from(
                entry.content.matchAll(
                  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
                ),
              ).map((m) => m[1]);
        const seen = new Set<string>();
        for (const childId of ids) {
          if (seen.has(childId) || pendingSpawnRoles.length === 0) continue;
          seen.add(childId);
          spawnedChildren.push({ childId, role: pendingSpawnRoles.shift() || 'Subagent' });
        }
      }
    }
  }

  const repeatedReads: CachedTranscript['repeatedReads'] = [];
  for (const s of streakByFile.values()) {
    if (s.maxCount >= 4) {
      repeatedReads.push({
        fileName: s.fileName,
        readCount: s.maxCount,
        localDate: s.lastDate,
        model: s.model,
      });
    }
  }

  const parsed: CachedTranscript = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    conversationId,
    surface,
    title: title || `Session ${conversationId.slice(0, 8)}`,
    projectName: inferProjectName(touchedPaths),
    isSubagent,
    parentId,
    spawnedChildren,
    events,
    repeatedReads,
  };

  if (fileCache.size >= MAX_CACHE) {
    const oldest = fileCache.keys().next().value;
    if (oldest) fileCache.delete(oldest);
  }
  fileCache.set(filePath, parsed);
  return parsed;
}

export interface ScanResult {
  events: NormalizedUsageEvent[];
  repeatedReads: RepeatedReadSignal[];
  scannedFiles: number;
  usingCustomPricing: boolean;
  pricingVersion: string;
}

export function scanAntigravityTranscripts(
  brainDirs: BrainRoot[] = getDefaultBrainDirs(),
): ScanResult {
  const { table, usingCustom } = loadPricingState();
  const parsedList: CachedTranscript[] = [];
  let scannedFiles = 0;

  for (const root of brainDirs) {
    if (!fs.existsSync(root.dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = path.join(root.dir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(tPath)) continue;
      scannedFiles++;
      const parsed = parseTranscriptCached(tPath, ent.name, root.surface);
      if (parsed) parsedList.push(parsed);
    }
  }

  // Link child subagents to their root parent session for multi-agent cost attribution
  const byId = new Map(parsedList.map((p) => [p.conversationId, p]));
  const parentInfo = new Map<string, { parentId: string; role: string }>();
  for (const p of parsedList) {
    for (const ch of p.spawnedChildren) {
      parentInfo.set(ch.childId, { parentId: p.conversationId, role: ch.role });
    }
  }

  const events: NormalizedUsageEvent[] = [];
  const repeatedReads: RepeatedReadSignal[] = [];

  for (const p of parsedList) {
    const link = parentInfo.get(p.conversationId);
    const parentConvId = link?.parentId ?? p.parentId;
    const parentConv = parentConvId ? byId.get(parentConvId) : undefined;
    const rootSessionId = parentConv ? parentConv.conversationId : p.conversationId;
    const sessionTitle = parentConv ? parentConv.title : p.title;
    const projectName = p.projectName !== 'General' ? p.projectName : (parentConv?.projectName ?? 'General');
    const isSubagent = p.isSubagent || Boolean(link);
    const agentRole = isSubagent ? (link?.role ?? 'Subagent') : 'Main Agent';

    for (const rr of p.repeatedReads) {
      repeatedReads.push({
        sessionId: rootSessionId,
        sessionTitle,
        fileName: rr.fileName,
        readCount: rr.readCount,
        localDate: rr.localDate,
        surface: p.surface,
        model: rr.model,
      });
    }

    for (const stub of p.events) {
      const { display, effort } = parseModelLabel(stub.model);
      const { costUsd, cacheSavingsUsd } = calculateCostAndSavings(
        stub.model,
        stub.inputTokens,
        stub.cacheReadTokens,
        stub.outputTokens,
        table,
      );
      events.push({
        eventId: stub.eventId,
        timestamp: stub.timestamp,
        localDate: stub.localDate,
        surface: p.surface,
        agent: 'antigravity',
        conversationId: p.conversationId,
        rootSessionId,
        isSubagent,
        agentRole,
        sessionTitle,
        projectName,
        model: stub.model,
        modelDisplay: display,
        effort,
        inputTokens: stub.inputTokens,
        cacheReadTokens: stub.cacheReadTokens,
        outputTokens: stub.outputTokens,
        totalTokens: stub.inputTokens + stub.cacheReadTokens + stub.outputTokens,
        contextTokens: stub.inputTokens + stub.cacheReadTokens,
        costUsd,
        cacheSavingsUsd,
        costType: 'calculated',
        pricingVersion: PRICING_VERSION,
        tools: stub.tools,
        hadError: stub.hadError,
      });
    }
  }

  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  return {
    events,
    repeatedReads,
    scannedFiles,
    usingCustomPricing: usingCustom,
    pricingVersion: PRICING_VERSION,
  };
}

export function getRateTableSnapshot(): Record<string, ModelRate> {
  return loadPricingState().table;
}
