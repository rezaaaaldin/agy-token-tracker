import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { formatCompact, formatNumber, formatUsd, reportToCsv } from '../core/format.js';
import type {
  PeriodType,
  QuotaBucket,
  QuotaGroup,
  SessionInspectorData,
  SurfaceKind,
  UsageReport,
} from '../core/types.js';

const app = new App({ name: 'Token Tracker', version: '2.1.0' }, {});

type TabId = 'overview' | 'breakdown' | 'insights';

let currentReport: UsageReport | null = null;
let lastSig = '';
let activeTab: TabId = 'overview';
let chartMode: 'tokens' | 'cost' = 'tokens';
let showUntouchedGroups = false;
let pollInFlight = false;
let quotaRefreshing = false;
let targetEditorOpen = false;
const autoRefreshedResets = new Set<string>();

const queryState: {
  period: PeriodType;
  date: string;
  model: string;
  surface: 'all' | SurfaceKind;
} = {
  period: 'today',
  date: '',
  model: 'all',
  surface: 'all',
};

const el = {
  periodCaption: document.getElementById('period-caption')!,
  btnExport: document.getElementById('btn-export')!,
  btnRefresh: document.getElementById('btn-refresh')!,
  periodPills: Array.from(document.querySelectorAll<HTMLButtonElement>('.pill')),
  dateInput: document.getElementById('date-input') as HTMLInputElement,
  modelSelect: document.getElementById('model-select') as HTMLSelectElement,
  surfaceSelect: document.getElementById('surface-select') as HTMLSelectElement,
  tabs: Array.from(document.querySelectorAll<HTMLButtonElement>('.nav-tab')),
  panels: {
    overview: document.getElementById('panel-overview')!,
    breakdown: document.getElementById('panel-breakdown')!,
    insights: document.getElementById('panel-insights')!,
  },
  insightsBadge: document.getElementById('insights-badge')!,
  errorBanner: document.getElementById('error-banner')!,
  quotaSynced: document.getElementById('quota-synced')!,
  btnRefreshQuota: document.getElementById('btn-refresh-quota')!,
  quotaGroups: document.getElementById('quota-groups')!,
  btnToggleUntouched: document.getElementById('btn-toggle-untouched')!,
  quotaEmpty: document.getElementById('quota-empty')!,
  kpiRequests: document.getElementById('kpi-requests')!,
  kpiSessions: document.getElementById('kpi-sessions')!,
  kpiInput: document.getElementById('kpi-input')!,
  kpiCache: document.getElementById('kpi-cache')!,
  kpiOutput: document.getElementById('kpi-output')!,
  kpiTotal: document.getElementById('kpi-total')!,
  kpiCost: document.getElementById('kpi-cost')!,
  kpiSaved: document.getElementById('kpi-saved')!,
  warmthPill: document.getElementById('warmth-pill')!,
  cacheBar: document.getElementById('cache-bar') as HTMLProgressElement,
  radarHit: document.getElementById('radar-hit')!,
  radarSaved: document.getElementById('radar-saved')!,
  radarCold: document.getElementById('radar-cold')!,
  btnEditTarget: document.getElementById('btn-edit-target')!,
  targetView: document.getElementById('target-view')!,
  targetSummary: document.getElementById('target-summary')!,
  targetPct: document.getElementById('target-pct')!,
  targetBar: document.getElementById('target-bar') as HTMLProgressElement,
  targetEditor: document.getElementById('target-editor')!,
  customBudget: document.getElementById('custom-budget') as HTMLInputElement,
  btnSaveBudget: document.getElementById('btn-save-budget')!,
  btnToggleBudget: document.getElementById('btn-toggle-budget')!,
  forecastVal: document.getElementById('forecast-val')!,
  chartCard: document.getElementById('chart-card')!,
  chartRange: document.getElementById('chart-range')!,
  chartModeTokens: document.getElementById('chart-mode-tokens')!,
  chartModeCost: document.getElementById('chart-mode-cost')!,
  dailyChart: document.getElementById('daily-chart')!,
  chartLegend: document.getElementById('chart-legend')!,
  modelCount: document.getElementById('model-count')!,
  modelList: document.getElementById('model-list')!,
  modelEmpty: document.getElementById('model-empty')!,
  projectCount: document.getElementById('project-count')!,
  projectList: document.getElementById('project-list')!,
  projectEmpty: document.getElementById('project-empty')!,
  sessionCount: document.getElementById('session-count')!,
  sessionList: document.getElementById('session-list')!,
  sessionEmpty: document.getElementById('session-empty')!,
  insightsList: document.getElementById('insights-list')!,
  insightsEmpty: document.getElementById('insights-empty')!,
  pricingBadge: document.getElementById('pricing-badge')!,
  toast: document.getElementById('toast')!,
  inspectorDialog: document.getElementById('inspector-dialog') as HTMLDialogElement,
  inspectorTitle: document.getElementById('inspector-title')!,
  inspectorMeta: document.getElementById('inspector-meta')!,
  inspectorKpis: document.getElementById('inspector-kpis')!,
  inspectorCompactions: document.getElementById('inspector-compactions')!,
  contextCurve: document.getElementById('context-curve')!,
  inspectorTurnCount: document.getElementById('inspector-turn-count')!,
  inspectorTurns: document.getElementById('inspector-turns')!,
};

let toastTimer: number | undefined;
function showToast(msg: string): void {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.toast.hidden = true;
  }, 2400);
}

function showError(msg: string | null): void {
  el.errorBanner.hidden = !msg;
  el.errorBanner.textContent = msg ?? '';
}

function periodCaption(report: UsageReport): string {
  const { period, date, startDate, endDate } = report.query;
  if (period === 'today') return `Today (${startDate})`;
  if (period === 'date') return `Date ${date}`;
  if (period === 'week') return `7D (${startDate} – ${endDate})`;
  if (period === 'month') return `30D (${startDate} – ${endDate})`;
  return 'All Time';
}

function setActiveTab(next: TabId): void {
  activeTab = next;
  for (const t of el.tabs) {
    const selected = t.dataset.tab === next;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
  }
  el.panels.overview.hidden = next !== 'overview';
  el.panels.breakdown.hidden = next !== 'breakdown';
  el.panels.insights.hidden = next !== 'insights';
}

function formatCountdown(resetIso: string | null, nowMs = Date.now()): string {
  if (!resetIso) return 'Full · ready';
  const diffMs = Date.parse(resetIso) - nowMs;
  if (!Number.isFinite(diffMs)) return 'Ready';
  if (diffMs <= 0) return 'Resetting soon…';
  const totalMin = Math.max(1, Math.ceil(diffMs / 60_000));
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days >= 1) return `Resets in ${days}d ${hours}h`;
  if (hours >= 1) return `Resets in ${hours}h ${String(mins).padStart(2, '0')}m`;
  return `Resets in ${mins}m`;
}

function formatRelativeAge(iso: string | null, nowMs = Date.now()): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const sec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (sec < 45) return 'Synced just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `Synced ${min}m ago`;
  const hr = Math.round(min / 60);
  return `Synced ${hr}h ago`;
}

function bucketLabel(b: QuotaBucket): string {
  if (b.window === '5h') return '5-Hour Limit';
  if (b.window === 'weekly') return 'Weekly Limit';
  return b.name;
}

function remainingTone(remainingPct: number): { text: string; bar: string } {
  if (remainingPct <= 10) return { text: 'is-bad', bar: 'bar-coral' };
  if (remainingPct <= 30) return { text: 'is-warn', bar: 'bar-amber' };
  return { text: 'is-good', bar: 'bar-emerald' };
}

function isGroupActive(g: QuotaGroup): boolean {
  return g.buckets.some((b) => b.resetTime !== null || b.usedPct > 0);
}

function renderQuota(report: UsageReport): void {
  const q = report.quota;
  const syncing = Boolean(q.syncing) || quotaRefreshing;
  el.btnRefreshQuota.classList.toggle('is-spinning', syncing);
  el.quotaSynced.textContent = syncing
    ? 'Syncing…'
    : q.fetchedAt
      ? formatRelativeAge(q.fetchedAt)
      : '';
  el.quotaGroups.replaceChildren();

  if (!q.available || q.groups.length === 0) {
    el.btnToggleUntouched.hidden = true;
    el.quotaEmpty.hidden = false;
    el.quotaEmpty.textContent = syncing
      ? 'Syncing live Antigravity quota…'
      : q.unavailableReason ||
        'Install Antigravity CLI (agy >= 1.5.22) signed into a Pro/Ultra account to view live quota.';
    return;
  }

  el.quotaEmpty.hidden = true;
  const activeGroups = q.groups.filter(isGroupActive);
  const untouchedGroups = q.groups.filter((g) => !isGroupActive(g));
  const primaryGroups = activeGroups.length > 0 ? activeGroups : q.groups.slice(0, 1);
  const secondaryGroups = activeGroups.length > 0 ? untouchedGroups : q.groups.slice(1);
  const visibleGroups = showUntouchedGroups ? [...primaryGroups, ...secondaryGroups] : primaryGroups;

  const frag = document.createDocumentFragment();
  for (const g of visibleGroups) {
    const groupWrap = document.createElement('div');
    groupWrap.className = 'quota-group';

    const title = document.createElement('div');
    title.className = 'quota-group-name';
    title.textContent = g.name;
    groupWrap.appendChild(title);

    for (const b of g.buckets) {
      const tone = remainingTone(b.remainingPct);
      const row = document.createElement('div');
      row.className = 'quota-bucket';

      const top = document.createElement('div');
      top.className = 'quota-bucket-top';

      const lbl = document.createElement('span');
      lbl.className = 'quota-bucket-label';
      lbl.textContent = bucketLabel(b);

      const pcts = document.createElement('span');
      pcts.className = 'quota-bucket-pcts';
      const leftPct = document.createElement('span');
      leftPct.className = `quota-left ${tone.text}`;
      leftPct.textContent = `${b.remainingPct}% left`;
      const usedMuted = document.createElement('span');
      usedMuted.className = 'quota-used-muted';
      usedMuted.textContent = `${b.usedPct}% used`;
      pcts.append(leftPct, usedMuted);
      top.append(lbl, pcts);

      const bar = document.createElement('progress');
      bar.className = `bar ${tone.bar}`;
      bar.max = 100;
      bar.value = b.remainingPct;
      bar.setAttribute('aria-label', `${g.name} ${bucketLabel(b)} remaining`);

      const meta = document.createElement('div');
      meta.className = 'quota-bucket-meta';

      const countdown = document.createElement('span');
      if (b.resetTime) countdown.dataset.resetIso = b.resetTime;
      countdown.textContent = formatCountdown(b.resetTime);

      const spend = document.createElement('span');
      spend.textContent =
        b.windowRequests > 0
          ? `${formatCompact(b.windowTokens)} tok · ${formatUsd(b.windowCostUsd)}`
          : b.resetTime
            ? 'Tracking window'
            : '';

      meta.append(countdown, spend);
      row.append(top, bar, meta);
      groupWrap.appendChild(row);
    }

    frag.appendChild(groupWrap);
  }
  el.quotaGroups.appendChild(frag);

  if (secondaryGroups.length > 0) {
    el.btnToggleUntouched.hidden = false;
    el.btnToggleUntouched.textContent = showUntouchedGroups
      ? 'Hide untouched groups'
      : `Show ${secondaryGroups.length} untouched ${secondaryGroups.length === 1 ? 'group' : 'groups'}`;
  } else {
    el.btnToggleUntouched.hidden = true;
  }
}

function tickCountdowns(): void {
  if (!currentReport?.quota.available) return;
  const nowMs = Date.now();
  el.quotaSynced.textContent = currentReport.quota.fetchedAt
    ? formatRelativeAge(currentReport.quota.fetchedAt, nowMs)
    : '';

  let shouldAutoRefresh = false;
  for (const node of document.querySelectorAll<HTMLElement>('[data-reset-iso]')) {
    const iso = node.dataset.resetIso ?? null;
    node.textContent = formatCountdown(iso, nowMs);
    if (iso) {
      const resetMs = Date.parse(iso);
      if (Number.isFinite(resetMs) && nowMs >= resetMs + 5000 && !autoRefreshedResets.has(iso)) {
        autoRefreshedResets.add(iso);
        shouldAutoRefresh = true;
      }
    }
  }
  if (shouldAutoRefresh && !document.hidden) {
    void refreshQuota(true);
  }
}

function renderChart(report: UsageReport): void {
  const days = report.byDate.slice(-14);
  if (days.length <= 1) {
    el.chartCard.hidden = true;
    return;
  }
  el.chartCard.hidden = false;
  el.chartRange.textContent = `${days[0].date} – ${days[days.length - 1].date}`;
  el.chartModeTokens.classList.toggle('active', chartMode === 'tokens');
  el.chartModeTokens.setAttribute('aria-pressed', String(chartMode === 'tokens'));
  el.chartModeCost.classList.toggle('active', chartMode === 'cost');
  el.chartModeCost.setAttribute('aria-pressed', String(chartMode === 'cost'));
  el.chartLegend.hidden = chartMode !== 'tokens';

  el.dailyChart.replaceChildren();
  const maxVal = Math.max(
    0.0001,
    ...days.map((d) => (chartMode === 'tokens' ? d.totalTokens : d.estimatedCostUsd)),
  );
  const frag = document.createDocumentFragment();

  for (const d of days) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bar-col';
    btn.title = `${d.date}: ${formatCompact(d.totalTokens)} tok (${d.requests} req · ${formatUsd(d.estimatedCostUsd)})`;
    btn.setAttribute('aria-label', `Filter date ${d.date}`);
    btn.addEventListener('click', () => {
      queryState.period = 'date';
      queryState.date = d.date;
      void fetchUsage(true);
    });

    const val = chartMode === 'tokens' ? d.totalTokens : d.estimatedCostUsd;
    const totalPct = Math.max(4, Math.round((val / maxVal) * 86));

    const stack = document.createElement('div');
    stack.className = 'bar-stack';
    stack.style.height = `${totalPct}%`;

    if (chartMode === 'tokens') {
      const denom = Math.max(1, d.totalTokens);
      const outP = (d.outputTokens / denom) * 100;
      const inP = (d.inputTokens / denom) * 100;
      const cacheP = Math.max(0, 100 - outP - inP);

      const segOut = document.createElement('div');
      segOut.className = 'seg-output';
      segOut.style.height = `${outP}%`;
      const segIn = document.createElement('div');
      segIn.className = 'seg-input';
      segIn.style.height = `${inP}%`;
      const segCache = document.createElement('div');
      segCache.className = 'seg-cache';
      segCache.style.height = `${cacheP}%`;
      stack.append(segOut, segIn, segCache);
    } else {
      const segCost = document.createElement('div');
      segCost.className = 'seg-cost';
      segCost.style.height = '100%';
      stack.appendChild(segCost);
    }

    const lbl = document.createElement('span');
    lbl.className = 'bar-label';
    lbl.textContent = d.date.slice(5);

    btn.append(stack, lbl);
    frag.appendChild(btn);
  }
  el.dailyChart.appendChild(frag);
}

function renderBreakdown(report: UsageReport): void {
  // Models
  el.modelCount.textContent = `${report.byModel.length} ${report.byModel.length === 1 ? 'model' : 'models'}`;
  el.modelList.replaceChildren();
  el.modelEmpty.hidden = report.byModel.length > 0;
  const mFrag = document.createDocumentFragment();

  for (const m of report.byModel) {
    const li = document.createElement('li');
    li.className = 'bk-row';

    const top = document.createElement('div');
    top.className = 'bk-top';
    const name = document.createElement('span');
    name.className = 'bk-name';
    name.textContent = m.effort ? `${m.modelDisplay} · ${m.effort}` : m.modelDisplay;
    const cost = document.createElement('span');
    cost.className = 'bk-cost';
    cost.textContent = formatUsd(m.estimatedCostUsd);
    top.append(name, cost);

    const meta = document.createElement('div');
    meta.className = 'bk-meta';
    const left = document.createElement('span');
    left.textContent = `${formatNumber(m.requests)} req · ${formatCompact(m.totalTokens)} tok · avg ${formatCompact(m.avgTokensPerReq)}/req`;
    const right = document.createElement('span');
    right.textContent = `${m.cacheHitRate}% cache${m.errorRate > 0 ? ` · ${m.errorRate}% err` : ''}`;
    meta.append(left, right);

    const track = document.createElement('div');
    track.className = 'share-track';
    const fill = document.createElement('div');
    fill.className = 'share-fill';
    fill.style.width = `${Math.max(2, m.sharePct)}%`;
    track.appendChild(fill);

    li.append(top, meta, track);
    mFrag.appendChild(li);
  }
  el.modelList.appendChild(mFrag);

  // Projects (Inferred)
  el.projectCount.textContent = `${report.byProject.length} ${report.byProject.length === 1 ? 'project' : 'projects'}`;
  el.projectList.replaceChildren();
  el.projectEmpty.hidden = report.byProject.length > 0;
  const pFrag = document.createDocumentFragment();

  for (const p of report.byProject) {
    const li = document.createElement('li');
    li.className = 'bk-row';

    const top = document.createElement('div');
    top.className = 'bk-top';
    const name = document.createElement('span');
    name.className = 'bk-name';
    name.textContent = p.projectName;
    const cost = document.createElement('span');
    cost.className = 'bk-cost';
    cost.textContent = formatUsd(p.estimatedCostUsd);
    top.append(name, cost);

    const meta = document.createElement('div');
    meta.className = 'bk-meta';
    const left = document.createElement('span');
    left.textContent = `${p.sessions} ${p.sessions === 1 ? 'session' : 'sessions'} · ${formatNumber(p.requests)} req · ${formatCompact(p.totalTokens)} tok`;
    const right = document.createElement('span');
    right.textContent = `${p.sharePct}%`;
    meta.append(left, right);

    const track = document.createElement('div');
    track.className = 'share-track';
    const fill = document.createElement('div');
    fill.className = 'share-fill';
    fill.style.width = `${Math.max(2, p.sharePct)}%`;
    track.appendChild(fill);

    li.append(top, meta, track);
    pFrag.appendChild(li);
  }
  el.projectList.appendChild(pFrag);

  // Sessions with Multi-Agent attribution + click to open Session Inspector
  el.sessionCount.textContent = `${report.sessions.length} shown`;
  el.sessionList.replaceChildren();
  el.sessionEmpty.hidden = report.sessions.length > 0;
  const sFrag = document.createDocumentFragment();

  for (const s of report.sessions) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bk-btn';
    btn.setAttribute('aria-label', `Inspect session ${s.title}`);
    btn.addEventListener('click', () => void openSessionInspector(s.sessionId));

    const top = document.createElement('div');
    top.className = 'bk-top';
    const name = document.createElement('span');
    name.className = 'bk-name';
    name.textContent = s.title;
    const cost = document.createElement('span');
    cost.className = 'bk-cost';
    cost.textContent = formatUsd(s.estimatedCostUsd);
    top.append(name, cost);

    const meta = document.createElement('div');
    meta.className = 'bk-meta';
    const subStr = s.subagentCount > 0 ? ` · +${s.subagentCount} sub` : '';
    const left = document.createElement('span');
    left.textContent = `${s.projectName} · ${s.requests} req · peak ${formatCompact(s.peakContextTokens)} ctx${subStr}`;
    const right = document.createElement('span');
    right.textContent = `${s.cacheHitRate}% cache`;
    meta.append(left, right);

    // Main vs Subagent cost attribution split bar
    const track = document.createElement('div');
    track.className = 'share-track';
    const totalC = Math.max(0.00001, s.estimatedCostUsd);
    const mainPct = Math.round((s.mainCostUsd / totalC) * 100);
    const subPct = Math.max(0, 100 - mainPct);
    const mainFill = document.createElement('div');
    mainFill.className = 'share-fill';
    mainFill.style.width = `${mainPct}%`;
    track.appendChild(mainFill);
    if (subPct > 0) {
      const subFill = document.createElement('div');
      subFill.className = 'share-fill-sub';
      subFill.style.width = `${subPct}%`;
      track.appendChild(subFill);
    }

    btn.append(top, meta, track);
    li.appendChild(btn);
    sFrag.appendChild(li);
  }
  el.sessionList.appendChild(sFrag);
}

function renderInsights(report: UsageReport): void {
  const count = report.insights.length;
  el.insightsBadge.hidden = count === 0;
  el.insightsBadge.textContent = String(count);

  el.insightsList.replaceChildren();
  el.insightsEmpty.hidden = count > 0;
  const frag = document.createDocumentFragment();

  for (const f of report.insights) {
    const li = document.createElement('li');
    li.className = 'insight-item';

    const top = document.createElement('div');
    top.className = 'insight-top';
    const title = document.createElement('span');
    title.className = 'insight-title';
    title.textContent = f.title;
    const badge = document.createElement('span');
    badge.className = `conf-badge conf-${f.confidence}`;
    badge.textContent = `${f.confidence} conf`;
    top.append(title, badge);

    const ev = document.createElement('div');
    ev.className = 'insight-evidence';
    const tokPart = f.tokensInvolved > 0 ? ` (~${formatCompact(f.tokensInvolved)} tok${f.estimatedCostUsd > 0 ? `, ${formatUsd(f.estimatedCostUsd)}` : ''})` : '';
    ev.textContent = `${f.evidence}${tokPart}`;

    const rec = document.createElement('div');
    rec.className = 'insight-rec';
    rec.textContent = `Try: ${f.recommendation}`;

    const cav = document.createElement('div');
    cav.className = 'insight-caveat';
    cav.textContent = `Note: ${f.caveat}`;

    li.append(top, ev, rec, cav);
    frag.appendChild(li);
  }
  el.insightsList.appendChild(frag);
  el.pricingBadge.textContent = report.usingCustomPricing
    ? `Custom pricing`
    : `Rate card ${report.pricingVersion}`;
}

function renderContextCurveSvg(data: SessionInspectorData): void {
  el.contextCurve.replaceChildren();
  const mainTurns = data.turns.filter((t) => !t.isSubagent);
  const series = mainTurns.length > 0 ? mainTurns : data.turns;
  if (series.length === 0) {
    el.contextCurve.textContent = 'No turns recorded.';
    return;
  }

  const NS = 'http://www.w3.org/2000/svg';
  const W = 560;
  const H = 104;
  const padX = 12;
  const padY = 12;
  const maxCtx = Math.max(10_000, ...series.map((t) => t.contextTokens));

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'curve-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Context window growth curve peaking at ${formatCompact(maxCtx)} tokens`);

  const pts: Array<[number, number]> = series.map((t, idx) => {
    const x =
      series.length === 1
        ? W / 2
        : padX + (idx / (series.length - 1)) * (W - padX * 2);
    const y = H - padY - (t.contextTokens / maxCtx) * (H - padY * 2);
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });

  // Area fill under curve
  if (pts.length > 1) {
    const areaD =
      `M ${pts[0][0]} ${H - padY} ` +
      pts.map(([x, y]) => `L ${x} ${y}`).join(' ') +
      ` L ${pts[pts.length - 1][0]} ${H - padY} Z`;
    const area = document.createElementNS(NS, 'path');
    area.setAttribute('d', areaD);
    area.setAttribute('fill', 'rgba(167, 139, 250, 0.14)');
    svg.appendChild(area);

    const lineD = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x} ${y}`).join(' ');
    const line = document.createElementNS(NS, 'path');
    line.setAttribute('d', lineD);
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', '#a78bfa');
    line.setAttribute('stroke-width', '2');
    svg.appendChild(line);
  }

  // Highlight compaction drops in emerald and errors in coral
  series.forEach((t, idx) => {
    if (!t.isCompaction && !t.hadError && series.length > 25) return;
    const [x, y] = pts[idx];
    const dot = document.createElementNS(NS, 'circle');
    dot.setAttribute('cx', String(x));
    dot.setAttribute('cy', String(y));
    dot.setAttribute('r', t.isCompaction ? '4.5' : '2.8');
    dot.setAttribute('fill', t.isCompaction ? '#34d399' : t.hadError ? '#f07167' : '#a78bfa');
    svg.appendChild(dot);
  });

  el.contextCurve.appendChild(svg);
}

async function openSessionInspector(sessionId: string): Promise<void> {
  el.inspectorTitle.textContent = 'Loading session...';
  el.inspectorMeta.textContent = '';
  el.inspectorKpis.replaceChildren();
  el.contextCurve.replaceChildren();
  el.inspectorTurns.replaceChildren();
  el.inspectorDialog.showModal();

  try {
    const res = await app.callServerTool({
      name: 'get_session_inspector',
      arguments: { sessionId },
    });
    const data = res.structuredContent as unknown as SessionInspectorData | undefined;
    if (!data || !data.found) {
      el.inspectorTitle.textContent = 'Session not found';
      return;
    }

    el.inspectorTitle.textContent = data.title;
    el.inspectorMeta.textContent = `${data.projectName} · ${data.surface} · ${data.totalRequests} turns`;

    const kpis: Array<[string, string]> = [
      ['API-Eq Value', formatUsd(data.estimatedCostUsd)],
      ['Peak Context', formatCompact(data.peakContextTokens)],
      ['Main / Sub', `${formatUsd(data.mainCostUsd)} / ${formatUsd(data.subagentCostUsd)}`],
    ];
    for (const [label, value] of kpis) {
      const box = document.createElement('div');
      box.className = 'kpi-card';
      const l = document.createElement('span');
      l.className = 'kpi-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'stat-val';
      v.textContent = value;
      box.append(l, v);
      el.inspectorKpis.appendChild(box);
    }

    el.inspectorCompactions.textContent =
      data.compactionCount > 0
        ? `${data.compactionCount} compaction ${data.compactionCount === 1 ? 'drop' : 'drops'} detected`
        : `Peak ${formatCompact(data.peakContextTokens)} tok`;
    renderContextCurveSvg(data);

    el.inspectorTurnCount.textContent = `Showing latest ${Math.min(24, data.turns.length)} of ${data.turns.length}`;
    const frag = document.createDocumentFragment();
    for (const t of data.turns.slice(-24).reverse()) {
      const li = document.createElement('li');
      li.className = 'turn-item';

      const idx = document.createElement('span');
      idx.className = 'turn-idx';
      idx.textContent = `#${t.turnIndex}`;

      const det = document.createElement('span');
      det.className = 'turn-detail';
      const tags: string[] = [];
      if (t.isSubagent) tags.push(t.agentRole);
      if (t.isCompaction) tags.push('COMPACT');
      if (t.hadError) tags.push('ERR');
      const toolsStr = t.tools.length > 0 ? ` · ${t.tools.slice(0, 2).join(', ')}` : '';
      det.textContent = `${tags.length ? `[${tags.join('·')}] ` : ''}${formatCompact(t.contextTokens)} ctx (${t.cacheHitRate}% cache)${toolsStr}`;

      const cost = document.createElement('span');
      cost.className = 'turn-cost';
      cost.textContent = formatUsd(t.costUsd);

      li.append(idx, det, cost);
      frag.appendChild(li);
    }
    el.inspectorTurns.appendChild(frag);
  } catch (err) {
    el.inspectorTitle.textContent = 'Inspector error';
    el.inspectorMeta.textContent = String(err);
  }
}

function renderReport(report: UsageReport): void {
  currentReport = report;
  showError(null);

  // Sync filter controls
  queryState.period = report.query.period;
  queryState.model = report.query.model;
  queryState.surface = report.query.surface;
  queryState.date = report.query.period === 'date' && report.query.date ? report.query.date : '';

  el.periodCaption.textContent = periodCaption(report);
  for (const p of el.periodPills) {
    const active = p.dataset.period === queryState.period;
    p.classList.toggle('active', active);
    p.setAttribute('aria-pressed', String(active));
  }
  el.dateInput.value = queryState.date;
  el.surfaceSelect.value = queryState.surface;

  const prevModel = queryState.model;
  el.modelSelect.replaceChildren();
  const allOpt = document.createElement('option');
  allOpt.value = 'all';
  allOpt.textContent = 'All models';
  el.modelSelect.appendChild(allOpt);
  for (const m of report.availableModels) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    el.modelSelect.appendChild(opt);
  }
  el.modelSelect.value = prevModel;

  // Overview KPIs
  const s = report.summary;
  el.kpiRequests.textContent = formatNumber(s.totalRequests);
  el.kpiSessions.textContent = `${s.totalSessions} ${s.totalSessions === 1 ? 'session' : 'sessions'}${s.errorRate > 0 ? ` · ${s.errorRate}% err` : ''}`;
  el.kpiInput.textContent = formatCompact(s.inputTokens);
  el.kpiInput.title = formatNumber(s.inputTokens);
  el.kpiCache.textContent = `Cache ${formatCompact(s.cacheReadTokens)} (${s.cacheHitRate}%)`;
  el.kpiOutput.textContent = formatCompact(s.outputTokens);
  el.kpiOutput.title = formatNumber(s.outputTokens);
  el.kpiTotal.textContent = `Total ${formatCompact(s.totalTokens)}`;
  el.kpiCost.textContent = formatUsd(s.estimatedCostUsd);
  el.kpiSaved.textContent = `Saved ${formatUsd(report.cacheRadar.savedUsd)} via cache`;

  // Prompt Cache Radar
  const cr = report.cacheRadar;
  el.cacheBar.value = Math.min(100, Math.round(cr.cacheHitRate));
  el.radarHit.textContent = `${cr.cacheHitRate}%`;
  el.radarSaved.textContent = formatUsd(cr.savedUsd);
  el.radarCold.textContent =
    cr.coldDropCount > 0 ? `${cr.coldDropCount} (${formatUsd(cr.coldDropExtraUsd)})` : '0';
  el.radarCold.className = cr.coldDropCount > 0 ? 'stat-val is-warn' : 'stat-val';

  const w = cr.warmth;
  el.warmthPill.className = `warmth-pill is-${w.status}`;
  if (w.status === 'none') {
    el.warmthPill.textContent = 'No recent session';
  } else {
    const label = w.status === 'warm' ? 'Warm' : w.status === 'cooling' ? 'Cooling' : 'Cold';
    const age = w.idleMinutes < 1 ? '<1m ago' : `${Math.round(w.idleMinutes)}m ago`;
    el.warmthPill.textContent = `● ${label} · ${age}`;
  }

  // Daily Target & Forecast
  const dt = report.dailyTarget;
  el.targetView.hidden = !dt.enabled;
  el.btnToggleBudget.textContent = dt.enabled ? 'Disable' : 'Enable';
  el.customBudget.value = String(dt.targetUsd);
  if (dt.enabled) {
    el.targetSummary.textContent = `Today: ${formatUsd(dt.todayCostUsd)} / ${formatUsd(dt.targetUsd)}`;
    el.targetPct.textContent = `${dt.pct}%`;
    el.targetBar.value = Math.min(100, dt.pct);
    el.targetBar.className = `bar ${dt.status === 'over' ? 'bar-coral' : dt.status === 'warn' ? 'bar-amber' : 'bar-emerald'}`;
  }

  const fc = report.forecast;
  el.forecastVal.textContent = fc.available
    ? `${formatUsd(fc.lowMonthlyUsd)} – ${formatUsd(fc.highMonthlyUsd)} / mo`
    : 'Needs ≥2 active days';

  renderQuota(report);
  renderChart(report);
  renderBreakdown(report);
  renderInsights(report);
}

function reportSignature(r: UsageReport): string {
  return JSON.stringify({
    q: r.query,
    s: r.summary,
    c: r.cacheRadar,
    t: r.dailyTarget,
    f: r.forecast,
    ins: r.insights.length,
    quota: {
      a: r.quota.available,
      src: r.quota.source,
      sync: Boolean(r.quota.syncing),
      at: r.quota.fetchedAt,
      b: r.quota.groups.flatMap((g) =>
        g.buckets.map((b) => [b.id, b.remainingPct, b.resetTime, b.windowTokens]),
      ),
    },
  });
}

function currentQueryArgs(): Record<string, unknown> {
  const args: Record<string, unknown> = {
    period: queryState.period,
    model: queryState.model,
    surface: queryState.surface,
    topLimit: 15,
  };
  if (queryState.period === 'date' && queryState.date) args.date = queryState.date;
  return args;
}

async function fetchUsage(force = false): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({
      name: 'get_token_usage',
      arguments: currentQueryArgs(),
    });
    const report = res.structuredContent as unknown as UsageReport | undefined;
    if (report && report.summary) {
      const sig = reportSignature(report);
      if (force || sig !== lastSig) {
        lastSig = sig;
        renderReport(report);
      }
    }
  } catch (err) {
    showError(`Failed to load usage: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    pollInFlight = false;
  }
}

async function refreshQuota(silent = false): Promise<void> {
  if (quotaRefreshing) return;
  quotaRefreshing = true;
  el.btnRefreshQuota.classList.add('is-spinning');
  try {
    const res = await app.callServerTool({
      name: 'refresh_quota',
      arguments: currentQueryArgs(),
    });
    const report = res.structuredContent as unknown as UsageReport | undefined;
    if (report && report.summary) {
      lastSig = reportSignature(report);
      renderReport(report);
      if (!silent) {
        showToast(report.quota.available ? 'Antigravity quota refreshed' : 'Live quota unavailable');
      }
    }
  } catch {
    if (!silent) showToast('Could not refresh quota');
  } finally {
    quotaRefreshing = false;
    el.btnRefreshQuota.classList.remove('is-spinning');
  }
}

async function saveBudget(patch: { dailyBudgetEnabled?: boolean; dailyBudgetUsd?: number }): Promise<void> {
  try {
    await app.callServerTool({
      name: 'save_tracker_settings',
      arguments: patch,
    });
    targetEditorOpen = false;
    el.targetEditor.hidden = true;
    el.btnEditTarget.setAttribute('aria-expanded', 'false');
    await fetchUsage(true);
    showToast('Daily target saved');
  } catch {
    showToast('Could not save settings');
  }
}

// Wire tab navigation (click + Left/Right arrow keys per ARIA tab pattern)
el.tabs.forEach((tab, idx) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab as TabId;
    setActiveTab(target);
  });
  tab.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + el.tabs.length) % el.tabs.length;
      const nextTab = el.tabs[nextIdx];
      nextTab.focus();
      setActiveTab(nextTab.dataset.tab as TabId);
    }
  });
});

el.btnRefreshQuota.addEventListener('click', () => void refreshQuota(false));
el.btnToggleUntouched.addEventListener('click', () => {
  showUntouchedGroups = !showUntouchedGroups;
  if (currentReport) renderQuota(currentReport);
});

for (const pill of el.periodPills) {
  pill.addEventListener('click', () => {
    const p = pill.dataset.period as PeriodType | undefined;
    if (!p) return;
    queryState.period = p;
    queryState.date = '';
    void fetchUsage(true);
  });
}

el.dateInput.addEventListener('change', () => {
  if (el.dateInput.value) {
    queryState.period = 'date';
    queryState.date = el.dateInput.value;
  } else {
    queryState.period = 'today';
    queryState.date = '';
  }
  void fetchUsage(true);
});

el.modelSelect.addEventListener('change', () => {
  queryState.model = el.modelSelect.value || 'all';
  void fetchUsage(true);
});

el.surfaceSelect.addEventListener('change', () => {
  queryState.surface = (el.surfaceSelect.value as 'all' | SurfaceKind) || 'all';
  void fetchUsage(true);
});

el.btnRefresh.addEventListener('click', () => void fetchUsage(true));

el.btnExport.addEventListener('click', async () => {
  if (!currentReport) return;
  const csv = reportToCsv(currentReport);
  try {
    await navigator.clipboard.writeText(csv);
    showToast('CSV report copied to clipboard');
  } catch {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `token-tracker-${currentReport.query.period}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Downloaded CSV report');
  }
});

el.chartModeTokens.addEventListener('click', () => {
  chartMode = 'tokens';
  if (currentReport) renderChart(currentReport);
});

el.chartModeCost.addEventListener('click', () => {
  chartMode = 'cost';
  if (currentReport) renderChart(currentReport);
});

el.btnEditTarget.addEventListener('click', () => {
  targetEditorOpen = !targetEditorOpen;
  el.targetEditor.hidden = !targetEditorOpen;
  el.btnEditTarget.setAttribute('aria-expanded', String(targetEditorOpen));
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('.preset-btn')) {
  btn.addEventListener('click', () => {
    const val = Number(btn.dataset.budget);
    if (Number.isFinite(val) && val > 0) {
      void saveBudget({ dailyBudgetEnabled: true, dailyBudgetUsd: val });
    }
  });
}

el.btnSaveBudget.addEventListener('click', () => {
  const val = Number(el.customBudget.value);
  if (Number.isFinite(val) && val > 0) {
    void saveBudget({ dailyBudgetEnabled: true, dailyBudgetUsd: val });
  }
});

el.btnToggleBudget.addEventListener('click', () => {
  const next = !(currentReport?.dailyTarget.enabled ?? true);
  void saveBudget({ dailyBudgetEnabled: next });
});

// Fallback light-dismiss for browsers without native <dialog closedby="any">
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const isOutside = (e: PointerEvent, dlg: HTMLDialogElement): boolean => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  el.inspectorDialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e, el.inspectorDialog);
  });
  el.inspectorDialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e, el.inspectorDialog)) el.inspectorDialog.close();
  });
}

app.ontoolresult = (result) => {
  const report = result.structuredContent as unknown as UsageReport | undefined;
  if (report && report.summary) {
    lastSig = reportSignature(report);
    renderReport(report);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init(): Promise<void> {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (!currentReport) {
    await fetchUsage(true);
  }
  window.setInterval(() => {
    if (!document.hidden && !el.inspectorDialog.open) void fetchUsage();
  }, 5000);
  window.setInterval(() => {
    if (!document.hidden) tickCountdowns();
  }, 30_000);
}

void init();
