import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, matchCandidates, nearbySuggestions } from '../lib/catalog.js';
import { candidate, piAi } from './helpers.js';

test('-free configured name never matches the paid catalog row', () => {
  const index = buildIndex([candidate({ id: 'deepseek-v4.1-flash', contextWindow: 1000000 })]);
  assert.equal(matchCandidates(index, 'chan/deepseek-v4.1-flash-free').length, 0);
});

test('-free catalog row is not reached from the bare paid name', () => {
  const index = buildIndex([candidate({ id: 'deepseek-v4.1-flash-free', contextWindow: 200000 })]);
  assert.equal(matchCandidates(index, 'deepseek-v4.1-flash').length, 0);
});

test(':free and -latest stay distinct; exact -free row wins over paid row', () => {
  const index = buildIndex([
    candidate({ id: 'model-a', contextWindow: 1000000 }),
    candidate({ id: 'model-a-free', contextWindow: 200000 }),
    candidate({ id: 'model-a-latest', contextWindow: 300000 }),
  ]);
  assert.equal(matchCandidates(index, 'x/model-a-free')[0].candidate.contextWindow, 200000);
  assert.equal(matchCandidates(index, 'x/model-a:free').length, 0);
  assert.equal(matchCandidates(index, 'x/model-a-latest')[0].candidate.contextWindow, 300000);
  assert.equal(matchCandidates(index, 'x/model-a')[0].candidate.contextWindow, 1000000);
});

test('separator-insensitive and display-name matching', () => {
  const index = buildIndex([
    candidate({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1000000 }),
  ]);
  const a = matchCandidates(index, 'gw/deepseek-v41-flash');
  assert.equal(a[0].matchType, 'normalized');
  assert.equal(a[0].candidate.contextWindow, 1000000);
  const b = matchCandidates(index, 'gw/DeepSeek-V41-Flash');
  assert.equal(b[0].candidate.contextWindow, 1000000);
});

test('catalog -exp suffix is append-only', () => {
  const index = buildIndex([candidate({ id: 'deepseek-v4-flash-vision-exp', contextWindow: 500000 })]);
  const hit = matchCandidates(index, 'gw/deepseek-v4-flash-vision');
  assert.equal(hit[0].matchType, 'catalog-suffix');
  // Reverse direction: configured carries -exp, catalog does not -> no match.
  const index2 = buildIndex([candidate({ id: 'deepseek-v4-flash-vision', contextWindow: 500000 })]);
  assert.equal(matchCandidates(index2, 'gw/deepseek-v4-flash-vision-exp').length, 0);
});

test('-self/-official stripped only as last resort; exact qualifier row wins', () => {
  const plain = buildIndex([candidate({ id: 'deepseek-v4.1-flash', contextWindow: 1000000 })]);
  const hit = matchCandidates(plain, 'marvis/deepseek-v4.1-flash-self');
  assert.equal(hit[0].matchType, 'deployment-qualifier');
  assert.equal(hit[0].candidate.contextWindow, 1000000);

  const both = buildIndex([
    candidate({ id: 'deepseek-v4.1-flash', contextWindow: 1000000 }),
    candidate({ id: 'deepseek-v4.1-flash-self', contextWindow: 64000 }),
  ]);
  const exact = matchCandidates(both, 'marvis/deepseek-v4.1-flash-self');
  assert.equal(exact[0].matchType, 'exact');
  assert.equal(exact[0].candidate.contextWindow, 64000);
});

test('no fuzzy token-overlap matching', () => {
  const index = buildIndex([
    candidate({ id: 'deepseek-v4-flash', contextWindow: 1000000 }),
    candidate({ id: 'qwen3-coder-plus', contextWindow: 262144 }),
  ]);
  assert.equal(matchCandidates(index, 'gw/deepseek-v9-flash-ultra').length, 0);
  assert.equal(matchCandidates(index, 'gw/qwen3-coder-max').length, 0);
});

test('models.dev ranking: vendor > exact bare > mirror > non-chat', () => {
  const index = buildIndex([
    candidate({ id: 'gpt-5', provider: 'mirror', route: 'models.dev:mirror', contextWindow: 111 }),
    candidate({ id: 'gpt-5', provider: 'openai', route: 'models.dev:openai', contextWindow: 222 }),
    candidate({ id: 'vendor/gpt-5', provider: 'other', route: 'models.dev:other', contextWindow: 333 }),
  ]);
  const ranked = matchCandidates(index, 'gw/gpt-5');
  assert.equal(ranked[0].candidate.contextWindow, 222);

  const noVendor = buildIndex([
    candidate({ id: 'vendor/gpt-5', provider: 'other', route: 'models.dev:other', contextWindow: 333 }),
    candidate({ id: 'gpt-5', provider: 'mirror', route: 'models.dev:mirror', contextWindow: 111 }),
  ]);
  assert.equal(matchCandidates(noVendor, 'gw/gpt-5')[0].candidate.contextWindow, 111);

  const nonChat = buildIndex([
    candidate({ id: 'gpt-5', provider: 'mirror', route: 'models.dev:mirror', contextWindow: 111, nonChat: true }),
    candidate({ id: 'vendor/gpt-5', provider: 'other', route: 'models.dev:other', contextWindow: 333 }),
  ]);
  assert.equal(matchCandidates(nonChat, 'gw/gpt-5')[0].candidate.contextWindow, 333);
});

test('family route first, vendor models.dev beats aggregators', () => {
  const index = buildIndex([
    candidate({ id: 'claude-sonnet-4-5', provider: 'anthropic', route: 'models.dev:anthropic', contextWindow: 1 }),
    piAi({ id: 'claude-sonnet-4-5', route: 'opencode', provider: 'opencode', routeOrder: 5, contextWindow: 2 }),
    piAi({ id: 'claude-sonnet-4-5', route: 'openrouter', provider: 'openrouter', routeOrder: 3, contextWindow: 3 }),
    piAi({ id: 'claude-sonnet-4-5', route: 'anthropic', provider: 'anthropic', routeOrder: 9, contextWindow: 4 }),
  ]);
  const ranked = matchCandidates(index, 'gw/claude-sonnet-4-5');
  // Anthropic pi-ai route, then Anthropic's own models.dev row, then
  // aggregator remaps (openrouter before opencode by route order).
  assert.deepEqual(ranked.map((m) => m.candidate.contextWindow), [4, 1, 3, 2]);
});

test('nearby suggestions on no-match are distinct same-family models', () => {
  const index = buildIndex([
    candidate({ id: 'doubao-seed-1-6', contextWindow: 256000 }),
    candidate({ id: 'doubao-seed-1-6-flash', contextWindow: 256000 }),
    candidate({ id: 'gpt-5', contextWindow: 400000 }),
  ]);
  const nearby = nearbySuggestions(index, 'gw/doubao-seedream-5-lite');
  assert.ok(nearby.length >= 1);
  assert.ok(nearby.every((s) => s.id.startsWith('doubao')));
});
