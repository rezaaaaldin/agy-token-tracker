import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSessionInspector, buildUsageReport } from './analytics.js';
import { reportToCsv } from './format.js';
import { clearScannerCache } from './scanner.js';
import { readTrackerSettings, saveTrackerSettings } from './settings.js';

function createFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tt-v2-'));
  const brain = path.join(tmp, 'brain');
  const dataDir = path.join(tmp, 'data');

  const mainId = '11111111-1111-1111-1111-111111111111';
  const subId = '22222222-2222-2222-2222-222222222222';
  const mainDir = path.join(brain, mainId, '.system_generated', 'logs');
  const subDir = path.join(brain, subId, '.system_generated', 'logs');
  fs.mkdirSync(mainDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });

  const now = new Date();
  const yesterday = new Date(now.getTime() - 86_400_000);
  const tYest = yesterday.toISOString();
  const tNow1 = new Date(now.getTime() - 120_000).toISOString();
  const tNow2 = new Date(now.getTime() - 60_000).toISOString();
  const tNow3 = new Date(now.getTime() - 10_000).toISOString();

  const mainLines = [
    { type: 'USER_INPUT', created_at: tYest, content: '<USER_REQUEST>Refactor auth pipeline</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: tYest,
      model: 'gemini-4-neon-xhigh',
      input_tokens: 10_000,
      cache_read_tokens: 80_000,
      output_tokens: 1_200,
      tool_calls: [
        { name: 'read_file', args: { Path: 'd:/demo_project/src/auth.ts' } },
        { name: 'invoke_subagent', args: { Role: 'Security Auditor', TypeName: 'research' } },
      ],
    },
    { type: 'GENERIC', created_at: tYest, content: `Created the following subagent ${subId}` },
    // Simulate a cold-cache drop (>40k fresh input, <10% cache) + repeated file reads + errors
    {
      type: 'PLANNER_RESPONSE',
      created_at: tNow1,
      model: 'gemini-4-neon-xhigh',
      input_tokens: 95_000,
      cache_read_tokens: 0,
      output_tokens: 800,
      tool_calls: [{ name: 'read_file', args: { Path: 'd:/demo_project/src/auth.ts' } }],
    },
    { type: 'GENERIC', created_at: tNow1, content: 'Command exited with code 1' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: tNow2,
      model: 'gemini-4-neon-xhigh',
      input_tokens: 10_000,
      cache_read_tokens: 185_000,
      output_tokens: 900,
      tool_calls: [
        { name: 'read_file', args: { Path: 'd:/demo_project/src/auth.ts' } },
        { name: 'read_file', args: { Path: 'd:/demo_project/src/auth.ts' } },
      ],
    },
    { type: 'GENERIC', created_at: tNow2, content: 'Encountered error in tool execution' },
    // Context compaction drop (195k -> 45k)
    {
      type: 'PLANNER_RESPONSE',
      created_at: tNow3,
      model: 'gemini-4-neon-xhigh',
      input_tokens: 5_000,
      cache_read_tokens: 40_000,
      output_tokens: 600,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    },
    { type: 'GENERIC', created_at: tNow3, content: 'Command exited with code 1' },
  ];
  fs.writeFileSync(path.join(mainDir, 'transcript.jsonl'), mainLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const subLines = [
    { type: 'USER_INPUT', source: 'SUBAGENT', created_at: tNow1, content: `Parent ${mainId}` },
    {
      type: 'PLANNER_RESPONSE',
      created_at: tNow2,
      model: 'gemini-4-hydrogen-high',
      input_tokens: 12_000,
      cache_read_tokens: 28_000,
      output_tokens: 1_500,
      tool_calls: [{ name: 'read_file', args: { Path: 'd:/demo_project/src/auth.ts' } }],
    },
    { type: 'GENERIC', created_at: tNow2, content: 'ok' },
  ];
  fs.writeFileSync(path.join(subDir, 'transcript.jsonl'), subLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  return { tmp, brain, dataDir, mainId, now };
}

test('computes cache savings, multi-agent attribution, waste findings, forecast, compaction, and settings', () => {
  clearScannerCache();
  const { tmp, brain, dataDir, mainId, now } = createFixture();
  try {
    // Settings persistence
    const saved = saveTrackerSettings({ dailyBudgetEnabled: true, dailyBudgetUsd: 10 }, dataDir);
    assert.equal(saved.dailyBudgetUsd, 10);
    assert.equal(readTrackerSettings(dataDir).dailyBudgetUsd, 10);

    const report = buildUsageReport({
      period: 'week',
      now,
      dataDir,
      brainDirs: [{ surface: 'antigravity', dir: brain }],
    });

    assert.equal(report.summary.totalRequests, 5);
    assert.equal(report.summary.totalSessions, 1); // Subagent attributed to root session!
    assert.ok(report.cacheRadar.savedUsd > 0);
    assert.equal(report.cacheRadar.coldDropCount, 1);
    assert.equal(report.cacheRadar.warmth.status, 'warm');

    // Forecast available because 2 days exist (yesterday + today)
    assert.equal(report.forecast.available, true);
    assert.ok(report.forecast.projectedMonthlyUsd > 0);

    // Project inference & Multi-Agent cost attribution
    assert.equal(report.byProject[0]?.projectName, 'demo_project');
    assert.equal(report.sessions[0]?.subagentCount, 1);
    assert.ok(report.sessions[0].mainCostUsd > 0);
    assert.ok(report.sessions[0].subagentCostUsd > 0);

    // Rule-based Potential Waste detectors fired with concrete evidence
    const kinds = new Set(report.insights.map((f) => f.kind));
    assert.equal(kinds.has('cold_cache'), true);
    assert.equal(kinds.has('repeated_reads'), true);
    assert.equal(kinds.has('error_loop'), true);

    // Session Inspector tracks compaction drop
    const insp = buildSessionInspector(mainId, [{ surface: 'antigravity', dir: brain }]);
    assert.equal(insp.found, true);
    assert.equal(insp.compactionCount, 1);
    assert.equal(insp.turns.length, 5);

    // CSV export
    const csv = reportToCsv(report);
    assert.match(csv, /^Section,Name,Requests/);
    assert.match(csv, /Gemini 4 Neon/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
