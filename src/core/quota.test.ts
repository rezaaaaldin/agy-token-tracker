import assert from 'node:assert/strict';
import test from 'node:test';
import { attachWindowStats, parseAgyUsageJson } from './quota.js';
import type { NormalizedUsageEvent } from './types.js';

const SAMPLE_AGY_JSON = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Gemini 4 Neon, Gemini 4 Hydrogen',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.6016,
              reset_time: '2026-12-13T04:47:27Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.8288,
              reset_time: '2026-12-09T10:30:01Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
});

function makeEvent(timestamp: string, model: string, tokens: number, costUsd: number): NormalizedUsageEvent {
  return {
    eventId: `e-${timestamp}`,
    timestamp,
    localDate: timestamp.slice(0, 10),
    surface: 'antigravity',
    agent: 'antigravity',
    conversationId: 'c1',
    rootSessionId: 'c1',
    isSubagent: false,
    agentRole: 'Main Agent',
    sessionTitle: 'Demo',
    projectName: 'demo',
    model,
    modelDisplay: model,
    effort: 'high',
    inputTokens: tokens,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: tokens,
    contextTokens: tokens,
    costUsd,
    cacheSavingsUsd: 0.25,
    costType: 'calculated',
    pricingVersion: '2026-12',
    tools: [],
    hadError: false,
  };
}

test('parses official agy usage JSON, ignores 1970 epoch resets, and correlates active window spend', () => {
  const g1 = parseAgyUsageJson(SAMPLE_AGY_JSON);
  assert.equal(g1.length, 2);
  const gemini5h = g1[0].buckets.find((b) => b.id === 'gemini-5h')!;
  assert.equal(gemini5h.remainingPct, 83);
  assert.equal(gemini5h.usedPct, 17);
  assert.equal(gemini5h.resetTime, '2026-12-09T10:30:01.000Z');
  assert.equal(gemini5h.windowStartTime, '2026-12-09T05:30:01.000Z');

  // Untouched 1970-01-01 bucket has null resetTime
  const claude5h = g1[1].buckets[0];
  assert.equal(claude5h.resetTime, null);
  assert.equal(claude5h.remainingPct, 100);

  const events: NormalizedUsageEvent[] = [
    makeEvent('2026-12-09T07:15:00Z', 'gemini-4-neon-xhigh', 250_000, 1.4),
    makeEvent('2026-12-09T09:00:00Z', 'gemini-4-neon-xhigh', 150_000, 0.8),
    // Different model family should not count toward Gemini bucket
    makeEvent('2026-12-09T08:00:00Z', 'claude-sonnet', 99_000, 0.5),
  ];

  const enriched = attachWindowStats(g1, events, Date.parse('2026-12-09T09:30:00Z'));
  const enriched5h = enriched[0].buckets.find((b) => b.id === 'gemini-5h')!;
  assert.equal(enriched5h.windowTokens, 400_000);
  assert.equal(enriched5h.windowRequests, 2);
  assert.ok(Math.abs(enriched5h.windowCostUsd - 2.2) < 0.001);

  const enrichedClaude = enriched[1].buckets[0];
  assert.equal(enrichedClaude.windowTokens, 0);
  assert.equal(enrichedClaude.windowRequests, 0);
});
