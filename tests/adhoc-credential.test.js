import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, __internals } from '../lib/index.js';

__internals.setSnapshotStore({
  file: '/tmp/dsh-custom-api-test-snapshot.json',
  stampKey: 'test',
  entries: () => [],
  refreshIfDue: () => false,
});

const chatList = (...ids) => ({ data: ids.map((id) => ({ id })) });
function jsonResponse(body) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body };
}

/** apply() wiring with a fake credentials service + configEditor. */
function fakeContext({ providers = {}, credentials, editError } = {}) {
  const config = { providers: structuredClone(providers) };
  const entry = { options: { id: 'llm-pi-ai', name: 'llm-pi-ai' } };
  const tools = new Map();
  const commands = new Map();
  const logs = [];
  const ctx = {
    logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)) },
    llm: {},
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
        if (editError) throw editError;
        const next = change(structuredClone(config), {});
        // Mirror llm-pi-ai 0.4 credentialRef() validation on save.
        for (const provider of Object.values(next.providers ?? {})) {
          if (provider.apiKeyEnv !== undefined
              && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv)) {
            throw new Error(
              `credential ref "${provider.apiKeyEnv}" must match /^[A-Za-z_][A-Za-z0-9_]*$/`,
            );
          }
        }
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
  __internals.setCredentialsService(undefined);
  apply(ctx);
  return { config, tools, commands, logs };
}

function fakeCredentials(store = new Map()) {
  return {
    store,
    resolve: async (ref) => (store.has(ref) ? { value: store.get(ref) } : undefined),
    set: async (ref, value) => { store.set(ref, value); },
    readRecord: async () => undefined,
  };
}

async function withFetch(fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(chatList('model-a'));
  try { return await fn(); } finally { globalThis.fetch = originalFetch; }
}

test('ad-hoc discover stores key via credentials service, config holds only a ref', async () => {
  const secret = 'sk-adhoc-secret-1234567890';
  const credentials = fakeCredentials();
  const { config, tools, logs } = fakeContext({ credentials });
  const result = await withFetch(() => tools.get('discover_custom_models').execute({
    baseURL: 'https://adhoc.example/v1', apiKey: secret, providerId: 'adhoc-gw',
  }));
  assert.equal(result.savedToDsh, true);
  assert.equal(result.saveError, null);
  const saved = config.providers['adhoc-gw'];
  assert.match(saved.apiKeyEnv, /^[A-Za-z_][A-Za-z0-9_]*$/);
  assert.notEqual(saved.apiKeyEnv, secret);
  assert.equal(credentials.store.get(saved.apiKeyEnv), secret);
  assert.ok(!JSON.stringify(config).includes(secret), 'key must not land in config');
  assert.ok(!JSON.stringify(result).includes(secret), 'key must not land in result');
  assert.ok(!logs.join('\n').includes(secret), 'key must not land in logs');
});

test('ad-hoc discover reuses an existing valid credential ref', async () => {
  const secret = 'sk-rotated-secret-0987654321';
  const credentials = fakeCredentials();
  const providers = {
    gw: {
      api: 'openai-completions', baseURL: 'https://gw.example/v1',
      apiKeyEnv: 'MY_GW_KEY', models: [],
    },
  };
  const { config, tools } = fakeContext({ providers, credentials });
  const result = await withFetch(() => tools.get('discover_custom_models').execute({
    baseURL: 'https://gw.example/v1', apiKey: secret, providerId: 'gw',
  }));
  assert.equal(result.savedToDsh, true);
  assert.equal(config.providers.gw.apiKeyEnv, 'MY_GW_KEY');
  assert.equal(credentials.store.get('MY_GW_KEY'), secret);
  assert.ok(!JSON.stringify(config).includes(secret));
});

test('ad-hoc save failure scrubs the key from saveError and command text', async () => {
  const secret = 'sk-leaky-secret-abcdef';
  const credentials = fakeCredentials();
  const { tools, commands } = fakeContext({
    credentials,
    editError: new Error(`credential ref "${secret}" must match /^[A-Za-z_][A-Za-z0-9_]*$/`),
  });
  const result = await withFetch(() => tools.get('discover_custom_models').execute({
    baseURL: 'https://adhoc.example/v1', apiKey: secret, providerId: 'adhoc-gw',
  }));
  assert.equal(result.savedToDsh, false);
  assert.ok(result.saveError, 'saveError reported');
  assert.ok(!JSON.stringify(result).includes(secret), 'key scrubbed from result');

  const reply = await withFetch(() => commands.get('discover-models').handler({
    rawInput: `https://adhoc.example/v1 ${secret} adhoc-gw`,
  }));
  assert.ok(!reply.text.includes(secret), 'key scrubbed from command text');
});

test('ad-hoc discover without credentials service fails clear, never stores raw key', async () => {
  const secret = 'sk-nostore-secret-xyz';
  const { config, tools } = fakeContext({ credentials: undefined });
  const result = await withFetch(() => tools.get('discover_custom_models').execute({
    baseURL: 'https://adhoc.example/v1', apiKey: secret, providerId: 'adhoc-gw',
  }));
  assert.equal(result.savedToDsh, false);
  assert.match(result.saveError, /credentials/i);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!JSON.stringify(config).includes(secret), 'no raw-key fallback in config');
  assert.equal(config.providers['adhoc-gw'], undefined);
});
