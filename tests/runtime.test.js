import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SnapshotStore } from '../lib/snapshot.js';
import {
  installAdapterSeam, setBundledCandidates, __internals, resolveCapabilities,
} from '../lib/index.js';
import { piAi } from './helpers.js';

// Point the snapshot store at an empty temp file so tests never read the
// developer's real DSH_HOME.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-api-runtime-'));
__internals.setSnapshotStore(new SnapshotStore({ file: path.join(dir, 'snapshot.json') }));
setBundledCandidates([
  piAi({
    id: 'claude-sonnet-4-5', route: 'anthropic', provider: 'anthropic',
    contextWindow: 200000, maxTokens: 64000, input: ['text', 'image'],
    reasoning: true,
    thinkingLevelMap: { off: 'off', low: 'low', medium: 'medium', high: 'high', max: 'max' },
  }),
]);

function fakeAdapterClass() {
  const model = {
    id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', api: 'openai-completions',
    provider: 'gw', contextWindow: 262144, maxTokens: 32768, input: ['text'], reasoning: false,
  };
  const collection = {
    getModel: (provider, id) => (id === model.id ? model : undefined),
    getModels: () => [model],
  };
  const snapshot = { profiles: new Map(), models: collection };
  class FakeAdapter {
    current() { return snapshot; }
    modelInfo(snap, provider, id) {
      const resolved = snap.models.getModel(provider, id);
      return {
        provider, id, name: resolved.name,
        inputModalities: [...resolved.input],
        context: { contextWindow: resolved.contextWindow },
      };
    }
  }
  return FakeAdapter;
}

function settingsServiceWith(providers) {
  return {
    describe: () => [{
      ns: 'llm-pi-ai', revision: 1, base: {}, user: { providers },
    }],
  };
}

test('adapter seam enriches getModel/getModels/modelInfo incl. context+max', () => {
  __internals.setSettingsService(settingsServiceWith({
    gw: { api: 'openai-completions', models: [{ id: 'claude-sonnet-4-5' }] },
  }));
  const FakeAdapter = fakeAdapterClass();
  const report = installAdapterSeam(FakeAdapter.prototype, {});
  assert.equal(report.status, 'installed');
  const adapter = new FakeAdapter();
  const snapshot = adapter.current();
  const model = snapshot.models.getModel('gw', 'claude-sonnet-4-5');
  assert.equal(model.contextWindow, 200000);
  assert.equal(model.maxTokens, 64000);
  assert.deepEqual(model.input, ['text', 'image']);
  assert.equal(model.reasoning, true);
  assert.equal(model.thinkingLevelMap.off, 'none');
  assert.equal(model.compat.supportsDeveloperRole, false);
  assert.equal(snapshot.models.getModels('gw')[0].contextWindow, 200000);

  const info = adapter.modelInfo(snapshot, 'gw', 'claude-sonnet-4-5');
  assert.equal(info.context.contextWindow, 200000);
  assert.deepEqual(info.inputModalities, ['text', 'image']);
  assert.ok(info.reasoning.efforts.some((e) => e.id === 'high'));
  assert.equal(info.reasoning.defaultEffort, 'medium');
});

test('declared false/text-only in settings blocks runtime enrichment', () => {
  __internals.setSettingsService(settingsServiceWith({
    gw: {
      api: 'openai-completions',
      models: [{ id: 'claude-sonnet-4-5', reasoningEfforts: false, input: ['text'], contextWindow: 64000 }],
    },
  }));
  const FakeAdapter = fakeAdapterClass();
  installAdapterSeam(FakeAdapter.prototype, {});
  const adapter = new FakeAdapter();
  const model = adapter.current().models.getModel('gw', 'claude-sonnet-4-5');
  assert.equal(model.reasoning, false);
  assert.deepEqual(model.input, ['text']);
  assert.equal(model.contextWindow, 262144); // untouched; adapter applies declared 64000 itself
});

test('unreadable declarations fail closed: no enrichment', () => {
  __internals.setSettingsService({
    describe: () => { throw new Error('settings exploded'); },
  });
  const FakeAdapter = fakeAdapterClass();
  installAdapterSeam(FakeAdapter.prototype, {});
  const adapter = new FakeAdapter();
  const model = adapter.current().models.getModel('gw', 'claude-sonnet-4-5');
  assert.equal(model.contextWindow, 262144);
  assert.equal(model.reasoning, false);
});

test('seam takeover restores originals; unsupported shape is a no-op', () => {
  __internals.setSettingsService(settingsServiceWith({ gw: { models: [{ id: 'claude-sonnet-4-5' }] } }));
  const FakeAdapter = fakeAdapterClass();
  assert.equal(installAdapterSeam(FakeAdapter.prototype, {}).status, 'installed');
  assert.equal(installAdapterSeam(FakeAdapter.prototype, {}).status, 'taken-over');
  const adapter = new FakeAdapter();
  assert.equal(adapter.current().models.getModel('gw', 'claude-sonnet-4-5').contextWindow, 200000);

  class Broken { current() { return {}; } }
  assert.equal(installAdapterSeam(Broken.prototype, {}).status, 'unsupported');
});

test('public resolveCapabilities uses bundled candidates + source reporting', () => {
  const cap = resolveCapabilities({ id: 'gw/claude-sonnet-4-5' });
  assert.equal(cap.modelEntry.contextWindow, 200000);
  assert.equal(cap.sources.match.source, 'pi-ai-catalog');
  assert.equal(cap.sources.matchedInModelsDev, null);
});
