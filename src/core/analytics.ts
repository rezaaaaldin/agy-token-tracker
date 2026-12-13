import { calculateCostAndSavings } from './pricing.js';
import { fetchQuotaState } from './quota.js';
import {
  formatLocalDate,
  getDefaultBrainDirs,
  getRateTableSnapshot,
  scanAntigravityTranscripts,
} from './scanner.js';
import { readTrackerSettings } from './settings.js';
import type {
  CacheRadar,
  CacheWarmth,
  DailyTargetStatus,
  DateBreakdown,
  ForecastSummary,
  InspectorTurn,
  ModelBreakdown,
  NormalizedUsageEvent,
  PeriodType,
  ProjectBreakdown,
  QuotaState,
  RepeatedReadSignal,
  SessionBreakdown,
  SessionInspectorData,
  SurfaceKind,
  UsageQuery,
  UsageReport,
  UsageSummary,
  WasteFinding,
} from './types.js';

const EMPTY_QUOTA: QuotaState = {
  available: false,
  source: 'unavailable',
  fetchedAt: null,
  groups: [],
};

function addDays(base: Date, delta: number): Date {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  d.setDate(d.getDate() + delta);
  return d;
}

function resolveBounds(
  period: PeriodType,
  specificDate: string | undefined,
  now: Date,
): { startDate: string | null; endDate: string | null; resolvedDate: string | null } {
  const today = formatLocalDate(now);
  switch (period) {
    case 'today':
      return { startDate: today, endDate: today, resolvedDate: today };
    case 'week':
      return { startDate: formatLocalDate(addDays(now, -6)), endDate: today, resolvedDate: null };
    case 'month':
      return { startDate: formatLocalDate(addDays(now, -29)), endDate: today, resolvedDate: null };
    case 'date': {
      const valid = specificDate && /^\d{4}-\d{2}-\d{2}$/.test(specificDate) ? specificDate : today;
      return { startDate: valid, endDate: valid, resolvedDate: valid };
    }
    case 'all':
    default:
      return { startDate: null, endDate: null, resolvedDate: null };
  }
}

function computeCacheWarmth(allEvents: NormalizedUsageEvent[], now: Date): CacheWarmth {
  if (allEvents.length === 0) {
    return { status: 'none', idleMinutes: 0, contextTokens: 0 };
  }
  const latest = allEvents[allEvents.length - 1];
  const ageMin = Math.max(0, (now.getTime() - Date.parse(latest.timestamp)) / 60_000);
  const rounded = Number(ageMin.toFixed(1));
  const status: CacheWarmth['status'] =
    ageMin <= 3 ? 'warm' : ageMin <= 7 ? 'cooling' : 'cold';
  return {
    status,
    lastRequestAt: latest.timestamp,
    idleMinutes: rounded,
    sessionTitle: latest.sessionTitle,
    contextTokens: latest.contextTokens,
  };
}

function computeForecast(allEvents: NormalizedUsageEvent[], now: Date): ForecastSummary {
  // Baseline 7-day moving average over the last 7 calendar days
  const start7 = formatLocalDate(addDays(now, -6));
  const today = formatLocalDate(now);
  const dailyTotals = new Map<string, number>();

  for (const ev of allEvents) {
    if (ev.localDate >= start7 && ev.localDate <= today) {
      dailyTotals.set(ev.localDate, (dailyTotals.get(ev.localDate) ?? 0) + ev.costUsd);
    }
  }

  const activeDays = dailyTotals.size;
  if (activeDays < 2) {
    return {
      available: false,
      basisDays: activeDays,
      dailyAvgUsd: 0,
      projectedMonthlyUsd: 0,
      lowMonthlyUsd: 0,
      highMonthlyUsd: 0,
      provenance: 'estimated',
    };
  }

  const sum7 = Array.from(dailyTotals.values()).reduce((a, b) => a + b, 0);
  // Divide by span of days (up to 7) since first active day inside window for an honest run-rate
  const earliest = Array.from(dailyTotals.keys()).sort()[0];
  const spanDays = Math.max(
    2,
    Math.min(7, Math.round((Date.parse(`${today}T00:00:00`) - Date.parse(`${earliest}T00:00:00`)) / 86_400_000) + 1),
  );
  const dailyAvg = sum7 / spanDays;
  const projected = dailyAvg * 30;
  return {
    available: true,
    basisDays: spanDays,
    dailyAvgUsd: dailyAvg,
    projectedMonthlyUsd: projected,
    lowMonthlyUsd: projected * 0.75,
    highMonthlyUsd: projected * 1.25,
    provenance: 'estimated',
  };
}

function detectPotentialWaste(
  filtered: NormalizedUsageEvent[],
  repeatedReads: RepeatedReadSignal[],
): {
  findings: WasteFinding[];
  coldDropCount: number;
  coldDropTokens: number;
  coldDropExtraUsd: number;
} {
  const rateTable = getRateTableSnapshot();
  const findings: WasteFinding[] = [];

  // Group events by conversationId in chronological order
  const byConv = new Map<string, NormalizedUsageEvent[]>();
  for (const ev of filtered) {
    const arr = byConv.get(ev.conversationId) ?? [];
    arr.push(ev);
    byConv.set(ev.conversationId, arr);
  }

  let coldDropCount = 0;
  let coldDropTokens = 0;
  let coldDropExtraUsd = 0;
  let worstColdSession = '';
  let worstColdTokens = 0;

  let bloatTurnCount = 0;
  let bloatTokens = 0;
  let bloatCostUsd = 0;
  let worstBloatSession = '';
  let peakBloatCtx = 0;

  let errorLoopSessions = 0;
  let errorTurnsTotal = 0;
  let errorTokensTotal = 0;
  let errorCostTotal = 0;
  let worstErrSession = '';
  let worstErrCount = 0;

  for (const evs of byConv.values()) {
    let errCount = 0;
    let errTok = 0;
    let errUsd = 0;

    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i];
      const prev = i > 0 ? evs[i - 1] : null;

      // 1. Cold-Cache Drop ("Cache Tax"): large fresh input (>40k) when cache read fell below 10% after prior warm turn
      const hitFrac = ev.contextTokens > 0 ? ev.cacheReadTokens / ev.contextTokens : 0;
      if (prev && prev.contextTokens >= 40_000 && ev.inputTokens >= 40_000 && hitFrac < 0.1) {
        const { coldPenaltyPerToken } = calculateCostAndSavings(ev.model, 0, 0, 0, rateTable);
        const extra = ev.inputTokens * coldPenaltyPerToken;
        coldDropCount++;
        coldDropTokens += ev.inputTokens;
        coldDropExtraUsd += extra;
        if (ev.inputTokens > worstColdTokens) {
          worstColdTokens = ev.inputTokens;
          worstColdSession = ev.sessionTitle;
        }
      }

      // 2. Heavy Context Bloat turns (>180k context per request)
      if (ev.contextTokens >= 180_000) {
        bloatTurnCount++;
        bloatTokens += ev.contextTokens;
        bloatCostUsd += ev.costUsd;
        if (ev.contextTokens > peakBloatCtx) {
          peakBloatCtx = ev.contextTokens;
          worstBloatSession = ev.sessionTitle;
        }
      }

      // 3. Error / retry tracking
      if (ev.hadError) {
        errCount++;
        errTok += ev.totalTokens;
        errUsd += ev.costUsd;
      }
    }

    if (errCount >= 3) {
      errorLoopSessions++;
      errorTurnsTotal += errCount;
      errorTokensTotal += errTok;
      errorCostTotal += errUsd;
      if (errCount > worstErrCount) {
        worstErrCount = errCount;
        worstErrSession = evs[0].sessionTitle;
      }
    }
  }

  if (coldDropCount > 0) {
    findings.push({
      id: 'waste-cold-cache',
      kind: 'cold_cache',
      title: `Cold-Cache Drops (${coldDropCount} ${coldDropCount === 1 ? 'turn' : 'turns'})`,
      confidence: 'high',
      tokensInvolved: coldDropTokens,
      estimatedCostUsd: coldDropExtraUsd,
      evidence: `${coldDropCount} large-context requests (>40K tokens) dropped below 10% cache read. Largest: "${worstColdSession}".`,
      recommendation: 'Run /compact or start a fresh session after long idle pauses instead of sending into a cold 100K+ thread.',
      caveat: 'Cache expiry depends on server-side TTL, idle gaps, or model switches mid-session.',
    });
  }

  if (bloatTurnCount >= 3) {
    findings.push({
      id: 'waste-context-bloat',
      kind: 'context_bloat',
      title: `Heavy Context Turns (${bloatTurnCount} requests >180K)`,
      confidence: 'medium',
      tokensInvolved: bloatTokens,
      estimatedCostUsd: bloatCostUsd,
      evidence: `Peak context reached ${Math.round(peakBloatCtx / 1000)}K tokens in "${worstBloatSession}".`,
      recommendation: 'Use /compact once a thread exceeds ~150K context to keep per-turn overhead lean.',
      caveat: 'Large refactors can legitimately require wide context; review whether older turns were still needed.',
    });
  }

  if (errorLoopSessions > 0) {
    findings.push({
      id: 'waste-error-loops',
      kind: 'error_loop',
      title: `Error & Retry Loops (${errorTurnsTotal} failed tool turns)`,
      confidence: 'medium',
      tokensInvolved: errorTokensTotal,
      estimatedCostUsd: errorCostTotal,
      evidence: `${errorLoopSessions} ${errorLoopSessions === 1 ? 'session had' : 'sessions had'} 3+ tool/command errors (max ${worstErrCount} in "${worstErrSession}").`,
      recommendation: 'Check failing build/test commands or missing sandbox permissions early to avoid repeated retries.',
      caveat: 'Iterative test-driven debugging naturally produces expected failures before passing.',
    });
  }

  if (repeatedReads.length > 0) {
    const sorted = [...repeatedReads].sort((a, b) => b.readCount - a.readCount);
    const top = sorted[0];
    const totalExtraReads = sorted.reduce((s, r) => s + (r.readCount - 1), 0);
    findings.push({
      id: 'waste-repeated-reads',
      kind: 'repeated_reads',
      title: `Repeated File Reads (${sorted.length} ${sorted.length === 1 ? 'file' : 'files'})`,
      confidence: 'low',
      tokensInvolved: totalExtraReads * 2500, // conservative metadata estimate (~2.5k tok/read)
      estimatedCostUsd: 0,
      evidence: `"${top.fileName}" was read ${top.readCount}× without an edit in between ("${top.sessionTitle}").`,
      recommendation: 'Point the agent to specific line ranges or keep key architecture notes in a short summary.',
      caveat: 'Multiple reads can be valid verification checks across different line slices.',
    });
  }

  return { findings, coldDropCount, coldDropTokens, coldDropExtraUsd };
}

export function aggregateUsageReport(
  allEvents: NormalizedUsageEvent[],
  allRepeatedReads: RepeatedReadSignal[],
  scannedFiles: number,
  usingCustomPricing: boolean,
  pricingVersion: string,
  query: UsageQuery = {},
  quota: QuotaState = EMPTY_QUOTA,
): UsageReport {
  const now = query.now ?? new Date();
  const period: PeriodType = query.date ? 'date' : (query.period ?? 'today');
  const modelFilter = (query.model ?? 'all').trim() || 'all';
  const surfaceFilter = query.surface ?? 'all';
  const topLimit = Math.max(1, Math.min(50, query.topLimit ?? 15));
  const settings = readTrackerSettings(query.dataDir);

  const { startDate, endDate, resolvedDate } = resolveBounds(period, query.date, now);
  const todayStr = formatLocalDate(now);

  const availableModelsSet = new Set<string>();
  const availableSurfacesSet = new Set<SurfaceKind>();
  let todayCostUsd = 0;

  for (const ev of allEvents) {
    availableModelsSet.add(ev.model);
    availableSurfacesSet.add(ev.surface);
    if (ev.localDate === todayStr) todayCostUsd += ev.costUsd;
  }

  const filtered = allEvents.filter((ev) => {
    if (startDate && ev.localDate < startDate) return false;
    if (endDate && ev.localDate > endDate) return false;
    if (modelFilter.toLowerCase() !== 'all' && ev.model.toLowerCase() !== modelFilter.toLowerCase()) {
      return false;
    }
    if (surfaceFilter !== 'all' && ev.surface !== surfaceFilter) return false;
    return true;
  });

  const filteredReads = allRepeatedReads.filter((r) => {
    if (startDate && r.localDate < startDate) return false;
    if (endDate && r.localDate > endDate) return false;
    if (modelFilter.toLowerCase() !== 'all' && r.model.toLowerCase() !== modelFilter.toLowerCase()) {
      return false;
    }
    if (surfaceFilter !== 'all' && r.surface !== surfaceFilter) return false;
    return true;
  });

  const summary: UsageSummary = {
    totalRequests: 0,
    totalSessions: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    cacheSavingsUsd: 0,
    cacheHitRate: 0,
    errorRate: 0,
  };

  let errorCount = 0;
  const rootSessionSet = new Set<string>();

  const modelMap = new Map<
    string,
    ModelBreakdown & { errors: number }
  >();
  const projectMap = new Map<
    string,
    ProjectBreakdown & { sessionSet: Set<string> }
  >();
  const dateMap = new Map<string, DateBreakdown>();
  const sessionMap = new Map<
    string,
    Omit<SessionBreakdown, 'models' | 'subagentCount' | 'cacheHitRate'> & {
      modelSet: Set<string>;
      subagentIds: Set<string>;
      inputSum: number;
      cacheSum: number;
    }
  >();

  for (const ev of filtered) {
    summary.totalRequests++;
    summary.inputTokens += ev.inputTokens;
    summary.cacheReadTokens += ev.cacheReadTokens;
    summary.outputTokens += ev.outputTokens;
    summary.totalTokens += ev.totalTokens;
    summary.estimatedCostUsd += ev.costUsd;
    summary.cacheSavingsUsd += ev.cacheSavingsUsd;
    if (ev.hadError) errorCount++;
    rootSessionSet.add(ev.rootSessionId);

    // By Model
    let m = modelMap.get(ev.model);
    if (!m) {
      m = {
        model: ev.model,
        modelDisplay: ev.modelDisplay,
        effort: ev.effort,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        cacheHitRate: 0,
        errorRate: 0,
        avgTokensPerReq: 0,
        avgCostPerReq: 0,
        sharePct: 0,
        errors: 0,
      };
      modelMap.set(ev.model, m);
    }
    m.requests++;
    m.inputTokens += ev.inputTokens;
    m.cacheReadTokens += ev.cacheReadTokens;
    m.outputTokens += ev.outputTokens;
    m.totalTokens += ev.totalTokens;
    m.estimatedCostUsd += ev.costUsd;
    if (ev.hadError) m.errors++;

    // By Project (inferred)
    let p = projectMap.get(ev.projectName);
    if (!p) {
      p = {
        projectName: ev.projectName,
        provenance: 'inferred',
        sessions: 0,
        requests: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        sharePct: 0,
        sessionSet: new Set(),
      };
      projectMap.set(ev.projectName, p);
    }
    p.sessionSet.add(ev.rootSessionId);
    p.requests++;
    p.totalTokens += ev.totalTokens;
    p.estimatedCostUsd += ev.costUsd;

    // By Date
    let d = dateMap.get(ev.localDate);
    if (!d) {
      d = {
        date: ev.localDate,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        cacheSavingsUsd: 0,
      };
      dateMap.set(ev.localDate, d);
    }
    d.requests++;
    d.inputTokens += ev.inputTokens;
    d.cacheReadTokens += ev.cacheReadTokens;
    d.outputTokens += ev.outputTokens;
    d.totalTokens += ev.totalTokens;
    d.estimatedCostUsd += ev.costUsd;
    d.cacheSavingsUsd += ev.cacheSavingsUsd;

    // By Root Session (with Main vs Subagent cost attribution)
    let s = sessionMap.get(ev.rootSessionId);
    if (!s) {
      s = {
        sessionId: ev.rootSessionId,
        title: ev.sessionTitle,
        projectName: ev.projectName,
        surface: ev.surface,
        lastActive: ev.timestamp,
        requests: 0,
        totalTokens: 0,
        peakContextTokens: 0,
        estimatedCostUsd: 0,
        mainCostUsd: 0,
        subagentCostUsd: 0,
        modelSet: new Set(),
        subagentIds: new Set(),
        inputSum: 0,
        cacheSum: 0,
      };
      sessionMap.set(ev.rootSessionId, s);
    }
    s.requests++;
    s.totalTokens += ev.totalTokens;
    s.inputSum += ev.inputTokens;
    s.cacheSum += ev.cacheReadTokens;
    if (ev.contextTokens > s.peakContextTokens) s.peakContextTokens = ev.contextTokens;
    s.estimatedCostUsd += ev.costUsd;
    if (ev.isSubagent) {
      s.subagentCostUsd += ev.costUsd;
      s.subagentIds.add(ev.conversationId);
    } else {
      s.mainCostUsd += ev.costUsd;
    }
    s.modelSet.add(ev.effort ? `${ev.modelDisplay} · ${ev.effort}` : ev.modelDisplay);
    if (ev.timestamp > s.lastActive) s.lastActive = ev.timestamp;
  }

  summary.totalSessions = rootSessionSet.size;
  const totalInAll = summary.inputTokens + summary.cacheReadTokens;
  summary.cacheHitRate = totalInAll > 0 ? Number(((summary.cacheReadTokens / totalInAll) * 100).toFixed(1)) : 0;
  summary.errorRate = summary.totalRequests > 0 ? Number(((errorCount / summary.totalRequests) * 100).toFixed(1)) : 0;

  const byModel: ModelBreakdown[] = Array.from(modelMap.values())
    .map(({ errors, ...m }) => {
      const mIn = m.inputTokens + m.cacheReadTokens;
      return {
        ...m,
        cacheHitRate: mIn > 0 ? Number(((m.cacheReadTokens / mIn) * 100).toFixed(1)) : 0,
        errorRate: m.requests > 0 ? Number(((errors / m.requests) * 100).toFixed(1)) : 0,
        avgTokensPerReq: m.requests > 0 ? Math.round(m.totalTokens / m.requests) : 0,
        avgCostPerReq: m.requests > 0 ? m.estimatedCostUsd / m.requests : 0,
        sharePct:
          summary.estimatedCostUsd > 0
            ? Number(((m.estimatedCostUsd / summary.estimatedCostUsd) * 100).toFixed(1))
            : summary.totalTokens > 0
              ? Number(((m.totalTokens / summary.totalTokens) * 100).toFixed(1))
              : 0,
      };
    })
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd);

  const byProject: ProjectBreakdown[] = Array.from(projectMap.values())
    .map(({ sessionSet, ...p }) => ({
      ...p,
      sessions: sessionSet.size,
      sharePct:
        summary.estimatedCostUsd > 0
          ? Number(((p.estimatedCostUsd / summary.estimatedCostUsd) * 100).toFixed(1))
          : 0,
    }))
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd)
    .slice(0, 10);

  const byDate = Array.from(dateMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  const sessions: SessionBreakdown[] = Array.from(sessionMap.values())
    .map(({ modelSet, subagentIds, inputSum, cacheSum, ...s }) => {
      const totIn = inputSum + cacheSum;
      return {
        ...s,
        models: Array.from(modelSet),
        subagentCount: subagentIds.size,
        cacheHitRate: totIn > 0 ? Number(((cacheSum / totIn) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd)
    .slice(0, topLimit);

  const waste = detectPotentialWaste(filtered, filteredReads);
  const cacheRadar: CacheRadar = {
    cacheHitRate: summary.cacheHitRate,
    savedUsd: summary.cacheSavingsUsd,
    coldDropCount: waste.coldDropCount,
    coldDropTokens: waste.coldDropTokens,
    coldDropExtraUsd: waste.coldDropExtraUsd,
    warmth: computeCacheWarmth(allEvents, now),
  };

  const pct = settings.dailyBudgetUsd > 0 ? Math.round((todayCostUsd / settings.dailyBudgetUsd) * 100) : 0;
  const dailyTarget: DailyTargetStatus = {
    enabled: settings.dailyBudgetEnabled,
    todayCostUsd,
    targetUsd: settings.dailyBudgetUsd,
    pct,
    remainingUsd: Math.max(0, settings.dailyBudgetUsd - todayCostUsd),
    status: pct >= 100 ? 'over' : pct >= 75 ? 'warn' : 'safe',
  };

  return {
    query: {
      period,
      date: resolvedDate,
      model: modelFilter,
      surface: surfaceFilter,
      startDate,
      endDate,
    },
    generatedAt: now.toISOString(),
    pricingVersion,
    usingCustomPricing,
    scannedFiles,
    availableModels: Array.from(availableModelsSet).sort(),
    availableSurfaces: Array.from(availableSurfacesSet).sort(),
    summary,
    cacheRadar,
    dailyTarget,
    forecast: computeForecast(allEvents, now),
    byModel,
    byProject,
    byDate,
    sessions,
    insights: waste.findings,
    quota,
    settings,
  };
}

export function buildUsageReport(query: UsageQuery = {}): UsageReport {
  const scan = scanAntigravityTranscripts(query.brainDirs ?? getDefaultBrainDirs());
  return aggregateUsageReport(
    scan.events,
    scan.repeatedReads,
    scan.scannedFiles,
    scan.usingCustomPricing,
    scan.pricingVersion,
    query,
    EMPTY_QUOTA,
  );
}

export async function buildUsageReportAsync(
  query: UsageQuery & {
    forceRefreshQuota?: boolean;
    nonBlockingQuota?: boolean;
    skipQuotaCli?: boolean;
  } = {},
): Promise<UsageReport> {
  const scan = scanAntigravityTranscripts(query.brainDirs ?? getDefaultBrainDirs());
  const quota = await fetchQuotaState(scan.events, {
    dataDir: query.dataDir,
    forceRefresh: query.forceRefreshQuota,
    nonBlocking: query.nonBlockingQuota,
    now: query.now,
    skipCli: query.skipQuotaCli,
  });
  return aggregateUsageReport(
    scan.events,
    scan.repeatedReads,
    scan.scannedFiles,
    scan.usingCustomPricing,
    scan.pricingVersion,
    query,
    quota,
  );
}

export function buildSessionInspector(
  sessionId: string,
  brainDirs = getDefaultBrainDirs(),
): SessionInspectorData {
  const scan = scanAntigravityTranscripts(brainDirs);
  const evs = scan.events.filter((e) => e.rootSessionId === sessionId || e.conversationId === sessionId);
  if (evs.length === 0) {
    return {
      found: false,
      sessionId,
      title: 'Session not found',
      projectName: 'General',
      surface: 'antigravity',
      totalRequests: 0,
      totalTokens: 0,
      peakContextTokens: 0,
      estimatedCostUsd: 0,
      mainCostUsd: 0,
      subagentCostUsd: 0,
      cacheHitRate: 0,
      compactionCount: 0,
      turns: [],
    };
  }

  let totalTokens = 0;
  let peakContextTokens = 0;
  let estimatedCostUsd = 0;
  let mainCostUsd = 0;
  let subagentCostUsd = 0;
  let inputSum = 0;
  let cacheSum = 0;
  let compactionCount = 0;
  let prevMainCtx = 0;

  const turns: InspectorTurn[] = evs.map((ev, i) => {
    totalTokens += ev.totalTokens;
    inputSum += ev.inputTokens;
    cacheSum += ev.cacheReadTokens;
    if (ev.contextTokens > peakContextTokens) peakContextTokens = ev.contextTokens;
    estimatedCostUsd += ev.costUsd;
    if (ev.isSubagent) subagentCostUsd += ev.costUsd;
    else mainCostUsd += ev.costUsd;

    // Detect context compaction / reset when main-agent context drops >35% from a >50k peak
    let isCompaction = false;
    if (!ev.isSubagent) {
      if (prevMainCtx >= 50_000 && ev.contextTokens < prevMainCtx * 0.65) {
        isCompaction = true;
        compactionCount++;
      }
      prevMainCtx = ev.contextTokens;
    }

    const hitRate =
      ev.contextTokens > 0 ? Number(((ev.cacheReadTokens / ev.contextTokens) * 100).toFixed(1)) : 0;

    return {
      turnIndex: i + 1,
      timestamp: ev.timestamp,
      agentRole: ev.agentRole,
      isSubagent: ev.isSubagent,
      modelDisplay: ev.effort ? `${ev.modelDisplay} · ${ev.effort}` : ev.modelDisplay,
      contextTokens: ev.contextTokens,
      inputTokens: ev.inputTokens,
      cacheReadTokens: ev.cacheReadTokens,
      outputTokens: ev.outputTokens,
      cacheHitRate: hitRate,
      costUsd: ev.costUsd,
      tools: ev.tools,
      hadError: ev.hadError,
      isCompaction,
    };
  });

  const totIn = inputSum + cacheSum;
  return {
    found: true,
    sessionId,
    title: evs[0].sessionTitle,
    projectName: evs[0].projectName,
    surface: evs[0].surface,
    totalRequests: evs.length,
    totalTokens,
    peakContextTokens,
    estimatedCostUsd,
    mainCostUsd,
    subagentCostUsd,
    cacheHitRate: totIn > 0 ? Number(((cacheSum / totIn) * 100).toFixed(1)) : 0,
    compactionCount,
    turns,
  };
}
