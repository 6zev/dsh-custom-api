import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeReasoningEfforts } from '../lib/names.js';
import {
  resolveCapabilities, normalizeDeclared, sanitizeModelEntry, enrichResolvedModel,
} from '../lib/resolve.js';
import { buildIndex } from '../lib/catalog.js';
import { discoverConfiguredProviders, mergeDiscoveredModels } from '../lib/discover.js';
import { apply, __internals } from '../lib/index.js';
import { piAi } from './helpers.js';

/**
 * Regression suite for the real-DSH failure:
 *   llm-pi-ai: provider "new-api" model
 *   "openrouter/google/gemini-3.1-flash-lite" reasoningEfforts.xhigh
 *   needs the wire value dispatch should send; only "off" may leave
 *   it empty
 * The plugin wrote pi-ai thinkingLevelMap nulls into config
 * reasoningEfforts; DSH rejects the whole provider save for one such
 * model. Config shape must omit unsupported levels; the runtime map
 * keeps explicit nulls.
 */

test('sanitizeReasoningEfforts: config-safe shape rules', () => {
  assert.equal(sanitizeReasoningEfforts(undefined), undefined);
  assert.equal(sanitizeReasoningEfforts(false), false);
  // Only-off and empty are invalid in DSH -> false.
  assert.equal(sanitizeReasoningEfforts({ off: 'none' }), false);
  assert.equal(sanitizeReasoningEfforts({ off: null }), false);
  assert.equal(sanitizeReasoningEfforts({}), false);
  // Null/empty/non-string/unknown levels dropped; valid spellings exact.
  assert.deepEqual(
    sanitizeReasoningEfforts({
      off: 'none', low: 'low', medium: null, high: '', xhigh: null, max: 3, ultra: 'ultra',
    }),
    { off: 'none', low: 'low' },
  );
  assert.deepEqual(
    sanitizeReasoningEfforts({ off: null, low: 'low', high: 'high' }),
    { off: null, low: 'low', high: 'high' },
  );
  assert.deepEqual(
    sanitizeReasoningEfforts({ off: 'off', high: 'HIGH' }),
    { off: 'off', high: 'HIGH' },
  );
});

test('gemini ladder: saved reasoningEfforts has no xhigh/max/minimal keys', () => {
  const cap = resolveCapabilities(
    { id: 'openrouter/google/gemini-3.1-flash-lite' },
    { index: buildIndex([]) },
  );
  assert.equal(cap.hasThinking, true);
  const saved = cap.modelEntry.reasoningEfforts;
  assert.equal(saved.xhigh, undefined);
  assert.equal(saved.max, undefined);
  assert.equal(saved.minimal, undefined);
  assert.deepEqual(saved, { off: null, low: 'low', medium: 'medium', high: 'high' });
  // Full runtime map still carries explicit nulls.
  assert.equal(cap.thinkingLevelMap.xhigh, null);
  assert.equal(cap.thinkingLevelMap.max, null);
  assert.equal(cap.thinkingLevelMap.off, null);
});

test('API levels [none, high] -> {off:none, high:high}', () => {
  const cap = resolveCapabilities(
    { id: 'gw/hy4-flash-free', reasoning_efforts: ['none', 'high'] },
    { index: buildIndex([]) },
  );
  assert.deepEqual(cap.modelEntry.reasoningEfforts, { off: 'none', high: 'high' });
  assert.equal(cap.thinkingLevelMap.low, null);
});

test('catalog map with nulls + off:null: config omits nulls, off:null preserved', () => {
  const index = buildIndex([
    piAi({
      id: 'gpt-5', route: 'openai', provider: 'openai', reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null },
    }),
  ]);
  const cap = resolveCapabilities({ id: 'gw/gpt-5' }, { index });
  assert.deepEqual(cap.modelEntry.reasoningEfforts, {
    off: null, low: 'low', medium: 'medium', high: 'high',
  });
  assert.equal(cap.thinkingLevelMap.minimal, null);
  assert.equal(cap.thinkingLevelMap.xhigh, null);

  const enriched = enrichResolvedModel(
    {
      id: 'gpt-5', name: 'gpt-5', api: 'openai-completions', provider: 'gw',
      contextWindow: 262144, maxTokens: 32768, input: ['text'], reasoning: false,
    },
    'gw',
    { index, declared: {} },
  );
  assert.equal(enriched.reasoning, true);
  assert.equal(enriched.thinkingLevelMap.off, null);
  assert.equal(enriched.thinkingLevelMap.minimal, null);
  assert.equal(enriched.thinkingLevelMap.xhigh, null);
});

test('poisoned declared reasoningEfforts heals on merge; valid spellings exact', () => {
  const existing = [{
    id: 'm-a',
    reasoningEfforts: { off: 'none', low: 'low', xhigh: null, max: '' },
  }, {
    id: 'm-b',
    reasoningEfforts: { off: null, high: 'HIGH' },
  }];
  const discovered = [
    { id: 'm-a', reasoningEfforts: { off: 'none', low: 'low', high: 'high' } },
    { id: 'm-b', reasoningEfforts: { off: 'none', high: 'high' } },
  ];
  const merged = mergeDiscoveredModels(existing, discovered);
  assert.deepEqual(merged[0].reasoningEfforts, { off: 'none', low: 'low' });
  assert.deepEqual(merged[1].reasoningEfforts, { off: null, high: 'HIGH' });

  // normalizeDeclared alone already heals; only-off becomes false.
  assert.deepEqual(
    normalizeDeclared({ reasoningEfforts: { off: 'none', low: 'low', xhigh: null } }).reasoningEfforts,
    { off: 'none', low: 'low' },
  );
  assert.equal(normalizeDeclared({ reasoningEfforts: { off: 'none' } }).reasoningEfforts, false);
});

test('sanitizeModelEntry mirrors DSH rules for caps and input too', () => {
  const bad = {
    id: 'm', contextWindow: -1, maxTokens: 'big', input: ['text', 'audio', 'text'],
    reasoningEfforts: { off: 'none', xhigh: null, high: 'high' },
  };
  const { model, sanitized, changedFields } = sanitizeModelEntry(bad);
  assert.equal(sanitized, true);
  assert.deepEqual(changedFields.sort(), ['contextWindow', 'input', 'maxTokens', 'reasoningEfforts']);
  assert.equal(model.contextWindow, undefined);
  assert.equal(model.maxTokens, undefined);
  assert.deepEqual(model.input, ['text']);
  assert.deepEqual(model.reasoningEfforts, { off: 'none', high: 'high' });

  const good = { id: 'm', contextWindow: 1000, maxTokens: 100, input: ['text'], reasoningEfforts: false };
  const clean = sanitizeModelEntry(good);
  assert.equal(clean.sanitized, false);
  assert.equal(clean.model, good);

  // Invalid reasoningEfforts types are dropped, not fatal.
  for (const value of [true, 'high', [], {}]) {
    const result = sanitizeModelEntry({ id: 'm', reasoningEfforts: value });
    assert.equal(result.sanitized, true, JSON.stringify(value));
    assert.equal(result.model.reasoningEfforts, undefined);
  }
});

test('provider save: one poisoned + one good model succeeds, sanitizedCount reported', async () => {
  const existing = [
    {
      id: 'openrouter/google/gemini-3.1-flash-lite',
      reasoningEfforts: {
        off: null, minimal: 'minimal', low: 'low', medium: 'medium',
        high: 'high', xhigh: null, max: null,
      },
    },
    { id: 'good-model', reasoningEfforts: { off: 'none', high: 'high' } },
  ];
  let savedModels;
  const result = await discoverConfiguredProviders({
    providers: {
      'new-api': {
        api: 'openai-completions',
        baseURL: 'https://gw.example/v1',
        models: existing,
      },
    },
    providerId: 'new-api',
    resolve: (raw, opts = {}) => resolveCapabilities(raw, { ...opts, index: buildIndex([]) }),
    env: {},
    fetchImpl: async () => ({
      ok: true, status: 200, statusText: 'OK',
      json: async () => ({
        data: [{ id: 'openrouter/google/gemini-3.1-flash-lite' }, { id: 'good-model' }],
      }),
    }),
    // Mirror saveConfiguredModels: merge under declared fields, then save.
    saveModels: async (_id, models) => {
      savedModels = mergeDiscoveredModels(existing, models);
      return { saved: true, unchanged: false };
    },
  });
  assert.equal(result.status, 'success');
  assert.equal(result.providers[0].status, 'success');
  assert.equal(result.providers[0].sanitizedCount, 1);
  assert.equal(result.totals.sanitizedCount, 1);
  const gemini = savedModels.find((m) => m.id.includes('gemini'));
  assert.equal(gemini.reasoningEfforts.xhigh, undefined);
  assert.equal(gemini.reasoningEfforts.max, undefined);
  assert.deepEqual(gemini.reasoningEfforts, {
    off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high',
  });
  const good = savedModels.find((m) => m.id === 'good-model');
  assert.deepEqual(good.reasoningEfforts, { off: 'none', high: 'high' });
});

test('enhance heals poisoned entries in place and reports sanitizedCount', async () => {
  __internals.setSnapshotStore({
    file: '/tmp/dsh-custom-api-test-snapshot.json',
    stampKey: `test-${Math.random()}`,
    entries: () => [],
    refreshIfDue: () => false,
    setAutoRefresh() {},
    info: () => ({ autoRefresh: true, refreshing: false, count: 0 }),
  });
  const providers = {
    'new-api': {
      api: 'openai-completions',
      baseURL: 'https://gw.example/v1',
      models: [
        {
          id: 'openrouter/google/gemini-3.1-flash-lite',
          contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'],
          reasoningEfforts: {
            off: null, minimal: 'minimal', low: 'low', medium: 'medium',
            high: 'high', xhigh: null, max: null,
          },
        },
        { id: 'only-off', reasoningEfforts: { off: 'none' } },
      ],
    },
  };
  const config = { providers: structuredClone(providers) };
  const entry = { options: { id: 'llm-pi-ai', name: 'llm-pi-ai' } };
  const tools = new Map();
  const commands = new Map();
  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {},
    get: () => undefined,
    on() {},
    effect() {},
    inject(names, callback) { callback({}); },
    configEditor: {
      entries: () => [entry],
      configuration: () => [{ entry, inherited: structuredClone(config), override: {} }],
      edit: async (_entry, change) => {
        const next = change(structuredClone(config), {});
        config.providers = next.providers;
      },
    },
    tools: {
      register: (tool) => tools.set(tool.name, tool),
      execute: async () => { throw new Error('Tool batch execution failed'); },
    },
    commands: { register: (command) => commands.set(command.name, command) },
  };
  __internals.setSettingsService({
    describe: () => [{ ns: 'llm-pi-ai', revision: 1, base: {}, user: { providers } }],
  });
  apply(ctx);

  const result = await tools.get('enhance_existing_providers').execute({ providerId: 'new-api' });
  const report = result.updatedReport['new-api'];
  assert.equal(report.sanitizedCount, 2);
  const [gemini, onlyOff] = config.providers['new-api'].models;
  assert.equal(gemini.reasoningEfforts.xhigh, undefined);
  assert.equal(gemini.reasoningEfforts.max, undefined);
  assert.equal(gemini.reasoningEfforts.off, null);
  assert.equal(onlyOff.reasoningEfforts, false);

  // Command surface mentions the repair.
  const config2 = structuredClone(config);
  config.providers = {
    'new-api': {
      ...config2.providers['new-api'],
      models: [{
        id: 'm-poisoned', contextWindow: 1000, maxTokens: 100, input: ['text'],
        reasoningEfforts: { off: 'none', high: 'high', xhigh: null },
      }],
    },
  };
  const command = await commands.get('enhance-models').handler({ rawInput: 'new-api' });
  assert.equal(command.kind, 'success');
  assert.match(command.text, /đã sửa 1 model không hợp lệ/);
  assert.deepEqual(
    config.providers['new-api'].models[0].reasoningEfforts,
    { off: 'none', high: 'high' },
  );
});
