import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  RefreshScheduler, normalizeRefreshSettings, readRefreshStatus,
  summarizeDiscoveryReport, writeRefreshStatus,
} from '../lib/refresh.js';
import { createCustomApiRoutes, isSameOriginRequest, scrubRouteError } from '../lib/routes.js';
import { discoverConfiguredProviders } from '../lib/discover.js';
import { Config, resolveCapabilities, __internals } from '../lib/index.js';

__internals.setSnapshotStore({
  file: '/tmp/dsh-custom-api-refresh-test-snapshot.json',
  stampKey: 'test',
  entries: () => [],
  refreshIfDue: () => false,
  setAutoRefresh: () => true,
  info: () => ({ autoRefresh: true, refreshing: false, count: 0 }),
});

const report = (overrides = {}) => ({
  status: 'success',
  mode: 'all-configured',
  providers: [{
    providerId: 'gw', status: 'success',
    discoveredEndpoint: 'https://gw.example/v1/models',
    credentialSource: 'credential-ref',
    totalDiscovered: 2, totalChatModels: 1, skippedNonChatCount: 1,
    addedModels: ['model-a'], removedModels: [],
    addedCount: 1, removedCount: 0, savedToDsh: true, unchanged: false,
  }],
  totals: {
    providers: 1, succeeded: 1, skipped: 0, failed: 0,
    totalDiscovered: 2, totalChatModels: 1, skippedNonChatCount: 1,
    addedCount: 1, removedCount: 0, savedProviders: 1, unchangedProviders: 0,
  },
  ...overrides,
});

function fakeClock(start = 1_700_000_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(callback, delay) {
      const id = nextId++;
      const timer = { id, at: now + delay, callback, unref() {} };
      timers.set(id, timer);
      return timer;
    },
    clearTimer(timer) { timers.delete(timer?.id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.values()]
          .filter((timer) => timer.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due.id);
        now = due.at;
        due.callback();
      }
      now = target;
    },
    pending: () => [...timers.values()].map((timer) => timer.at - now),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function schedulerWith({ settings, runAll, clock = fakeClock(), ...rest }) {
  return new RefreshScheduler({
    runAll: runAll ?? (async () => report()),
    getSettings: () => settings,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...rest,
  });
}

test('Config schema: volatile fields with defaults and interval bounds', () => {
  const config = Config({});
  assert.equal(config.autoRefresh.get(), false);
  assert.equal(config.refreshIntervalMinutes.get(), 60);
  assert.equal(config.refreshOnStartup.get(), true);
  assert.equal(config.modelsDevAutoRefresh.get(), true);
  const serialized = JSON.stringify(Config.toJSON());
  assert.match(serialized, /"volatile":true/);
  assert.throws(() => Config({ refreshIntervalMinutes: 1 }), />= 5/);
  assert.throws(() => Config({ refreshIntervalMinutes: 1441 }), /<= 1440/);
});

test('normalizeRefreshSettings reads volatile refs, clamps and defaults', () => {
  assert.deepEqual(normalizeRefreshSettings({
    autoRefresh: { get: () => true },
    refreshIntervalMinutes: { get: () => 2 },
    refreshOnStartup: 'yes',
  }), {
    autoRefresh: true,
    refreshIntervalMinutes: 5,
    refreshOnStartup: true,
    modelsDevAutoRefresh: true,
  });
  assert.equal(normalizeRefreshSettings({ refreshIntervalMinutes: 99999 }).refreshIntervalMinutes, 1440);
  assert.deepEqual(normalizeRefreshSettings(undefined), {
    autoRefresh: false, refreshIntervalMinutes: 60,
    refreshOnStartup: true, modelsDevAutoRefresh: true,
  });
});

test('scheduler: off by default; startup delay then interval when enabled', async () => {
  const clock = fakeClock();
  const settings = { autoRefresh: false, refreshIntervalMinutes: 60, refreshOnStartup: true };
  let runs = 0;
  const scheduler = schedulerWith({
    settings, clock,
    runAll: async () => { runs++; return report(); },
  });
  scheduler.start();
  assert.deepEqual(clock.pending(), []);
  assert.equal(scheduler.status().nextRunAt, null);

  settings.autoRefresh = true;
  scheduler.settingsChanged();
  assert.deepEqual(clock.pending(), [60 * 60 * 1000]);
  clock.advance(60 * 60 * 1000);
  await flush();
  assert.equal(runs, 1);
  assert.equal(scheduler.status().lastTrigger, 'auto');
  assert.deepEqual(clock.pending(), [60 * 60 * 1000]);
  scheduler.dispose();
  assert.deepEqual(clock.pending(), []);

  const startupClock = fakeClock();
  let startupRuns = 0;
  const startup = schedulerWith({
    settings: { autoRefresh: true, refreshIntervalMinutes: 15, refreshOnStartup: true },
    clock: startupClock,
    runAll: async () => { startupRuns++; return report(); },
  });
  startup.start();
  assert.deepEqual(startupClock.pending(), [30 * 1000]);
  startupClock.advance(29 * 1000);
  await flush();
  assert.equal(startupRuns, 0);
  startupClock.advance(1000);
  await flush();
  assert.equal(startupRuns, 1);
  assert.deepEqual(startupClock.pending(), [15 * 60 * 1000]);
  startup.dispose();
});

test('scheduler: interval change reschedules, turning off cancels', async () => {
  const clock = fakeClock();
  const settings = { autoRefresh: true, refreshIntervalMinutes: 60, refreshOnStartup: false };
  const scheduler = schedulerWith({ settings, clock });
  scheduler.start();
  assert.deepEqual(clock.pending(), [60 * 60 * 1000]);
  settings.refreshIntervalMinutes = 15;
  scheduler.settingsChanged();
  assert.deepEqual(clock.pending(), [15 * 60 * 1000]);
  settings.autoRefresh = false;
  scheduler.settingsChanged();
  assert.deepEqual(clock.pending(), []);
  assert.equal(scheduler.status().enabled, false);
  scheduler.dispose();
  await assert.rejects(scheduler.trigger('manual'), /đã dừng/);
});

test('scheduler: identical all runs join; different work queues without overlap', async () => {
  const settings = { autoRefresh: true, refreshIntervalMinutes: 60, refreshOnStartup: false };
  let release;
  let runs = 0;
  const scheduler = schedulerWith({
    settings,
    runAll: () => {
      runs++;
      return new Promise((resolve) => { release = () => resolve(report()); });
    },
  });
  scheduler.start();
  const first = scheduler.trigger('manual');
  const second = scheduler.trigger('settings');
  assert.equal(first, second);
  assert.equal(scheduler.status().running, true);

  const order = [];
  const queued = scheduler.runExclusive(async () => { order.push('single'); return 'single'; }, {
    joinKey: 'provider:gw', trigger: 'manual',
  });
  await flush();
  assert.deepEqual(order, []); // still behind the all-provider run
  release();
  assert.equal((await first).status, 'success');
  assert.equal(await queued, 'single');
  assert.deepEqual(order, ['single']);
  assert.equal(runs, 1);
  // After the queue drains the next automatic run is scheduled again.
  assert.notEqual(scheduler.status().nextRunAt, null);
  scheduler.dispose();
});

test('scheduler: long run does not overlap; next run counts from completion', async () => {
  const clock = fakeClock();
  const settings = { autoRefresh: true, refreshIntervalMinutes: 5, refreshOnStartup: true };
  let release;
  let runs = 0;
  const scheduler = schedulerWith({
    settings, clock,
    runAll: () => {
      runs++;
      return new Promise((resolve) => { release = () => resolve(report()); });
    },
  });
  scheduler.start();
  clock.advance(30 * 1000); // startup run starts and hangs
  await flush();
  assert.equal(runs, 1);
  clock.advance(60 * 60 * 1000); // far past the interval: no second run
  await flush();
  assert.equal(runs, 1);
  release();
  await flush();
  assert.deepEqual(clock.pending(), [5 * 60 * 1000]);
  scheduler.dispose();
});

test('status summary + persistence strip endpoints, model lists and credentials', () => {
  const summary = summarizeDiscoveryReport(report(), {
    trigger: 'auto', startedAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:01:00.000Z',
  });
  const text = JSON.stringify(summary);
  assert.ok(!text.includes('gw.example'));
  assert.ok(!text.includes('credential-ref'));
  assert.ok(!text.includes('addedModels'));
  assert.equal(summary.providers[0].addedCount, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-custom-api-status-'));
  const file = path.join(dir, 'status.json');
  assert.equal(writeRefreshStatus(file, {
    lastRunAt: '2026-12-17T00:00:00.000Z',
    lastFinishedAt: '2026-12-17T00:01:00.000Z',
    lastTrigger: 'auto',
    lastResult: report(),
    nextRunAt: 'ignored',
  }), true);
  const persisted = fs.readFileSync(file, 'utf8');
  assert.ok(!persisted.includes('gw.example'));
  const loaded = readRefreshStatus(file);
  assert.equal(loaded.lastTrigger, 'auto');
  assert.equal(loaded.lastResult.providers[0].providerId, 'gw');
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.tmp-')).length, 0);
  assert.equal(readRefreshStatus(path.join(dir, 'missing.json')), undefined);
});

test('unchanged models skip the config save and report unchanged', async () => {
  const resolve = (raw, opts = {}) => resolveCapabilities(raw, { ...opts, candidates: [] });
  const fetchImpl = async () => ({
    ok: true, status: 200, statusText: 'OK',
    json: async () => ({ data: [{ id: 'model-a' }] }),
  });
  let savedModels;
  const first = await discoverConfiguredProviders({
    providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [] } },
    resolve, fetchImpl, env: {},
    saveModels: async (_id, models) => { savedModels = models; },
  });
  assert.equal(first.providers[0].savedToDsh, true);
  assert.equal(first.providers[0].unchanged, false);

  let saveCalls = 0;
  const second = await discoverConfiguredProviders({
    providers: {
      gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: savedModels },
    },
    resolve, fetchImpl, env: {},
    saveModels: async () => { saveCalls++; },
  });
  assert.equal(second.providers[0].unchanged, true);
  assert.equal(second.providers[0].savedToDsh, false);
  assert.equal(second.totals.unchangedProviders, 1);
  assert.equal(saveCalls, 0);
});

function fakeResponse() {
  return {
    statusCode: undefined,
    headers: {},
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(body) { this.body = body; },
    json() { return JSON.parse(this.body); },
  };
}

test('routes: same-origin guard, status and refresh handlers, error scrubbing', async () => {
  assert.equal(isSameOriginRequest({ headers: {} }), true);
  assert.equal(isSameOriginRequest({
    headers: { host: 'localhost:3080', origin: 'http://localhost:3080' },
  }), true);
  assert.equal(isSameOriginRequest({
    headers: { host: 'localhost:3080', origin: 'https://evil.example' },
  }), false);
  assert.equal(isSameOriginRequest({
    headers: { host: 'localhost:3080', 'sec-fetch-site': 'cross-site' },
  }), false);
  assert.equal(isSameOriginRequest({
    headers: { host: 'localhost:3080', referer: 'http://localhost:3080/settings' },
  }), true);
  assert.ok(!scrubRouteError(new Error('Authorization: Bearer sk-1234567890abcdef')).includes('sk-1234'));

  let refreshCalls = 0;
  const routes = createCustomApiRoutes({
    getStatus: () => ({ enabled: false, running: false, nextRunAt: null }),
    refresh: async () => { refreshCalls++; return { report: { status: 'success' }, status: {} }; },
    refreshMetadata: async () => { throw new Error('Bearer sk-1234567890abcdef failed'); },
  });
  const byPath = Object.fromEntries(routes.map((route) => [route.path, route]));

  let res = fakeResponse();
  await byPath['/custom-api/status'].handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status.enabled, false);

  res = fakeResponse();
  await byPath['/custom-api/refresh'].handler({
    method: 'POST',
    headers: { host: 'localhost:3080', origin: 'https://evil.example' },
  }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(refreshCalls, 0);

  res = fakeResponse();
  await byPath['/custom-api/refresh'].handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(refreshCalls, 0);

  res = fakeResponse();
  await byPath['/custom-api/refresh'].handler({
    method: 'POST',
    headers: { host: 'localhost:3080', origin: 'http://localhost:3080' },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(refreshCalls, 1);

  res = fakeResponse();
  await byPath['/custom-api/refresh-metadata'].handler({ method: 'POST', headers: {} }, res);
  assert.equal(res.statusCode, 500);
  assert.ok(!res.body.includes('sk-1234'));
});

test('client bundle: registration, dictionaries, helpers and rendered controls', async () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let bundle;
  const window = { __ModuleLoader__: { load: (definition) => { bundle = definition; } } };
  vm.runInNewContext(source, { window, console });
  assert.equal(bundle.id, 'dsh-custom-api');

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
  };
  const plugin = bundle.factory((name) => {
    assert.equal(name, 'react');
    return React;
  });
  assert.deepEqual([...plugin.inject], ['slots', 'configForms', 'locale']);
  const { en, vi, formatInterval, providerLine } = plugin.__test;
  assert.deepEqual(Object.keys(vi).sort(), Object.keys(en).sort());

  const writes = [];
  const form = {
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      value: {
        autoRefresh: false, refreshIntervalMinutes: 60,
        refreshOnStartup: true, modelsDevAutoRefresh: true,
      },
    }),
    subscribe: () => () => {},
    set: async (field, value) => { writes.push([field, value]); return true; },
  };
  let registered;
  let servedNamespaces;
  const dictionaries = [];
  const ctx = {
    effect: (callback) => callback(),
    locale: {
      register: (ns, locale, dict) => { dictionaries.push([ns, locale, dict]); return () => {}; },
      bind: () => (key) => vi[key],
    },
    configForms: {
      get: (entryId) => {
        assert.equal(entryId, 'custom-model-discovery');
        return form;
      },
      whileServed: (namespaces, register) => {
        servedNamespaces = namespaces;
        return register(new Set(namespaces));
      },
    },
    slots: {
      inject: (name, callback) => {
        assert.equal(name, 'settings.section');
        return callback();
      },
      register: (options, component) => {
        registered = { options, component };
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  assert.deepEqual([...servedNamespaces], ['custom-model-discovery']);
  assert.deepEqual(dictionaries.map(([, locale]) => locale), ['en', 'vi']);
  assert.equal(registered.options.id, 'custom-api');
  assert.equal(registered.options.order, 12);
  assert.equal(registered.options.label(), 'Custom API');
  assert.equal(formatInterval(60), '1 giờ');
  assert.match(providerLine({
    providerId: 'gw', status: 'success', totalChatModels: 3,
    addedCount: 1, removedCount: 0, unchanged: true,
  }), /không đổi/);

  const expand = (node, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (typeof node.type === 'function') return expand(node.type(node.props), out);
    out.push(node);
    for (const child of node.children ?? []) expand(child, out);
    return out;
  };
  const tree = expand(registered.component());
  const switches = tree.filter((node) => node.props.role === 'switch');
  assert.equal(switches.length, 3);
  assert.deepEqual([...switches.map((node) => node.props['aria-checked'])], [false, true, true]);
  await switches[0].props.onClick();
  assert.deepEqual(writes, [['autoRefresh', true]]);
  const buttons = tree.filter((node) => node.type === 'button');
  assert.ok(buttons.some((node) => node.children.includes('Refresh model ngay')));
  assert.ok(buttons.some((node) => node.children.includes('1 giờ')));
});

test('apply loads when optional services are not injected (cordis ctx.get semantics)', async () => {
  const { apply } = await import('../lib/index.js');
  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {},
    configEditor: {
      entries: () => [],
      configuration: () => [],
      edit: async () => {},
    },
    tools: { register() {}, execute: async () => ({ isError: false, value: {} }) },
    commands: { register() {} },
    get(name) { throw new Error(`cannot get property "${name}" without inject`); },
    on() {},
    effect() {},
    inject() {},
  };
  assert.doesNotThrow(() => apply(ctx, Config({})));
});
