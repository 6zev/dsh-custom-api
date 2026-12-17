import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  discoverConfiguredProviders, fetchAdHocListing, listingUrl, parseDiscoverArgs,
  resolveProviderCredential,
} from '../lib/discover.js';
import { apply, resolveCapabilities, __internals } from '../lib/index.js';

// No snapshot file / network refresh in tests.
__internals.setSnapshotStore({
  file: '/tmp/dsh-custom-api-test-snapshot.json',
  stampKey: 'test',
  entries: () => [],
  refreshIfDue: () => false,
});

const resolve = (raw, opts = {}) => resolveCapabilities(raw, { ...opts, candidates: [] });

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
  };
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    return handler(String(url), init, calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const chatList = (...ids) => ({ data: ids.map((id) => ({ id })) });

function discover(overrides = {}) {
  return discoverConfiguredProviders({
    providers: {},
    resolve,
    saveModels: async () => {},
    env: {},
    fetchImpl: fakeFetch(() => jsonResponse(chatList('model-a'))),
    ...overrides,
  });
}

test('parseDiscoverArgs: all / single id / legacy URL / invalid', () => {
  assert.deepEqual(parseDiscoverArgs(''), { mode: 'all-configured' });
  assert.deepEqual(parseDiscoverArgs('  my-gw '), { mode: 'configured', providerId: 'my-gw' });
  assert.deepEqual(parseDiscoverArgs('https://gw.example/v1 sk-x my-gw'), {
    mode: 'adhoc', baseURL: 'https://gw.example/v1', apiKey: 'sk-x', providerId: 'my-gw',
  });
  assert.equal(parseDiscoverArgs('a b').mode, 'invalid');
});

test('no-arg discovery covers all providers; skips and failures do not stop the rest', async () => {
  const saved = [];
  const fetchImpl = fakeFetch((url) => {
    if (url.startsWith('https://bad.example')) return jsonResponse({}, 500);
    return jsonResponse(chatList('model-a', 'text-embedding-3'));
  });
  const result = await discover({
    providers: {
      good: { api: 'openai-completions', baseURL: 'https://good.example/v1', models: [{ id: 'old-model' }] },
      bad: { api: 'openai-completions', baseURL: 'https://bad.example/v1', models: [] },
      'no-url': { api: 'openai-completions', models: [] },
      azure: { api: 'azure-openai-responses', baseURL: 'https://az.example', models: [] },
    },
    fetchImpl,
    saveModels: async (id, models) => saved.push([id, models.map((m) => m.id)]),
  });
  assert.equal(result.mode, 'all-configured');
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.providers.map((r) => [r.providerId, r.status]), [
    ['good', 'success'], ['bad', 'error'], ['no-url', 'skipped'], ['azure', 'skipped'],
  ]);
  assert.match(result.providers[2].reason, /baseURL/);
  assert.match(result.providers[3].reason, /azure-openai-responses/);
  const good = result.providers[0];
  assert.equal(good.totalChatModels, 1);
  assert.equal(good.skippedNonChatCount, 1);
  assert.deepEqual(good.addedModels, ['model-a']);
  assert.deepEqual(good.removedModels, ['old-model']);
  assert.deepEqual(saved, [['good', ['model-a']]]);
  assert.equal(result.totals.succeeded, 1);
  assert.equal(result.totals.failed, 1);
  assert.equal(result.totals.skipped, 2);
});

test('single provider id; unknown id lists available ids', async () => {
  const providers = {
    one: { api: 'openai-responses', baseURL: 'https://one.example/v1', models: [] },
    two: { api: 'openai-responses', baseURL: 'https://two.example/v1', models: [] },
  };
  const result = await discover({ providers, providerId: 'two' });
  assert.equal(result.mode, 'configured');
  assert.deepEqual(result.providers.map((r) => r.providerId), ['two']);
  await assert.rejects(
    discover({ providers, providerId: 'nope' }),
    /Không có provider "nope".*one, two/,
  );
});

test('credential ref via service, env fallback, stored record', async () => {
  const seen = [];
  const viaService = await resolveProviderCredential('gw', { apiKeyEnv: 'GW_KEY' }, {
    credentials: { resolve: async (ref) => { seen.push(ref); return { value: 'svc-secret' }; } },
    env: {},
  });
  assert.equal(viaService.apiKey, 'svc-secret');
  assert.deepEqual(seen, ['GW_KEY']);

  const viaEnv = await resolveProviderCredential('gw', { apiKeyEnv: 'GW_KEY' }, {
    credentials: { resolve: async () => undefined },
    env: { GW_KEY: 'env-secret' },
  });
  assert.equal(viaEnv.apiKey, 'env-secret');

  const viaRecord = await resolveProviderCredential('my-gw', {}, {
    credentials: {
      readRecord: async (key) => {
        assert.equal(key, 'llm-pi-ai/my-gw');
        return { kind: 'api-key', key: 'record-secret' };
      },
    },
    env: {},
  });
  assert.equal(viaRecord.apiKey, 'record-secret');

  const none = await resolveProviderCredential('gw', {}, { credentials: undefined, env: {} });
  assert.equal(none.apiKey, undefined);
});

test('missing credential ref: error names the ref, no fetch happens', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatList('model-a')));
  const result = await discover({
    providers: {
      gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'MISSING_GW_KEY', models: [] },
    },
    credentials: { resolve: async () => undefined },
    fetchImpl,
  });
  assert.equal(result.providers[0].status, 'error');
  assert.match(result.providers[0].error, /MISSING_GW_KEY/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('legacy raw apiKeyEnv is used as key but never leaks into result or warnings', async () => {
  const secret = 'sk-legacy-raw-secret';
  const warnings = [];
  const fetchImpl = fakeFetch(() => jsonResponse(chatList('model-a')));
  const result = await discover({
    providers: {
      gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: secret, models: [] },
    },
    fetchImpl,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.providers[0].status, 'success');
  assert.equal(result.providers[0].credentialSource, 'legacy-raw');
  assert.equal(fetchImpl.calls[0].headers.Authorization, `Bearer ${secret}`);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!warnings.join('\n').includes(secret));
  assert.equal(warnings.length, 1);
});

test('provider headers are sent (auth overwrites) but never returned', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(chatList('model-a')));
  const result = await discover({
    providers: {
      gw: {
        api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'GW_KEY',
        headers: { 'X-Custom': 'header-secret', Authorization: 'Bearer stale' },
        models: [],
      },
    },
    credentials: { resolve: async () => ({ value: 'real-secret' }) },
    fetchImpl,
  });
  assert.equal(fetchImpl.calls[0].headers['X-Custom'], 'header-secret');
  assert.equal(fetchImpl.calls[0].headers.Authorization, 'Bearer real-secret');
  assert.ok(!JSON.stringify(result).includes('header-secret'));
  assert.ok(!JSON.stringify(result).includes('real-secret'));
});

test('anthropic listing URL/auth and google listing URL/auth/parse', async () => {
  assert.equal(
    listingUrl('https://gw.example/v1', 'anthropic-messages'),
    'https://gw.example/v1/models?limit=1000',
  );
  assert.equal(
    listingUrl('https://gw.example', 'anthropic-messages'),
    'https://gw.example/v1/models?limit=1000',
  );
  const fetchImpl = fakeFetch((url) => {
    if (url.includes('anthropic.example')) return jsonResponse(chatList('claude-x'));
    return jsonResponse({
      models: [{
        name: 'models/gemini-x', displayName: 'Gemini X',
        inputTokenLimit: 1048576, outputTokenLimit: 65536,
        supportedGenerationMethods: ['generateContent'],
      }, {
        name: 'models/embed-x', displayName: 'Embed X',
        supportedGenerationMethods: ['embedContent'],
      }],
    });
  });
  const saved = new Map();
  const result = await discover({
    providers: {
      anth: { api: 'anthropic-messages', baseURL: 'https://anthropic.example/v1', apiKeyEnv: 'A_KEY', models: [] },
      goog: { api: 'google-generative-ai', baseURL: 'https://google.example/v1beta', apiKeyEnv: 'G_KEY', models: [] },
    },
    credentials: { resolve: async (ref) => ({ value: `${ref}-value` }) },
    fetchImpl,
    saveModels: async (id, models) => saved.set(id, models),
  });
  assert.equal(result.totals.succeeded, 2);
  assert.equal(fetchImpl.calls[0].url, 'https://anthropic.example/v1/models?limit=1000');
  assert.equal(fetchImpl.calls[0].headers['x-api-key'], 'A_KEY-value');
  assert.equal(fetchImpl.calls[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(fetchImpl.calls[1].url, 'https://google.example/v1beta/models?pageSize=1000');
  assert.equal(fetchImpl.calls[1].headers['x-goog-api-key'], 'G_KEY-value');
  const gemini = saved.get('goog')[0];
  assert.equal(gemini.id, 'gemini-x');
  assert.equal(gemini.name, 'Gemini X');
  assert.equal(gemini.contextWindow, 1048576);
  assert.equal(gemini.maxTokens, 65536);
  assert.equal(result.providers[1].skippedNonChatCount, 1);
});

test('404 on primary listing URL falls back to alternate /v1 spelling once', async () => {
  const fetchImpl = fakeFetch((url) => (
    url === 'https://gw.example/models' ? jsonResponse({}, 404) : jsonResponse(chatList('model-a'))
  ));
  const result = await discover({
    providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.example', models: [] } },
    fetchImpl,
  });
  assert.equal(result.providers[0].status, 'success');
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    'https://gw.example/models',
    'https://gw.example/v1/models',
  ]);
});

test('empty chat-model list does not wipe existing models', async () => {
  let saveCalls = 0;
  const result = await discover({
    providers: {
      gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [{ id: 'keep-me' }] },
    },
    fetchImpl: fakeFetch(() => jsonResponse({ data: [] })),
    saveModels: async () => { saveCalls++; },
  });
  assert.equal(result.providers[0].status, 'error');
  assert.match(result.providers[0].error, /giữ nguyên/);
  assert.equal(saveCalls, 0);
});

test('ad-hoc fetch keeps URL trying and supports google protocol', async () => {
  const fetchImpl = fakeFetch((url) => (
    url.endsWith('/v1/models')
      ? jsonResponse({}, 404)
      : jsonResponse({ models: [{ name: 'models/gemini-y', inputTokenLimit: 1000 }] })
  ));
  const { url, models } = await fetchAdHocListing({
    baseURL: 'https://google.example/v1beta', apiKey: 'g-secret',
    api: 'google-generative-ai', fetchImpl,
  });
  assert.equal(url, 'https://google.example/v1beta/models');
  assert.equal(models[0].id, 'gemini-y');
  assert.equal(fetchImpl.calls[0].headers['x-goog-api-key'], 'g-secret');
});

/* Integration through apply(): tool modes, command syntax, config save. */

function fakeContext({ providers, credentials }) {
  const config = { providers: structuredClone(providers) };
  const entry = { options: { id: 'llm-pi-ai', name: 'llm-pi-ai' } };
  const tools = new Map();
  const commands = new Map();
  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {},
    credentials,
    get: (name) => (name === 'credentials' ? credentials : undefined),
    on() {},
    effect() {},
    inject(names, callback) {
      const scoped = {};
      if (names.includes('credentials')) scoped.credentials = credentials;
      callback(scoped);
    },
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
      execute: async ({ name, arguments: args }) => {
        try {
          return { isError: false, value: await tools.get(name).execute(args) };
        } catch (err) {
          return { isError: true, error: err };
        }
      },
    },
    commands: { register: (command) => commands.set(command.name, command) },
  };
  __internals.setSettingsService({
    describe: () => [{ ns: 'llm-pi-ai', revision: 1, base: {}, user: { providers } }],
  });
  apply(ctx);
  return { ctx, config, tools, commands };
}

test('apply wiring: tool all-configured preserves provider + declared model fields on save', async () => {
  const secret = 'sk-legacy-keep-me';
  const providers = {
    gw: {
      api: 'openai-completions',
      baseURL: 'https://gw.example/v1',
      displayName: 'My GW',
      apiKeyEnv: secret,
      headers: { 'X-Custom': 'header-secret' },
      compat: { supportsDeveloperRole: true },
      defaults: { reasoningEffort: 'high' },
      modelOverrides: { 'model-a': { contextWindow: 999 } },
      models: [{ id: 'model-a', contextWindow: 12345, reasoningEfforts: false }],
    },
  };
  const { config, tools } = fakeContext({ providers, credentials: undefined });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch(() => jsonResponse(chatList('model-a', 'model-b')));
  try {
    const result = await tools.get('discover_custom_models').execute({});
    assert.equal(result.mode, 'all-configured');
    assert.equal(result.providers[0].status, 'success');
    assert.deepEqual(result.providers[0].addedModels, ['model-b']);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(!JSON.stringify(result).includes('header-secret'));
  } finally {
    globalThis.fetch = originalFetch;
  }
  const saved = config.providers.gw;
  assert.equal(saved.api, 'openai-completions');
  assert.equal(saved.baseURL, 'https://gw.example/v1');
  assert.equal(saved.displayName, 'My GW');
  assert.equal(saved.apiKeyEnv, secret); // legacy value not rewritten
  assert.deepEqual(saved.headers, { 'X-Custom': 'header-secret' });
  assert.deepEqual(saved.compat, { supportsDeveloperRole: true });
  assert.deepEqual(saved.defaults, { reasoningEffort: 'high' });
  assert.deepEqual(saved.modelOverrides, { 'model-a': { contextWindow: 999 } });
  assert.deepEqual(saved.models.map((m) => m.id), ['model-a', 'model-b']);
  assert.equal(saved.models[0].contextWindow, 12345); // hand-declared wins
  assert.equal(saved.models[0].reasoningEfforts, false);
});

test('apply wiring: command no-arg / single id / unknown id / legacy URL', async () => {
  const providers = {
    gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [] },
  };
  const { commands } = fakeContext({ providers, credentials: undefined });
  const handler = commands.get('discover-models').handler;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch(() => jsonResponse(chatList('model-a')));
  try {
    const all = await handler({ rawInput: '' });
    assert.equal(all.kind, 'success');
    assert.match(all.text, /gw: 1 chat models/);

    const single = await handler({ rawInput: 'gw' });
    assert.equal(single.kind, 'success');

    const unknown = await handler({ rawInput: 'nope' });
    assert.equal(unknown.kind, 'error');
    assert.match(unknown.text, /Không có provider "nope".*gw/);

    const legacy = await handler({ rawInput: 'https://adhoc.example/v1 sk-x adhoc-gw' });
    assert.equal(legacy.kind, 'success');
    assert.match(legacy.text, /adhoc-gw/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
