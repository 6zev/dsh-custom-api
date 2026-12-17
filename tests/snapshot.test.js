import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  flattenModelsDev, parseSnapshotDocument, SnapshotStore, SNAPSHOT_SCHEMA_VERSION,
  startDue, dailyDue, START_FLOOR_MS, STALE_MS, ATTEMPT_FLOOR_MS,
} from '../lib/snapshot.js';

const raw = {
  openai: {
    models: {
      'gpt-5': {
        name: 'GPT-5', limit: { context: 400000, output: 128000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        reasoning: true, tool_call: true,
      },
      'text-embedding-3': { limit: { context: 8192 }, modalities: { input: ['text'], output: ['embedding'] } },
    },
  },
  mirror: {
    models: {
      'gpt-5': { limit: { context: 111 }, modalities: { input: ['text'], output: ['text'] }, reasoning: false },
    },
  },
};

test('flatten preserves duplicate ids across providers and flags non-chat', () => {
  const flat = flattenModelsDev(raw, 'https://models.dev/api.json', 'etag-1');
  assert.equal(flat.count, 3);
  assert.equal(flat.providers, 2);
  assert.equal(flat.etag, 'etag-1');
  assert.equal(flat.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
  assert.equal(parseSnapshotDocument(flat).needsUpgrade, false);
  const { entries } = parseSnapshotDocument(flat);
  const gpt5 = entries.filter((e) => e.bare === 'gpt-5');
  assert.equal(gpt5.length, 2);
  assert.deepEqual(gpt5.map((e) => e.provider).sort(), ['mirror', 'openai']);
  const embedding = entries.find((e) => e.bare === 'text-embedding-3');
  assert.equal(embedding.nonChat, true);
});

test('parse tolerates raw api.json and pgjh-shaped flattened snapshot', () => {
  const fromRaw = parseSnapshotDocument(raw);
  assert.equal(fromRaw.entries.length, 3);
  const pgjhShape = {
    fetchedAt: '2026-11-08T00:00:00.000Z', source: 'https://models.dev/api.json',
    etag: 'abc', providers: 1, count: 1,
    models: {
      'gpt-5': { provider: 'openai', name: 'GPT-5', contextWindow: 400000, maxTokens: 128000, input: ['text', 'image'], reasoning: true },
    },
  };
  const parsed = parseSnapshotDocument(pgjhShape);
  assert.equal(parsed.etag, 'abc');
  // No schemaVersion: readable, but flagged so its ETag cannot 304-preserve
  // rows that predate reasoningLevels.
  assert.equal(parsed.needsUpgrade, true);
  assert.equal(parsed.entries[0].contextWindow, 400000);
  assert.equal(parsed.entries[0].source, 'models.dev');
});

test('refresh policy floors', () => {
  assert.equal(startDue(Number.POSITIVE_INFINITY), true);
  assert.equal(startDue(START_FLOOR_MS - 1), false);
  assert.equal(startDue(START_FLOOR_MS), true);
  assert.equal(dailyDue(STALE_MS - 1), false);
  assert.equal(dailyDue(STALE_MS), true);
});

function tempStore(fetchImpl, now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-api-test-'));
  const file = path.join(dir, 'models-dev-snapshot.json');
  return { dir, file, store: new SnapshotStore({ file, fetchImpl, now }) };
}

test('store fetches, writes atomically, hot-reloads, revalidates with ETag/304', async () => {
  let now = 1_700_000_000_000;
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(options?.headers?.['if-none-match']);
    if (calls.length === 1) {
      return {
        ok: true, status: 200, statusText: 'OK',
        headers: { get: (name) => (name === 'etag' ? 'etag-9' : null) },
        json: async () => raw,
      };
    }
    return { ok: false, status: 304, statusText: 'Not Modified', headers: { get: () => null } };
  };
  const { file, store } = tempStore(fetchImpl, () => now);

  assert.equal(store.refreshIfDue('start'), true);
  await store.refreshing;
  assert.equal(store.entries().length, 3);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-')).length, 0);

  // Fresh file: start refresh is floored.
  assert.equal(store.refreshIfDue('start'), false);

  // After the attempt floor + start floor, a conditional request is sent.
  now += START_FLOOR_MS + ATTEMPT_FLOOR_MS;
  // Age the file so startDue fires.
  const old = new Date(now - START_FLOOR_MS - 1000);
  fs.utimesSync(file, old, old);
  store.cache = undefined;
  assert.equal(store.refreshIfDue('start'), true);
  await store.refreshing;
  assert.equal(calls[1], 'etag-9');
  // 304 restamps the file; entries still readable.
  assert.equal(store.entries().length, 3);
});

test('failed refresh is floored and keeps existing data', async () => {
  let now = 1_700_000_000_000;
  let attempts = 0;
  const fetchImpl = async () => { attempts++; throw new Error('network down'); };
  const { store } = tempStore(fetchImpl, () => now);
  assert.equal(store.refreshIfDue('start'), true);
  await assert.rejects(store.refreshing, /network down/);
  assert.equal(attempts, 1);
  assert.equal(store.info().lastError, 'network down');
  assert.equal(store.refreshIfDue('start'), false);
  now += ATTEMPT_FLOOR_MS;
  assert.equal(store.refreshIfDue('start'), true);
  await assert.rejects(store.refreshing, /network down/);
  assert.equal(attempts, 2);
  assert.deepEqual(store.entries(), []);
});

test('in-flight refresh is deduplicated', async () => {
  let release;
  const fetchImpl = () => new Promise((resolve) => { release = resolve; });
  const { store } = tempStore(fetchImpl, () => 1_700_000_000_000);
  assert.equal(store.refreshIfDue('manual'), true);
  assert.equal(store.refreshIfDue('manual'), false);
  release({
    ok: true, status: 200, statusText: 'OK',
    headers: { get: () => null }, json: async () => raw,
  });
  await store.refreshing;
  assert.equal(store.entries().length, 3);
});

test('auto-refresh toggle gates background refresh; refreshNow forces and reports info', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts++;
    return {
      ok: true, status: 200, statusText: 'OK',
      headers: { get: () => null }, json: async () => raw,
    };
  };
  const { store } = tempStore(fetchImpl, () => 1_700_000_000_000);
  store.setAutoRefresh(false);
  assert.equal(store.refreshIfDue('start'), false);
  assert.equal(store.refreshIfDue('daily'), false);
  assert.equal(attempts, 0);
  const info = await store.refreshNow();
  assert.equal(attempts, 1);
  assert.equal(info.autoRefresh, false);
  assert.equal(info.count, 3);
  assert.equal(info.refreshing, false);
  assert.ok(info.updatedAt);
  assert.ok(info.lastSuccessAt);
  assert.equal(info.lastError, undefined);
  store.setAutoRefresh(true);
  assert.equal(store.info().autoRefresh, true);
});

test('legacy-schema snapshot refreshes unconditionally and rewrites at current schema', async () => {
  // Regression: a snapshot written before reasoningLevels existed carries an
  // ETag for the same upstream document, so a conditional refresh gets 304
  // and the rows never gain reasoningLevels (deepseek-v4-flash stayed
  // off/high/max, missing low, after "Refresh metadata").
  const legacy = {
    fetchedAt: new Date().toISOString(), source: 'https://models.dev/api.json',
    etag: 'etag-legacy', providers: 1, count: 1,
    models: {
      'deepseek-v4-flash': { provider: 'deepseek', reasoning: true },
    },
  };
  const upstream = {
    deepseek: {
      models: {
        'deepseek-v4-flash': {
          reasoning: true,
          reasoning_options: [
            { type: 'toggle' },
            { type: 'effort', values: ['low', 'high', 'max'] },
          ],
        },
      },
    },
  };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(options?.headers?.['if-none-match']);
    if (options?.headers?.['if-none-match']) {
      return { ok: false, status: 304, statusText: 'Not Modified', headers: { get: () => null } };
    }
    return {
      ok: true, status: 200, statusText: 'OK',
      headers: { get: (name) => (name === 'etag' ? 'etag-current' : null) },
      json: async () => upstream,
    };
  };
  const { file, store } = tempStore(fetchImpl, () => Date.now());
  fs.writeFileSync(file, JSON.stringify(legacy));

  // Fresh file, but legacy schema is due on start regardless of age.
  assert.equal(store.refreshIfDue('start'), true);
  await store.refreshing;

  assert.deepEqual(calls, [undefined]); // no conditional request was sent
  const rewritten = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rewritten.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
  assert.equal(rewritten.etag, 'etag-current');
  assert.deepEqual(
    rewritten.models['deepseek-v4-flash'].reasoningLevels,
    ['off', 'low', 'high', 'max'],
  );
  assert.deepEqual(store.entries()[0].reasoningLevels, ['off', 'low', 'high', 'max']);
  // Upgraded file is fresh and current: start refresh is floored again.
  assert.equal(store.refreshIfDue('start'), false);
});
