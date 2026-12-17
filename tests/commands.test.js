import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, parseModelInfoArgs, __internals } from '../lib/index.js';
import { candidate } from './helpers.js';

/**
 * Command wiring regression suite.
 *
 * DSH 0.2.2's tools service execute() is a BATCH executor
 * (ToolBatchInput {calls:[...]}); the 1.2.0 slash commands fed it a
 * single-call shape and every invocation died with
 * "Tool batch execution failed" on a real DSH. The fake below throws
 * exactly that if any command touches it again.
 */

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
  };
}
const chatList = (...ids) => ({ data: ids.map((id) => ({ id })) });

function fakeSnapshot(overrides = {}) {
  return {
    file: '/tmp/dsh-custom-api-test-snapshot.json',
    stampKey: `test-${Math.random()}`,
    entries: () => [],
    refreshIfDue: () => false,
    setAutoRefresh() {},
    info: () => ({
      autoRefresh: true, refreshing: false, count: 10182,
      updatedAt: '2026-12-17T00:00:00.000Z',
    }),
    refreshNow: async () => ({
      autoRefresh: true, refreshing: false, count: 10190,
      updatedAt: '2026-12-17T01:00:00.000Z',
    }),
    ...overrides,
  };
}

function fakeContext({ providers = {}, pluginConfig, snapshot } = {}) {
  __internals.setSnapshotStore(snapshot ?? fakeSnapshot());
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
  apply(ctx, pluginConfig);
  return { ctx, config, tools, commands };
}

const invoke = (commands, name, rawInput = '') =>
  commands.get(name).handler({ rawInput, signal: undefined });

test('all five commands register; discover-models does not record input', () => {
  const { commands } = fakeContext();
  assert.deepEqual(
    [...commands.keys()].sort(),
    ['custom-api-status', 'discover-models', 'enhance-models', 'model-info', 'refresh-metadata'],
  );
  // Legacy syntax can carry an apiKey: rawInput must stay out of the log.
  assert.equal(commands.get('discover-models').recordInput, false);
  assert.equal(commands.get('enhance-models').input.hint, '[providerId]');
  assert.equal(commands.get('model-info').input.hint, '<modelId> [providerId]');
});

test('/enhance-models fills missing fields and summarizes per provider', async () => {
  const providers = {
    gw: {
      api: 'openai-completions',
      baseURL: 'https://gw.example/v1',
      models: [
        { id: 'm-a', context_length: 100000, max_output_tokens: 8000 },
        { id: 'm-b', contextWindow: 555, reasoningEfforts: false },
      ],
    },
    empty: { api: 'openai-completions', baseURL: 'https://e.example/v1', models: [] },
  };
  const { commands, config } = fakeContext({ providers });
  const result = await invoke(commands, 'enhance-models');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /2 provider: 1\/2 model đã đổi/);
  assert.match(result.text, /- gw: 2 model, 1 đã đổi \(contextWindow×1, maxTokens×1\)/);
  assert.match(result.text, /- empty: 0 model, 0 đã đổi/);
  assert.ok(!result.text.includes('updatedReport')); // no raw JSON dump
  assert.equal(config.providers.gw.models[0].contextWindow, 100000);
  assert.equal(config.providers.gw.models[1].contextWindow, 555); // declared wins
});

test('/enhance-models [providerId] scopes work; unknown id errors with available ids', async () => {
  const providers = {
    gw: { api: 'openai-completions', models: [{ id: 'm-a', context_length: 100000 }] },
    other: { api: 'openai-completions', models: [{ id: 'm-b', context_length: 200000 }] },
  };
  const { commands, config } = fakeContext({ providers });
  const scoped = await invoke(commands, 'enhance-models', 'gw');
  assert.equal(scoped.kind, 'success');
  assert.match(scoped.text, /1 provider/);
  assert.equal(config.providers.gw.models[0].contextWindow, 100000);
  assert.equal(config.providers.other.models[0].contextWindow, undefined);

  const unknown = await invoke(commands, 'enhance-models', 'nope');
  assert.equal(unknown.kind, 'error');
  assert.match(unknown.text, /Không có provider "nope".*gw, other/);

  const usage = await invoke(commands, 'enhance-models', 'gw extra');
  assert.equal(usage.kind, 'error');
  assert.match(usage.text, /Cách dùng: \/enhance-models \[providerId\]/);
});

test('enhance tool details carry changed models only, capped at 200', async () => {
  const models = Array.from({ length: 250 }, (_, i) => ({
    id: `m-${i}`, context_length: 100000,
  }));
  models.push({ id: 'unchanged', contextWindow: 123 });
  const providers = { gw: { api: 'openai-completions', models } };
  const { tools } = fakeContext({ providers });
  const result = await tools.get('enhance_existing_providers').execute({});
  const report = result.updatedReport.gw;
  assert.equal(report.totalModels, 251);
  assert.equal(report.changedModels, 250);
  assert.equal(report.details.length, 200);
  assert.equal(report.detailsTruncated, 50);
  assert.ok(report.details.every((d) => d.changedFields.length > 0));
});

test('/discover-models configured, single-id and legacy URL paths run locally', async () => {
  const providers = {
    gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [] },
  };
  const { commands } = fakeContext({ providers });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(chatList('model-a'));
  try {
    const all = await invoke(commands, 'discover-models', '');
    assert.equal(all.kind, 'success');
    assert.match(all.text, /gw: 1 chat models/);

    const single = await invoke(commands, 'discover-models', 'gw');
    assert.equal(single.kind, 'success');

    const legacy = await invoke(commands, 'discover-models', 'https://adhoc.example/v1 sk-x adhoc-gw');
    assert.equal(legacy.kind, 'success');
    assert.match(legacy.text, /adhoc-gw/);
    assert.ok(!legacy.text.includes('sk-x'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ad-hoc discover tool caps model details at 200 with truncated count', async () => {
  const { tools } = fakeContext();
  const ids = Array.from({ length: 250 }, (_, i) => `model-${i}`);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(chatList(...ids));
  try {
    const result = await tools.get('discover_custom_models').execute({
      baseURL: 'https://adhoc.example/v1', providerId: 'adhoc', autoSave: false,
    });
    assert.equal(result.totalChatModels, 250);
    assert.equal(result.models.length, 200);
    assert.equal(result.modelsTruncated, 50);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('/custom-api-status reports refresh settings, schedule, models.dev, providers', async () => {
  const providers = {
    gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [] },
    gw2: { api: 'openai-completions', baseURL: 'https://gw2.example/v1', models: [] },
  };
  const { commands } = fakeContext({
    providers,
    pluginConfig: {
      autoRefresh: true, refreshIntervalMinutes: 15,
      refreshOnStartup: false, modelsDevAutoRefresh: true,
    },
  });
  const result = await invoke(commands, 'custom-api-status');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /Refresh nền: bật \(chu kỳ 15 phút, refresh khi khởi động: tắt\)/);
  assert.match(result.text, /Đang chạy: không/);
  assert.match(result.text, /Lần chạy gần nhất:/);
  assert.match(result.text, /Lần chạy tới:/);
  assert.match(result.text, /models\.dev: 10\.182 model, cập nhật 2026-12-17T00:00:00\.000Z, tự refresh: bật/);
  assert.match(result.text, /Provider đã cấu hình: 2/);
});

test('/refresh-metadata forces models.dev refresh; failure is scrubbed', async () => {
  const ok = fakeContext();
  const result = await invoke(ok.commands, 'refresh-metadata');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /10\.190 model, cập nhật 2026-12-17T01:00:00\.000Z/);

  const failing = fakeContext({
    snapshot: fakeSnapshot({
      refreshNow: async () => { throw new Error('fetch failed for sk-secretkey123456'); },
    }),
  });
  const failed = await invoke(failing.commands, 'refresh-metadata');
  assert.equal(failed.kind, 'error');
  assert.ok(!failed.text.includes('sk-secretkey123456'));
});

test('/model-info shows declared fields with sources for a configured model', async () => {
  const providers = {
    gw: {
      api: 'openai-completions',
      baseURL: 'https://gw.example/v1',
      models: [{
        id: 'chan/model-a', contextWindow: 123456, maxTokens: 4096,
        input: ['text'], reasoningEfforts: false,
      }],
    },
  };
  const { commands } = fakeContext({ providers });
  for (const input of ['chan/model-a', 'chan/model-a gw']) {
    const result = await invoke(commands, 'model-info', input);
    assert.equal(result.kind, 'success', input);
    assert.match(result.text, /Model: chan\/model-a \(provider: gw\)/);
    assert.match(result.text, /contextWindow: 123\.456 \(nguồn: khai báo của bạn/);
    assert.match(result.text, /input: text \(nguồn: khai báo của bạn/);
    assert.match(result.text, /reasoningEfforts: tắt \(nguồn: khai báo của bạn/);
  }
});

test('/model-info resolves a bare catalog name and says it is not configured', async () => {
  const snapshot = fakeSnapshot({
    entries: () => [candidate({
      id: 'zztest-model-9',
      contextWindow: 200000,
      maxTokens: 64000,
      input: ['text', 'image'],
      reasoning: true,
      thinkingLevelMap: { off: null, low: 'low', medium: 'medium', high: 'high' },
    })],
  });
  const { commands } = fakeContext({ providers: {}, snapshot });
  const result = await invoke(commands, 'model-info', 'zztest-model-9');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /chưa có trong cấu hình provider nào/);
  assert.match(result.text, /contextWindow: 200\.000 \(nguồn: models\.dev\)/);
  assert.match(result.text, /input: text, image/);
  assert.match(result.text, /reasoningEfforts: low, medium, high/);
  assert.match(result.text, /Khớp catalog: models\.dev/);
});

test('/model-info unknown model errors with suggestions; missing id is usage', async () => {
  const snapshot = fakeSnapshot({
    entries: () => [candidate({ id: 'zztest-model-9', contextWindow: 200000 })],
  });
  const { commands } = fakeContext({ providers: {}, snapshot });
  const unknown = await invoke(commands, 'model-info', 'zztest-model-99');
  assert.equal(unknown.kind, 'error');
  assert.match(unknown.text, /Không khớp catalog nào cho model "zztest-model-99"/);
  assert.match(unknown.text, /zztest-model-9/);

  const missing = await invoke(commands, 'model-info', '  ');
  assert.equal(missing.kind, 'error');
  assert.match(missing.text, /Cách dùng: \/model-info <modelId> \[providerId\]/);
});

test('parseModelInfoArgs: last token is provider only on exact configured match', () => {
  assert.deepEqual(parseModelInfoArgs('chan/model-a gw', ['gw']),
    { modelId: 'chan/model-a', providerId: 'gw' });
  assert.deepEqual(parseModelInfoArgs('chan/gw', ['gw']),
    { modelId: 'chan/gw', providerId: undefined });
  assert.deepEqual(parseModelInfoArgs('model-a other', ['gw']),
    { modelId: 'model-a other', providerId: undefined });
  assert.deepEqual(parseModelInfoArgs('gw', ['gw']),
    { modelId: 'gw', providerId: undefined });
  assert.match(parseModelInfoArgs('', ['gw']).error, /Thiếu modelId/);
});
