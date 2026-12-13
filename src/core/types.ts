export type DataProvenance = 'reported' | 'calculated' | 'estimated' | 'inferred' | 'unavailable';

export type SurfaceKind = 'antigravity' | 'ide' | 'cli';

export type PeriodType = 'today' | 'week' | 'month' | 'all' | 'date';

export interface ModelRate {
  input: number;
  cacheRead: number;
  output: number;
}

export interface NormalizedUsageEvent {
  eventId: string;
  timestamp: string;
  localDate: string;
  surface: SurfaceKind;
  agent: 'antigravity';
  conversationId: string;
  rootSessionId: string;
  isSubagent: boolean;
  agentRole: string;
  sessionTitle: string;
  projectName: string;
  model: string;
  modelDisplay: string;
  effort: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  contextTokens: number;
  costUsd: number;
  cacheSavingsUsd: number;
  costType: 'calculated';
  pricingVersion: string;
  tools: string[];
  hadError: boolean;
}

export interface RepeatedReadSignal {
  sessionId: string;
  sessionTitle: string;
  fileName: string;
  readCount: number;
  localDate: string;
  surface: SurfaceKind;
  model: string;
}

export interface UsageSummary {
  totalRequests: number;
  totalSessions: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
  cacheHitRate: number;
  errorRate: number;
}

export interface CacheWarmth {
  status: 'warm' | 'cooling' | 'cold' | 'none';
  lastRequestAt?: string;
  idleMinutes: number;
  sessionTitle?: string;
  contextTokens: number;
}

export interface CacheRadar {
  cacheHitRate: number;
  savedUsd: number;
  coldDropCount: number;
  coldDropTokens: number;
  coldDropExtraUsd: number;
  warmth: CacheWarmth;
}

export interface TrackerSettings {
  dailyBudgetEnabled: boolean;
  dailyBudgetUsd: number;
}

export interface QuotaBucket {
  id: string;
  groupName: string;
  name: string;
  window: '5h' | 'weekly' | string;
  remainingPct: number;
  usedPct: number;
  resetTime: string | null;
  windowStartTime: string | null;
  windowTokens: number;
  windowRequests: number;
  windowCostUsd: number;
}

export interface QuotaGroup {
  name: string;
  description: string;
  buckets: QuotaBucket[];
}

export interface QuotaState {
  available: boolean;
  source: 'agy-cli' | 'cached' | 'unavailable';
  fetchedAt: string | null;
  syncing?: boolean;
  unavailableReason?: string;
  groups: QuotaGroup[];
}

export interface DailyTargetStatus {
  enabled: boolean;
  todayCostUsd: number;
  targetUsd: number;
  pct: number;
  remainingUsd: number;
  status: 'safe' | 'warn' | 'over';
}

export interface ForecastSummary {
  available: boolean;
  basisDays: number;
  dailyAvgUsd: number;
  projectedMonthlyUsd: number;
  lowMonthlyUsd: number;
  highMonthlyUsd: number;
  provenance: 'estimated';
}

export interface ModelBreakdown {
  model: string;
  modelDisplay: string;
  effort: string;
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  cacheHitRate: number;
  errorRate: number;
  avgTokensPerReq: number;
  avgCostPerReq: number;
  sharePct: number;
}

export interface ProjectBreakdown {
  projectName: string;
  provenance: 'inferred';
  sessions: number;
  requests: number;
  totalTokens: number;
  estimatedCostUsd: number;
  sharePct: number;
}

export interface DateBreakdown {
  date: string;
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
}

export interface SessionBreakdown {
  sessionId: string;
  title: string;
  projectName: string;
  surface: SurfaceKind;
  lastActive: string;
  models: string[];
  requests: number;
  subagentCount: number;
  totalTokens: number;
  peakContextTokens: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
  mainCostUsd: number;
  subagentCostUsd: number;
}

export interface WasteFinding {
  id: string;
  kind: 'cold_cache' | 'repeated_reads' | 'error_loop' | 'context_bloat';
  title: string;
  confidence: 'high' | 'medium' | 'low';
  tokensInvolved: number;
  estimatedCostUsd: number;
  evidence: string;
  recommendation: string;
  caveat: string;
}

export interface UsageQuery {
  period?: PeriodType;
  date?: string;
  model?: string;
  surface?: 'all' | SurfaceKind;
  topLimit?: number;
  now?: Date;
  dataDir?: string;
  brainDirs?: Array<{ surface: SurfaceKind; dir: string }>;
}

export interface UsageReport {
  query: {
    period: PeriodType;
    date: string | null;
    model: string;
    surface: 'all' | SurfaceKind;
    startDate: string | null;
    endDate: string | null;
  };
  generatedAt: string;
  pricingVersion: string;
  usingCustomPricing: boolean;
  scannedFiles: number;
  availableModels: string[];
  availableSurfaces: SurfaceKind[];
  summary: UsageSummary;
  cacheRadar: CacheRadar;
  dailyTarget: DailyTargetStatus;
  forecast: ForecastSummary;
  byModel: ModelBreakdown[];
  byProject: ProjectBreakdown[];
  byDate: DateBreakdown[];
  sessions: SessionBreakdown[];
  insights: WasteFinding[];
  quota: QuotaState;
  settings: TrackerSettings;
}

export interface InspectorTurn {
  turnIndex: number;
  timestamp: string;
  agentRole: string;
  isSubagent: boolean;
  modelDisplay: string;
  contextTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  costUsd: number;
  tools: string[];
  hadError: boolean;
  isCompaction: boolean;
}

export interface SessionInspectorData {
  found: boolean;
  sessionId: string;
  title: string;
  projectName: string;
  surface: SurfaceKind;
  totalRequests: number;
  totalTokens: number;
  peakContextTokens: number;
  estimatedCostUsd: number;
  mainCostUsd: number;
  subagentCostUsd: number;
  cacheHitRate: number;
  compactionCount: number;
  turns: InspectorTurn[];
}
