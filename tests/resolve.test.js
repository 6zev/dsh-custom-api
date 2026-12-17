import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex } from '../lib/catalog.js';
import { resolveCapabilities, extractApiMetadata, enrichResolvedModel } from '../lib/resolve.js';
import { candidate, piAi } from './helpers.js';

const catalogIndex = () => buildIndex([
  piAi({
    id: 'claude-sonnet-4-5', route: 'anthropic', provider: 'anthropic',
    contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'],
    reasoning: true,
    thinkingLevelMap: { off: 'off', minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: 'max' },
  }),
]);

test('declared reasoningEfforts:false and text-only input win over catalog', () => {
  const cap = resolveCapabilities(
    { id: 'gw/claude-sonnet-4-5' },
    { index: catalogIndex(), declared: { reasoningEfforts: false, input: ['text'], contextWindow: 64000 } },
  );
  assert.equal(cap.hasThinking, false);
  assert.equal(cap.modelEntry.reasoningEfforts, false);
  assert.equal(cap.hasVision, false);
  assert.deepEqual(cap.modelEntry.input, ['text']);
  assert.equal(cap.modelEntry.contextWindow, 64000);
  assert.equal(cap.sources.fieldSources.contextWindow, 'declared');
});

test('API metadata beats catalog per-field, including explicit false', () => {
  const cap = resolveCapabilities(
    {
      id: 'claude-sonnet-4-5',
      context_length: 100000,
      supports_vision: false,
      reasoning: false,
      tool_call: false,
    },
    { index: catalogIndex() },
  );
  assert.equal(cap.modelEntry.contextWindow, 100000);
  assert.equal(cap.sources.fieldSources.contextWindow, 'api');
  assert.equal(cap.hasVision, false);
  assert.equal(cap.hasThinking, false);
  assert.equal(cap.hasToolCall, false);
  // maxTokens still comes from the catalog.
  assert.equal(cap.modelEntry.maxTokens, 64000);
  assert.equal(cap.sources.fieldSources.maxTokens, 'pi-ai-catalog');
});

test('architecture.modality reads the input side only for vision', () => {
  assert.equal(extractApiMetadata({ architecture: { modality: 'text->image' } }).vision, false);
  assert.equal(extractApiMetadata({ architecture: { modality: 'text+image->text' } }).vision, true);
  const cap = resolveCapabilities(
    { id: 'some-image-model', architecture: { modality: 'text->image' } },
    { index: buildIndex([]) },
  );
  assert.equal(cap.isNonChat, true);
  // Text-output model is never filtered as non-chat, even with an image-y name.
  const chat = resolveCapabilities(
    { id: 'gpt-image-chat', modalities: { input: ['text'], output: ['text'] } },
    { index: buildIndex([]) },
  );
  assert.equal(chat.isNonChat, false);
});

test('reasoning_options levels become the level map', () => {
  const cap = resolveCapabilities(
    { id: 'gw/custom-thinker', reasoning_options: [{ type: 'effort', values: ['low', 'high'] }] },
    { index: buildIndex([]) },
  );
  assert.equal(cap.hasThinking, true);
  assert.equal(cap.sources.reasoningSource, 'api');
  assert.equal(cap.modelEntry.reasoningEfforts.low, 'low');
  // Config shape: unsupported levels omitted (DSH rejects null levels
  // other than off); the full runtime map keeps explicit nulls.
  assert.equal(cap.modelEntry.reasoningEfforts.medium, undefined);
  // off is the one level that may stay null in config.
  assert.equal(cap.modelEntry.reasoningEfforts.off, null);
  assert.equal(cap.thinkingLevelMap.medium, null);
  assert.equal(cap.thinkingLevelMap.off, null);
});

test('borrowed map: off -> none, off:null preserved, null levels omitted from config', () => {
  const cap = resolveCapabilities({ id: 'gw/claude-sonnet-4-5' }, { index: catalogIndex() });
  assert.equal(cap.modelEntry.reasoningEfforts.off, 'none');
  assert.equal(cap.modelEntry.reasoningEfforts.minimal, undefined);
  assert.equal(cap.modelEntry.reasoningEfforts.xhigh, undefined);
  assert.equal(cap.thinkingLevelMap.minimal, null);
  assert.equal(cap.thinkingLevelMap.xhigh, null);
  assert.equal(cap.sources.reasoningSource, 'pi-ai-catalog');
  assert.equal(cap.sources.match.route, 'anthropic');
  assert.equal(cap.sources.match.matchType, 'exact');

  const index = buildIndex([
    piAi({
      id: 'gpt-5', route: 'openai', provider: 'openai', reasoning: true,
      thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high' },
    }),
  ]);
  const cap2 = resolveCapabilities({ id: 'gw/gpt-5' }, { index });
  assert.equal(cap2.modelEntry.reasoningEfforts.off, null);
});

test('vendor ladder only when reasoning known but no level map; source reported', () => {
  const index = buildIndex([
    candidate({ id: 'deepseek-v4-flash', provider: 'deepseek', route: 'models.dev:deepseek', reasoning: true, contextWindow: 1000000 }),
  ]);
  const cap = resolveCapabilities({ id: 'gw/deepseek-v4-flash' }, { index });
  assert.equal(cap.sources.reasoningSource, 'vendor-ladder');
  assert.equal(cap.modelEntry.reasoningEfforts.off, 'none');
  assert.equal(cap.modelEntry.reasoningEfforts.max, 'max');
});

test('non-chat filtering broadens beyond image-gen', () => {
  const index = buildIndex([]);
  for (const id of ['text-embedding-3-large', 'rerank-v2', 'whisper-1', 'tts-1', 'flux-pro', 'ocr-model']) {
    assert.equal(resolveCapabilities({ id }, { index }).isNonChat, true, id);
  }
  assert.equal(resolveCapabilities({ id: 'gpt-5' }, { index }).isNonChat, false);
});

test('no-match reports nearby suggestions and default sources', () => {
  const index = buildIndex([candidate({ id: 'doubao-seed-1-6', contextWindow: 256000 })]);
  const cap = resolveCapabilities({ id: 'gw/doubao-seedream-5-lite' }, { index });
  assert.equal(cap.sources.match, null);
  assert.ok(cap.sources.nearby.length >= 1);
  assert.equal(cap.sources.fieldSources.contextWindow, 'default');
});

test('enrichResolvedModel patches context/max/input/reasoning + developer role', () => {
  const model = {
    id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', api: 'openai-completions',
    provider: 'gw', contextWindow: 262144, maxTokens: 32768, input: ['text'], reasoning: false,
  };
  const enriched = enrichResolvedModel(model, 'gw', { index: catalogIndex(), declared: {} });
  assert.equal(enriched.contextWindow, 200000);
  assert.equal(enriched.maxTokens, 64000);
  assert.deepEqual(enriched.input, ['text', 'image']);
  assert.equal(enriched.reasoning, true);
  assert.equal(enriched.thinkingLevelMap.off, 'none');
  // Runtime map keeps explicit nulls; absent base levels would read
  // as "supported" in pi-ai.
  assert.equal(enriched.thinkingLevelMap.minimal, null);
  assert.equal(enriched.thinkingLevelMap.xhigh, null);
  assert.equal(enriched.compat.supportsDeveloperRole, false);
  // Original untouched.
  assert.equal(model.contextWindow, 262144);
  assert.equal(model.reasoning, false);
});

test('enrichResolvedModel respects declared compat and declared false', () => {
  const model = {
    id: 'claude-sonnet-4-5', name: 'x', api: 'openai-completions', provider: 'gw',
    contextWindow: 262144, maxTokens: 32768, input: ['text'], reasoning: false,
  };
  const withCompat = enrichResolvedModel(model, 'gw', {
    index: catalogIndex(), declared: {}, declaredCompat: true,
  });
  assert.equal(withCompat.compat?.supportsDeveloperRole, undefined);

  const declaredOff = enrichResolvedModel(model, 'gw', {
    index: catalogIndex(),
    declared: { reasoningEfforts: false, input: ['text'], contextWindow: 64000 },
  });
  // Declared fields untouched; only the undeclared maxTokens is filled.
  assert.equal(declaredOff.reasoning, false);
  assert.deepEqual(declaredOff.input, ['text']);
  assert.equal(declaredOff.contextWindow, 262144);
  assert.equal(declaredOff.maxTokens, 64000);
});

test('enrichResolvedModel leaves catalogued route/model pairs alone', () => {
  const model = {
    id: 'claude-sonnet-4-5', name: 'x', api: 'anthropic-messages', provider: 'anthropic',
    contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'], reasoning: true,
  };
  assert.equal(enrichResolvedModel(model, 'anthropic', { index: catalogIndex(), declared: {} }), model);
});
