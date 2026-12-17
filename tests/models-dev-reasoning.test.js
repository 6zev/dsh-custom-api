import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flattenModelsDev, parseSnapshotDocument } from '../lib/snapshot.js';
import { buildIndex, matchCandidates } from '../lib/catalog.js';
import { resolveCapabilities } from '../lib/resolve.js';
import { candidate, piAi } from './helpers.js';

/**
 * Regression suite for the second reported case (2026-12-17):
 * `1iolj7ft.tcaisite.com/deepseek-v4-flash` on Hùng's gateway has
 * reasoning:true but no reasoning_efforts, and the upstream returns no
 * metadata at all. models.dev's official deepseek row advertises
 * toggle + effort [low, high, max] (off/low/high/max), but the
 * snapshot flatten dropped reasoning_options, so levels were borrowed
 * from pi-ai's OpenRouter route map (off/high/xhigh) and `low` was
 * lost. The vendor row must be ingested and must outrank aggregator
 * remaps; declared config still wins (Hùng's explicit choice).
 */

const deepseekRaw = {
  deepseek: {
    models: {
      'deepseek-v4-flash': {
        name: 'DeepSeek V4 Flash',
        limit: { context: 1048576, output: 384000 },
        modalities: { input: ['text'], output: ['text'] },
        reasoning: true, tool_call: true,
        reasoning_options: [
          { type: 'toggle' },
          { type: 'effort', values: ['low', 'high', 'max'] },
        ],
      },
    },
  },
};

const openRouterCandidate = () => piAi({
  id: 'deepseek/deepseek-v4-flash', route: 'openrouter', provider: 'openrouter',
  routeOrder: 27, contextWindow: 1048576, maxTokens: 384000, input: ['text'],
  reasoning: true,
  thinkingLevelMap: {
    off: 'none', minimal: null, low: null, medium: null,
    high: 'high', xhigh: 'xhigh', max: null,
  },
});

test('flatten keeps reasoning_options: toggle + effort [low,high,max] -> off/low/high/max', () => {
  const flat = flattenModelsDev(deepseekRaw);
  const row = Object.values(flat.models)[0];
  assert.deepEqual(row.reasoningLevels, ['off', 'low', 'high', 'max']);

  const { entries } = parseSnapshotDocument(flat);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].reasoningLevels, ['off', 'low', 'high', 'max']);
  assert.deepEqual(entries[0].thinkingLevelMap, {
    off: 'none', minimal: null, low: 'low', medium: null,
    high: 'high', xhigh: null, max: 'max',
  });

  // Raw api.json shape parses the same way.
  const fromRaw = parseSnapshotDocument(deepseekRaw);
  assert.deepEqual(fromRaw.entries[0].reasoningLevels, ['off', 'low', 'high', 'max']);
  assert.equal(fromRaw.entries[0].thinkingLevelMap.low, 'low');
});

test('none in effort values means off; unknown/duplicate values cleaned', () => {
  const flat = flattenModelsDev({
    vendor: {
      models: {
        m: {
          reasoning: true,
          reasoning_options: [
            { type: 'effort', values: ['none', 'high', 'high', 'ultra', 42, 'LOW'] },
            { type: 'budget_tokens', min: 1024 },
          ],
        },
      },
    },
  });
  assert.deepEqual(Object.values(flat.models)[0].reasoningLevels, ['off', 'low', 'high']);
});

test('reasoning:false gets no levels or map, even with options present', () => {
  const flat = flattenModelsDev({
    vendor: {
      models: {
        m: {
          reasoning: false,
          reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high'] }],
        },
      },
    },
  });
  const row = Object.values(flat.models)[0];
  assert.equal(row.reasoningLevels, undefined);
  const { entries } = parseSnapshotDocument(flat);
  assert.equal(entries[0].thinkingLevelMap, undefined);
  assert.equal(entries[0].reasoningLevels, undefined);
});

test('toggle-only row: map has no non-off level; resolve falls through to ladder', () => {
  const flat = flattenModelsDev({
    vendor: {
      models: {
        'toggle-thinker': {
          reasoning: true,
          reasoning_options: [{ type: 'toggle' }],
        },
      },
    },
  });
  const { entries } = parseSnapshotDocument(flat);
  assert.deepEqual(entries[0].reasoningLevels, ['off']);
  assert.deepEqual(entries[0].thinkingLevelMap, {
    off: 'none', minimal: null, low: null, medium: null,
    high: null, xhigh: null, max: null,
  });

  // Reasoning is known but no gradations are advertised: the off-only
  // map must not declare the model non-reasoning or write an invalid
  // only-off dict; the vendor ladder answers instead.
  const cap = resolveCapabilities(
    { id: 'gw/toggle-thinker', reasoning: true },
    { index: buildIndex(entries) },
  );
  assert.equal(cap.hasThinking, true);
  assert.equal(cap.sources.reasoningSource, 'vendor-ladder');
  assert.notEqual(cap.modelEntry.reasoningEfforts, false);
  assert.ok(Object.keys(cap.modelEntry.reasoningEfforts).some((level) => level !== 'off'));
});

test('old snapshot row without reasoningLevels yields no map (previous behavior)', () => {
  const oldShape = {
    fetchedAt: '2026-11-08T00:00:00.000Z', source: 'https://models.dev/api.json',
    providers: 1, count: 1,
    models: {
      'deepseek-v4-flash': {
        provider: 'deepseek', contextWindow: 1048576, maxTokens: 384000,
        input: ['text'], reasoning: true,
      },
    },
  };
  const { entries } = parseSnapshotDocument(oldShape);
  assert.equal(entries[0].thinkingLevelMap, undefined);
  assert.equal(entries[0].reasoningLevels, undefined);

  // And resolution is unchanged: reasoning known, no map -> ladder.
  const cap = resolveCapabilities(
    { id: 'gw/deepseek-v4-flash', reasoning: true },
    { index: buildIndex(entries) },
  );
  assert.equal(cap.sources.reasoningSource, 'vendor-ladder');
});

test('reported case: vendor models.dev row beats OpenRouter remap, low survives', () => {
  const { entries } = parseSnapshotDocument(flattenModelsDev(deepseekRaw));
  const index = buildIndex([openRouterCandidate(), ...entries]);

  const ranked = matchCandidates(index, '1iolj7ft.tcaisite.com/deepseek-v4-flash');
  assert.equal(ranked[0].candidate.source, 'models.dev');
  assert.equal(ranked[0].candidate.provider, 'deepseek');

  const cap = resolveCapabilities(
    { id: '1iolj7ft.tcaisite.com/deepseek-v4-flash', reasoning: true },
    { index },
  );
  assert.deepEqual(cap.modelEntry.reasoningEfforts, {
    off: 'none', low: 'low', high: 'high', max: 'max',
  });
  assert.equal(cap.thinkingLevelMap.low, 'low');
  assert.equal(cap.thinkingLevelMap.xhigh, null);
  assert.equal(cap.sources.reasoningSource, 'models.dev-vendor');
  assert.equal(cap.sources.fieldSources.reasoning, 'models.dev-vendor');
});

test('family pi-ai route still beats vendor models.dev row', () => {
  const { entries } = parseSnapshotDocument(flattenModelsDev(deepseekRaw));
  const familyRoute = piAi({
    id: 'deepseek-v4-flash', route: 'deepseek', provider: 'deepseek',
    routeOrder: 8, contextWindow: 1000000, reasoning: true,
    thinkingLevelMap: {
      off: 'off', minimal: null, low: 'low', medium: null,
      high: 'high', xhigh: null, max: 'max',
    },
  });
  const index = buildIndex([openRouterCandidate(), ...entries, familyRoute]);
  const ranked = matchCandidates(index, 'gw/deepseek-v4-flash');
  assert.equal(ranked[0].candidate.route, 'deepseek');
  assert.equal(ranked[0].candidate.source, 'pi-ai-catalog');

  const cap = resolveCapabilities({ id: 'gw/deepseek-v4-flash', reasoning: true }, { index });
  assert.equal(cap.sources.reasoningSource, 'pi-ai-catalog');
  assert.deepEqual(cap.modelEntry.reasoningEfforts, {
    off: 'none', low: 'low', high: 'high', max: 'max',
  });
});

test('aggregator map remains the fallback when no vendor data exists', () => {
  const index = buildIndex([openRouterCandidate()]);
  const cap = resolveCapabilities(
    { id: '1iolj7ft.tcaisite.com/deepseek-v4-flash', reasoning: true },
    { index },
  );
  assert.deepEqual(cap.modelEntry.reasoningEfforts, {
    off: 'none', high: 'high', xhigh: 'xhigh',
  });
  assert.equal(cap.sources.reasoningSource, 'pi-ai-catalog');
});

test('declared reasoningEfforts still wins over vendor row (no overwrite)', () => {
  const { entries } = parseSnapshotDocument(flattenModelsDev(deepseekRaw));
  const index = buildIndex([openRouterCandidate(), ...entries]);
  const cap = resolveCapabilities(
    { id: '1iolj7ft.tcaisite.com/deepseek-v4-flash', reasoning: true },
    {
      index,
      declared: { reasoningEfforts: { off: 'none', high: 'high', max: 'max' } },
    },
  );
  // The stale declared dict is preserved exactly; picking up `low`
  // requires deleting the field once and refreshing.
  assert.deepEqual(cap.modelEntry.reasoningEfforts, {
    off: 'none', high: 'high', max: 'max',
  });
  assert.equal(cap.sources.reasoningSource, 'declared');
});

test('non-vendor models.dev mirror still ranks below aggregator', () => {
  const mirror = candidate({
    id: 'deepseek-v4-flash', provider: 'mirror', route: 'models.dev:mirror',
    reasoning: true,
    thinkingLevelMap: {
      off: 'none', minimal: null, low: 'low', medium: null,
      high: 'high', xhigh: null, max: 'max',
    },
  });
  const index = buildIndex([mirror, openRouterCandidate()]);
  const ranked = matchCandidates(index, 'gw/deepseek-v4-flash');
  assert.equal(ranked[0].candidate.route, 'openrouter');
});
