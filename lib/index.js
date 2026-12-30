import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { legacyNormalizeModelId } from './names.js';
import { buildIndex, candidatesFromPiAiCatalog, candidatesFromDeepSeekRoute } from './catalog.js';
import { SnapshotStore, snapshotPath, dshHome, DAILY_CHECK_MS } from './snapshot.js';
import {
  resolveCapabilities as resolveWithIndex, enrichResolvedModel, enrichModelInfo,
  normalizeDeclared, sanitizeModelEntry, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS,
} from './resolve.js';
import {
  analyzeModels, discoverConfiguredProviders, fetchAdHocListing, mergeDiscoveredModels,
  modelsEqual, parseDiscoverArgs, scrubSecrets, storeAdHocCredential,
} from './discover.js';
import {
  RefreshScheduler, normalizeRefreshSettings, readRefreshStatus, refreshStatusPath,
  summarizeDiscoveryReport, writeRefreshStatus, SETTINGS_NAMESPACE,
} from './refresh.js';
import { createCustomApiRoutes, scrubRouteError } from './routes.js';
import z from '@deepseek-ai/schemastery';

/**
 * Plugin: dsh-custom-api
 * Discovery model từ Custom API + bổ sung metadata lúc runtime.
 * Runtime enrichment design adapted from pgjh/dsh-model-metadata (MIT):
 * wrap PiAiAdapter.current()/modelInfo, declared fields win, fail closed
 * when declarations cannot be read. See lib/names.js for the -free law.
 */

export const name = 'dsh-custom-api';
export const inject = ['llm', 'tools', 'commands', 'configEditor'];

/**
 * Live settings served as namespace `custom-model-discovery` (the cordis
 * entry id) and edited from the plugin's own Settings tab. Background
 * refresh is opt-in: it writes model lists and uses stored credentials.
 */
export const Config = z.object({
  autoRefresh: z.boolean().default(false).volatile(),
  refreshIntervalMinutes: z.number().step(1).min(5).max(1440).default(60).volatile(),
  refreshOnStartup: z.boolean().default(true).volatile(),
  modelsDevAutoRefresh: z.boolean().default(true).volatile(),
});
export { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS };
export function normalizeModelId(id) { return legacyNormalizeModelId(id); }

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.dirname(HERE);

let activeLogger;
const warnedOnce = new Set();
function warnOnce(message) {
  if (warnedOnce.has(message)) return;
  warnedOnce.add(message);
  activeLogger?.warn?.(message);
}

/* ------------------------------------------------------------------ */
/* Catalog state: bundled candidates + models.dev snapshot index       */
/* ------------------------------------------------------------------ */

let snapshotStore = new SnapshotStore({});
let activeScheduler;
let piAiCandidates = [];
let deepSeekModule;
let deepSeekSectionKey;
let bundledCandidates = [];
let bundledVersion = 0;
let indexCache;

function rebuildBundled(section) {
  const firstParty = deepSeekModule ? candidatesFromDeepSeekRoute(deepSeekModule, section) : [];
  bundledCandidates = [...piAiCandidates, ...firstParty];
  bundledVersion++;
}

export function setBundledCandidates(candidates) {
  piAiCandidates = candidates ?? [];
  rebuildBundled(undefined);
}

function getIndex() {
  const key = `${bundledVersion}:${snapshotStore.stampKey}`;
  if (indexCache?.key === key) return indexCache.index;
  const index = buildIndex([...bundledCandidates, ...snapshotStore.entries()]);
  indexCache = { key, index };
  return index;
}

export function resolveCapabilities(rawModel, opts = {}) {
  const index = opts.index ?? (opts.candidates ? buildIndex(opts.candidates) : getIndex());
  return resolveWithIndex(rawModel, { ...opts, index });
}

/* ------------------------------------------------------------------ */
/* Declared state: settings service first, configEditor fallback.     */
/* DSH 0.2.1+ serves declarations via ctx.settings.describe() rows     */
/* { ns, revision, base, user }; older shapes expose configEditor.     */
/* If declarations cannot be read, runtime enrichment fails closed.    */
/* ------------------------------------------------------------------ */

let settingsService;
let credentialsService;
let configEditorRef;
let profilePatchPath;
let declaredState = { readable: false, reason: 'settings service not adopted yet', providers: {}, deepseekSection: undefined };
let declaredDirty = true;
let declaredStampKey;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function mergeLayers(under, over) {
  if (!isPlainObject(under) || !isPlainObject(over)) return over;
  const merged = { ...under };
  for (const [key, value] of Object.entries(over)) {
    merged[key] = Object.hasOwn(merged, key) ? mergeLayers(merged[key], value) : value;
  }
  return merged;
}

function applyDeclaredSections(piAiSection, deepseekSection) {
  declaredState = {
    readable: true,
    reason: undefined,
    providers: isPlainObject(piAiSection?.providers) ? piAiSection.providers : {},
    deepseekSection,
  };
  const sectionKey = JSON.stringify(deepseekSection ?? null);
  if (deepSeekModule && sectionKey !== deepSeekSectionKey) {
    deepSeekSectionKey = sectionKey;
    rebuildBundled(deepseekSection);
  }
}

function refreshDeclared() {
  declaredDirty = false;
  if (settingsService && typeof settingsService.describe === 'function') {
    try {
      const rows = settingsService.describe({ redactSecrets: true });
      const piAi = rows.find((row) => row?.ns === 'llm-pi-ai');
      const deepseek = rows.find((row) => row?.ns === 'llm-deepseek');
      if (!piAi) {
        declaredState = { readable: false, reason: 'llm-pi-ai settings namespace not registered yet', providers: {}, deepseekSection: undefined };
        declaredDirty = true; // retry on next resolution; loader may still be settling
        return;
      }
      applyDeclaredSections(
        mergeLayers(piAi.base ?? {}, piAi.user ?? {}),
        deepseek ? mergeLayers(deepseek.base ?? {}, deepseek.user ?? {}) : undefined,
      );
      return;
    } catch (error) {
      declaredState = { readable: false, reason: `cannot read settings service (${error.message})`, providers: {}, deepseekSection: undefined };
      return;
    }
  }
  if (configEditorRef && typeof configEditorRef.configuration === 'function') {
    try {
      const rows = configEditorRef.configuration();
      const find = (id) => rows.find((row) => row.entry?.options?.id === id);
      const piAi = find('llm-pi-ai');
      if (!piAi) {
        declaredState = { readable: false, reason: 'llm-pi-ai config entry not found', providers: {}, deepseekSection: undefined };
        declaredDirty = true;
        return;
      }
      const deepseek = find('llm-deepseek');
      applyDeclaredSections(
        mergeLayers(piAi.inherited ?? {}, piAi.override ?? {}),
        deepseek ? mergeLayers(deepseek.inherited ?? {}, deepseek.override ?? {}) : undefined,
      );
      return;
    } catch (error) {
      declaredState = { readable: false, reason: `cannot read configEditor (${error.message})`, providers: {}, deepseekSection: undefined };
      return;
    }
  }
  declaredState = { readable: false, reason: 'no settings service or configEditor available', providers: {}, deepseekSection: undefined };
  declaredDirty = true;
}

function ensureDeclared() {
  let stampKey;
  if (profilePatchPath) {
    try {
      const stats = fs.statSync(profilePatchPath);
      stampKey = `${profilePatchPath}:${stats.mtimeMs}:${stats.size}`;
    } catch { stampKey = `${profilePatchPath}:missing`; }
  }
  if (declaredDirty || (stampKey !== undefined && stampKey !== declaredStampKey)) {
    declaredStampKey = stampKey;
    refreshDeclared();
  }
  return declaredState;
}

function declaredFor(provider, modelId) {
  const state = ensureDeclared();
  if (!state.readable) return { readable: false, reason: state.reason, declared: {}, declaredCompat: false };
  const providerEntry = state.providers[provider];
  if (!isPlainObject(providerEntry)) return { readable: true, declared: {}, declaredCompat: false };
  const entry = Array.isArray(providerEntry.models)
    ? providerEntry.models.find((m) => m && m.id === modelId) : undefined;
  const override = isPlainObject(providerEntry.modelOverrides)
    ? providerEntry.modelOverrides[modelId] : undefined;
  const declared = { ...(entry ?? {}), ...(isPlainObject(override) ? override : {}) };
  const hasCompat = (value) => isPlainObject(value) && Object.keys(value).length > 0;
  return {
    readable: true,
    declared,
    declaredCompat: hasCompat(declared.compat) || hasCompat(providerEntry.compat),
  };
}

function runtimeEnrich(provider, model) {
  const { readable, reason, declared, declaredCompat } = declaredFor(provider, model.id);
  if (!readable) {
    warnOnce(`dsh-custom-api: runtime enrichment off (${reason}); declared fields cannot be honored`);
    return model;
  }
  return enrichResolvedModel(model, provider, { index: getIndex(), declared, declaredCompat });
}

/* ------------------------------------------------------------------ */
/* PiAiAdapter seam: current() collection + modelInfo second path.     */
/* This covers listModels, resolveModel, streaming caps and the        */
/* private resolveModelInfoFor path, so the old llm.resolveModelInfo / */
/* resolveCallConfig hooks are dropped: unsupported efforts now        */
/* validate against enriched metadata and reject honestly instead of   */
/* being swallowed by returning the same config.                       */
/* ------------------------------------------------------------------ */

export function installAdapterSeam(proto, { logger, enrich = runtimeEnrich } = {}) {
  const installed = Symbol.for('dsh-custom-api/installed');
  const originals = Symbol.for('dsh-custom-api/originals');
  if (typeof proto?.current !== 'function' || typeof proto?.modelInfo !== 'function') {
    return { status: 'unsupported' };
  }
  let takenOver = false;
  if (proto[installed] !== undefined) {
    const saved = proto[originals];
    if (saved !== undefined) {
      proto.current = saved.current;
      proto.modelInfo = saved.modelInfo;
    }
    takenOver = true;
  }
  const originalCurrent = proto.current;
  const originalInfo = proto.modelInfo;
  proto[originals] = { current: originalCurrent, modelInfo: originalInfo };
  proto[installed] = true;
  const snapshots = new WeakMap();
  proto.current = function () {
    const snapshot = originalCurrent.call(this);
    const collection = snapshot?.models;
    if (!collection || typeof collection.getModel !== 'function') {
      warnOnce('dsh-custom-api: PiAiAdapter.current() no longer returns a model collection with getModel(); runtime enrichment off');
      return snapshot;
    }
    const hit = snapshots.get(snapshot);
    if (hit !== undefined) return hit;
    const models = new Proxy(collection, {
      get(target, property) {
        if (property === 'getModel') {
          return (provider, id) => {
            const model = target.getModel(provider, id);
            return model === undefined || model === null ? model : enrich(provider, model);
          };
        }
        if (property === 'getModels') {
          return (provider) => (target.getModels(provider) ?? [])
            .map((model) => (model === undefined || model === null ? model : enrich(provider, model)));
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const wrapped = { ...snapshot, models };
    snapshots.set(snapshot, wrapped);
    return wrapped;
  };
  proto.modelInfo = function (snapshot, provider, model) {
    const info = originalInfo.apply(this, arguments);
    if (!info || typeof info !== 'object') return info;
    let resolved;
    try { resolved = snapshot?.models?.getModel?.(provider, model); } catch { return info; }
    if (!resolved) return info;
    return enrichModelInfo(info, enrich(provider, resolved));
  };
  logger?.info?.(`dsh-custom-api: PiAiAdapter seam ${takenOver ? 'taken over' : 'installed'}`);
  return { status: takenOver ? 'taken-over' : 'installed' };
}

/* ------------------------------------------------------------------ */
/* Robust optional package resolution (no hardcoded install paths).    */
/* ------------------------------------------------------------------ */

function installRoots(configured) {
  if (typeof configured !== 'string' || configured.length === 0) return [];
  return [
    path.join(configured, 'node_modules'),
    path.join(configured, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'),
    path.join(configured, '@deepseek-ai', 'dsh', 'node_modules'),
    configured,
  ];
}

function dependencyRoot() {
  for (const anchor of [process.argv[1], fileURLToPath(import.meta.url)]) {
    if (typeof anchor !== 'string' || anchor.length === 0 || anchor.startsWith('node:')) continue;
    try {
      const manifest = createRequire(anchor).resolve('@deepseek-ai/dsh-llm-pi-ai/package.json');
      return path.dirname(path.dirname(path.dirname(manifest)));
    } catch { /* try next anchor */ }
  }
  return undefined;
}

let moduleRootsCache;
function moduleRoots() {
  if (moduleRootsCache !== undefined) return moduleRootsCache;
  const roots = [];
  const add = (dir) => {
    if (typeof dir === 'string' && dir.length > 0 && !roots.includes(dir)) roots.push(dir);
  };
  add(process.env.DSH_CUSTOM_API_NODE_MODULES);
  for (const root of installRoots(process.env.DSH_INSTALL)) add(root);
  add(dependencyRoot());
  const argv1 = process.argv[1];
  if (typeof argv1 === 'string' && argv1.length > 0 && !argv1.startsWith('node:')) {
    add(path.join(path.dirname(path.dirname(argv1)), 'node_modules'));
  }
  add(path.join(PLUGIN_ROOT, 'node_modules'));
  add(path.join(PLUGIN_ROOT, '..', 'node_modules'));
  add(path.join(dshHome(), 'profiles', 'node_modules'));
  add(path.join(dshHome(), 'plugins', 'node_modules'));
  const nvm = path.join(homedir(), '.nvm', 'versions', 'node');
  try {
    if (fs.existsSync(nvm)) {
      for (const version of fs.readdirSync(nvm)) {
        add(path.join(nvm, version, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'));
      }
    }
  } catch { /* optional */ }
  for (const root of [...roots]) add(path.join(root, '@deepseek-ai', 'dsh', 'node_modules'));
  moduleRootsCache = roots;
  return roots;
}

async function loadFromRoots(relative, bare) {
  let failure;
  for (const root of moduleRoots()) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) continue;
    try {
      return { exports: await import(pathToFileURL(file).href), from: file };
    } catch (error) {
      failure = `${file}: ${error.message}`;
    }
  }
  try {
    return { exports: await import(bare), from: bare };
  } catch (error) {
    return { failure: failure ?? `${bare}: ${error.message}` };
  }
}

async function loadBundledSources(logger) {
  const [adapterLoad, catalogLoad, deepseekLoad] = await Promise.all([
    loadFromRoots('@deepseek-ai/dsh-llm-pi-ai/lib/index.js', '@deepseek-ai/dsh-llm-pi-ai'),
    loadFromRoots('@earendil-works/pi-ai/dist/providers/all.js', '@earendil-works/pi-ai/providers/all'),
    loadFromRoots('@deepseek-ai/dsh-llm-deepseek/lib/index.js', '@deepseek-ai/dsh-llm-deepseek'),
  ]);
  if (catalogLoad.exports) piAiCandidates = candidatesFromPiAiCatalog(catalogLoad.exports);
  else warnOnce(`dsh-custom-api: bundled pi-ai catalog unavailable (${catalogLoad.failure}); models.dev still answers`);
  if (deepseekLoad.exports) deepSeekModule = deepseekLoad.exports;
  ensureDeclared();
  deepSeekSectionKey = JSON.stringify(declaredState.deepseekSection ?? null);
  rebuildBundled(declaredState.deepseekSection);

  const Adapter = adapterLoad.exports?.PiAiAdapter;
  if (typeof Adapter !== 'function') {
    warnOnce(`dsh-custom-api: PiAiAdapter unavailable (${adapterLoad.failure ?? 'no PiAiAdapter export'}); runtime enrichment off, discovery still works`);
    return;
  }
  const report = installAdapterSeam(Adapter.prototype, { logger });
  if (report.status === 'unsupported') {
    warnOnce('dsh-custom-api: PiAiAdapter.current()/modelInfo() shape unexpected; runtime enrichment off');
    return;
  }
  logger?.info?.(
    `dsh-custom-api: active (bundled candidates ${bundledCandidates.length}, ` +
    `snapshot ${snapshotStore.file} entries ${snapshotStore.entries().length}` +
    `${declaredState.readable ? '' : `, enrichment off (${declaredState.reason})`})`,
  );
}

/* ------------------------------------------------------------------ */
/* Discovery + explicit config writes                                  */
/* ------------------------------------------------------------------ */

async function fetchModelsFromApi(baseURL, apiKey, apiProtocol = 'openai-completions') {
  return fetchAdHocListing({ baseURL, apiKey, api: apiProtocol });
}

function findPiAiEntry(ctx) {
  if (!ctx.configEditor) return undefined;
  return ctx.configEditor.entries().find(
    (e) => e.options?.id === 'llm-pi-ai' || e.patchId === 'llm-pi-ai' || e.id === 'include:llm-pi-ai',
  );
}

async function updateDshProviderConfig(ctx, providerId, providerData) {
  if (!ctx.configEditor) throw new Error('configEditor service is not available');
  const entry = findPiAiEntry(ctx);
  if (!entry) throw new Error('Không tìm thấy entry include:llm-pi-ai');
  await ctx.configEditor.edit(entry, (current = {}) => {
    const next = structuredClone(current);
    if (!next.providers) next.providers = {};
    const existing = next.providers[providerId] ?? {};
    next.providers[providerId] = {
      ...existing,
      ...providerData,
      models: mergeDiscoveredModels(existing.models, providerData.models),
    };
    return next;
  });
  declaredDirty = true;
}

/**
 * Save configured-provider discovery: replace ONLY the models list.
 * Every other provider field (api, baseURL, displayName, apiKeyEnv,
 * headers, compat, defaults, modelOverrides) is preserved exactly as
 * the effective config holds it.
 */
async function saveConfiguredModels(ctx, providerId, models) {
  if (!ctx.configEditor) throw new Error('configEditor service is not available');
  const entry = findPiAiEntry(ctx);
  if (!entry) throw new Error('Không tìm thấy entry include:llm-pi-ai');
  let unchanged = false;
  await ctx.configEditor.edit(entry, (current = {}) => {
    const existing = current.providers?.[providerId];
    if (!isPlainObject(existing)) {
      throw new Error(`provider "${providerId}" không còn trong cấu hình hiện tại; không lưu`);
    }
    const merged = mergeDiscoveredModels(existing.models, models);
    if (modelsEqual(existing.models, merged)) {
      // Identical list: return the current config untouched so the
      // settings revision does not churn on a background cycle.
      unchanged = true;
      return current;
    }
    const next = structuredClone(current);
    next.providers[providerId].models = merged;
    return next;
  });
  if (!unchanged) declaredDirty = true;
  return { saved: !unchanged, unchanged };
}

const DATA_SOURCES = new Set(['api', 'first-party', 'pi-ai-catalog', 'models.dev', 'models.dev-vendor', 'forced']);

/** Cap per-model detail lists in tool results; counts stay exact. */
export const DETAIL_CAP = 200;

const SOURCE_LABELS = {
  declared: 'khai báo của bạn (declared)',
  api: 'metadata API của provider',
  'first-party': 'catalog chính hãng (first-party)',
  'pi-ai-catalog': 'catalog pi-ai',
  'models.dev': 'models.dev',
  'models.dev-vendor': 'models.dev (hàng chính hãng)',
  'vendor-ladder': 'vendor ladder',
  'heuristic-ladder': 'heuristic ladder',
  heuristic: 'heuristic theo tên',
  description: 'mô tả của provider',
  forced: 'ép bật (forced)',
  default: 'mặc định',
  none: 'không có',
};
function sourceLabel(source) {
  return SOURCE_LABELS[source] ?? String(source ?? 'không rõ');
}
function formatCount(value) {
  return Number.isInteger(value) ? value.toLocaleString('vi-VN') : String(value ?? '—');
}
function onOff(value) { return value ? 'bật' : 'tắt'; }

/**
 * Parse /model-info input. Model ids may contain slashes (channel/model),
 * so the last token counts as providerId only when it exactly matches a
 * configured provider id and another token remains; otherwise the whole
 * input is the model id.
 */
export function parseModelInfoArgs(rawInput, providerIds = []) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!text) return { error: 'Thiếu modelId. Cách dùng: /model-info <modelId> [providerId]' };
  const tokens = text.split(/\s+/);
  if (tokens.length >= 2 && providerIds.includes(tokens[tokens.length - 1])) {
    return { modelId: tokens.slice(0, -1).join(' '), providerId: tokens[tokens.length - 1] };
  }
  return { modelId: text, providerId: undefined };
}

export function apply(ctx, pluginConfig) {
  const logger = ctx.logger;
  activeLogger = logger;
  configEditorRef = ctx.configEditor;
  snapshotStore.logger = logger;
  if (!process.env.DSH_CUSTOM_API_SNAPSHOT) snapshotStore.file = snapshotPath();

  const getRefreshSettings = () => normalizeRefreshSettings(pluginConfig ?? {});
  let modelsDevAutoRefresh = getRefreshSettings().modelsDevAutoRefresh;
  snapshotStore.setAutoRefresh?.(modelsDevAutoRefresh);
  let refreshStatusFile = refreshStatusPath();

  const adoptSettings = (service) => {
    if (service && typeof service.describe === 'function' && settingsService === undefined) {
      settingsService = service;
      declaredDirty = true;
    }
  };
  const adoptProfile = (profile) => {
    if (!profile || typeof profile !== 'object') return;
    if (typeof profile.patchPath === 'string' && profile.patchPath.length > 0) {
      profilePatchPath = profile.patchPath;
    }
    if (typeof profile.home === 'string' && profile.home.length > 0) {
      if (!process.env.DSH_CUSTOM_API_REFRESH_STATUS) {
        refreshStatusFile = refreshStatusPath(process.env, profile.home);
      }
      if (!process.env.DSH_HOME && !process.env.DSH_CUSTOM_API_SNAPSHOT) {
        const file = path.join(profile.home, 'models-dev-snapshot.json');
        if (snapshotStore.file !== file) {
          snapshotStore.file = file;
          snapshotStore.cache = undefined;
        }
      }
    }
    declaredDirty = true;
  };
  const adoptCredentials = (service) => {
    if (service && (typeof service.resolve === 'function' || typeof service.readRecord === 'function'
        || typeof service.set === 'function')) {
      credentialsService = service;
    }
  };
  // Optional services must go through ctx.get(): direct property access
  // throws in cordis when the service is not in this plugin's inject list.
  const optionalService = (serviceName) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(serviceName) : ctx[serviceName];
    } catch {
      return undefined;
    }
  };
  adoptSettings(optionalService('settings'));
  adoptProfile(optionalService('profileContext'));
  adoptCredentials(optionalService('credentials'));

  /** Discovery for configured providers; shared by tool, scheduler, tab. */
  const runConfiguredDiscovery = async ({
    providerId, autoSave = true, forceVision = false, forceThinking = false,
  } = {}) => {
    const state = ensureDeclared();
    if (!state.readable) {
      throw new Error(`Không đọc được provider đã cấu hình trong DSH (${state.reason})`);
    }
    return discoverConfiguredProviders({
      providers: state.providers,
      providerId,
      autoSave, forceVision, forceThinking,
      credentials: credentialsService,
      resolve: resolveCapabilities,
      saveModels: (id, models) => saveConfiguredModels(ctx, id, models),
      warn: warnOnce,
    });
  };

  const scheduler = new RefreshScheduler({
    runAll: () => runConfiguredDiscovery({ autoSave: true }),
    getSettings: getRefreshSettings,
    initialStatus: readRefreshStatus(refreshStatusFile),
    onStatus: (status) => writeRefreshStatus(refreshStatusFile, status),
    logger,
  });
  activeScheduler = scheduler;

  const getRefreshStatus = () => scheduler.status({
    namespace: SETTINGS_NAMESPACE,
    modelsDev: typeof snapshotStore.info === 'function'
      ? snapshotStore.info()
      : { autoRefresh: modelsDevAutoRefresh, refreshing: false, count: snapshotStore.entries().length },
  });

  const onPluginSettingsChanged = () => {
    const settings = getRefreshSettings();
    const wasModelsDevAuto = modelsDevAutoRefresh;
    modelsDevAutoRefresh = settings.modelsDevAutoRefresh;
    snapshotStore.setAutoRefresh?.(modelsDevAutoRefresh);
    if (modelsDevAutoRefresh && !wasModelsDevAuto) snapshotStore.refreshIfDue('start');
    scheduler.settingsChanged();
  };

  // Settings tab routes (optional webServer; plugin loads without it).
  const registeredWebServers = new WeakSet();
  const registerRoutes = (webServer, scoped = ctx) => {
    if (!webServer || typeof webServer.register !== 'function') return;
    if (registeredWebServers.has(webServer)) return;
    registeredWebServers.add(webServer);
    const routes = createCustomApiRoutes({
      getStatus: getRefreshStatus,
      refresh: async () => {
        const report = await scheduler.trigger('settings');
        return { report: summarizeDiscoveryReport(report), status: getRefreshStatus() };
      },
      refreshMetadata: async () => {
        if (typeof snapshotStore.refreshNow !== 'function') {
          throw new Error('models.dev refresh is not available');
        }
        const modelsDev = await snapshotStore.refreshNow();
        return { modelsDev, status: getRefreshStatus() };
      },
      logger,
    });
    const registerAll = () => {
      const disposers = [];
      try {
        for (const route of routes) disposers.push(webServer.register(route));
      } catch (error) {
        for (const dispose of disposers) { try { dispose?.(); } catch { /* partial */ } }
        warnOnce(`dsh-custom-api: settings routes unavailable (${error.message})`);
        return () => {};
      }
      return () => {
        for (const dispose of disposers) { try { dispose?.(); } catch { /* gone */ } }
      };
    };
    if (typeof scoped.effect === 'function') {
      scoped.effect(registerAll, 'dsh-custom-api: settings routes');
    } else {
      registerAll();
    }
  };
  registerRoutes(optionalService('webServer'));

  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (scoped) => {
      adoptSettings(scoped.settings);
      // Own Settings tab ships with the plugin; suppress the auto page.
      if (scoped.settings && typeof scoped.settings.configure === 'function') {
        scoped.effect(() => scoped.settings.configure({ auto: false }, ctx.fiber));
      }
    });
    ctx.inject(['profileContext'], (scoped) => adoptProfile(scoped.profileContext));
    // Optional: plugin must still load where no credential plane exists.
    ctx.inject(['credentials'], (scoped) => adoptCredentials(scoped.credentials));
    ctx.inject(['webServer'], (scoped) => registerRoutes(scoped.webServer, scoped));
  } else {
    const settings = optionalService('settings');
    if (settings && typeof settings.configure === 'function') {
      try { settings.configure({ auto: false }, ctx.fiber); } catch { /* optional */ }
    }
  }
  if (typeof ctx.on === 'function') {
    ctx.on('settings/document-updated', () => { declaredDirty = true; });
    ctx.on('app-boot/config-reload', () => { declaredDirty = true; });
    ctx.on('loader/volatile-update', () => {
      declaredDirty = true;
      onPluginSettingsChanged();
    });
  }

  snapshotStore.refreshIfDue('start');
  const startDaily = () => {
    const timer = setInterval(() => snapshotStore.refreshIfDue('daily'), DAILY_CHECK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  };
  if (typeof ctx.effect === 'function') ctx.effect(startDaily, 'dsh-custom-api: daily snapshot check');
  else startDaily();

  const startScheduler = () => {
    scheduler.start();
    return () => scheduler.dispose();
  };
  if (typeof ctx.effect === 'function') ctx.effect(startScheduler, 'dsh-custom-api: background refresh');
  else startScheduler();

  // Optional bundled sources + adapter seam; failure never breaks discovery.
  loadBundledSources(logger).catch((error) => {
    warnOnce(`dsh-custom-api: bundled source load failed (${error.message}); discovery + models.dev still work`);
  });

  // Settings UI discovery: fill only fields the endpoint left blank.
  if (ctx.llm && typeof ctx.llm.discoverModels === 'function') {
    const originalDiscover = ctx.llm.discoverModels.bind(ctx.llm);
    ctx.llm.discoverModels = async function (settingsNs, request, signal) {
      const discovered = await originalDiscover(settingsNs, request, signal);
      if (!Array.isArray(discovered)) return discovered;
      return discovered.map((model) => {
        const cap = resolveCapabilities(model, { heuristic: false });
        return {
          ...model,
          ...(model.contextWindow === undefined && cap.sources.fieldSources.contextWindow !== 'default'
            ? { contextWindow: cap.modelEntry.contextWindow } : {}),
          ...(model.maxTokens === undefined && cap.sources.fieldSources.maxTokens !== 'default'
            ? { maxTokens: cap.modelEntry.maxTokens } : {}),
          ...(model.inputModalities === undefined && DATA_SOURCES.has(cap.sources.fieldSources.input)
            ? { inputModalities: cap.modelEntry.input } : {}),
        };
      });
    };
    ctx.effect?.(() => () => { ctx.llm.discoverModels = originalDiscover; });
  }

  /**
   * Tool bodies as plain local functions. Slash commands call these
   * DIRECTLY: the tools service execute() is the model-facing batch executor
   * (ToolBatchInput {calls:[...]}), and feeding it a single-call shape
   * throws ToolBatchExecutionError — that broke both commands in 1.2.0.
   */
  const discoverModels = async (args = {}) => {
    const {
      baseURL, apiKey = '', api = 'openai-completions',
      forceVision = false, forceThinking = false, autoSave = true,
    } = args;
    const hasBaseURL = typeof baseURL === 'string' && baseURL.trim().length > 0;
    if (!hasBaseURL) {
      const providerId = typeof args.providerId === 'string' && args.providerId.length > 0
        ? args.providerId : undefined;
      // Same single-flight gate as background refresh: an identical
      // all-provider run joins, a single-provider run queues.
      return scheduler.runExclusive(
        () => runConfiguredDiscovery({ providerId, autoSave, forceVision, forceThinking }),
        providerId
          ? { joinKey: `provider:${providerId}`, trigger: 'manual' }
          : { joinKey: 'all-configured', trigger: 'manual', updateStatus: true },
      );
    }
    return scheduler.runExclusive(async () => {
      let providerId = args.providerId;
      if (!providerId) {
        try {
          providerId = new URL(baseURL).hostname.replace(/[^a-zA-Z0-9_-]/g, '_');
        } catch {
          providerId = 'custom_api';
        }
      }
      const { url: discoveredUrl, models: rawModels } = await fetchModelsFromApi(baseURL, apiKey, api);
      const analyzed = analyzeModels(rawModels, {
        resolve: resolveCapabilities, forceVision, forceThinking, api,
      });
      let saved = false;
      let saveError = null;
      if (autoSave) {
        try {
          // The raw key goes to the credentials service; config only
          // ever holds the ref (llm-pi-ai validates apiKeyEnv as one,
          // and an unscrubbed save error used to echo the key itself).
          let apiKeyEnv;
          if (apiKey) {
            const declared = ensureDeclared();
            apiKeyEnv = await storeAdHocCredential({
              credentials: credentialsService,
              providerId,
              apiKey,
              existingRef: declared.readable
                ? declared.providers?.[providerId]?.apiKeyEnv : undefined,
            });
          }
          await updateDshProviderConfig(ctx, providerId, {
            api,
            baseURL: baseURL.trim().replace(/\/+$/, ''),
            ...(apiKeyEnv ? { apiKeyEnv } : {}),
            displayName: providerId,
            models: analyzed.analyzedModels,
          });
          saved = true;
        } catch (err) {
          saveError = scrubSecrets(err.message, [apiKey]);
        }
      }
      return {
        status: 'success',
        providerId,
        discoveredEndpoint: discoveredUrl,
        totalDiscovered: rawModels.length,
        totalChatModels: analyzed.analyzedModels.length,
        skippedNonChatCount: analyzed.skippedNonChat.length,
        skippedNonChat: analyzed.skippedNonChat.slice(0, DETAIL_CAP),
        skippedNonChatTruncated: Math.max(0, analyzed.skippedNonChat.length - DETAIL_CAP),
        sanitizedCount: analyzed.analyzedModels
          .filter((model) => sanitizeModelEntry(model).sanitized).length,
        visionModelsCount: analyzed.visionCount,
        thinkingModelsCount: analyzed.thinkingCount,
        toolCallingModelsCount: analyzed.toolCount,
        savedToDsh: saved,
        saveError,
        models: analyzed.details.slice(0, DETAIL_CAP),
        modelsTruncated: Math.max(0, analyzed.details.length - DETAIL_CAP),
      };
    }, { trigger: 'adhoc' });
  };

  const enhanceProviders = async (args = {}) => {
    const providerId = typeof args.providerId === 'string' && args.providerId.length > 0
      ? args.providerId : undefined;
    if (providerId) {
      const state = ensureDeclared();
      if (state.readable && !Object.hasOwn(state.providers, providerId)) {
        const available = Object.keys(state.providers);
        throw new Error(
          `Không có provider "${providerId}" trong cấu hình DSH.` +
          (available.length > 0 ? ` Provider hiện có: ${available.join(', ')}` : ' Chưa có provider nào được cấu hình.'),
        );
      }
    }
    return scheduler.runExclusive(async () => {
      if (!ctx.configEditor) throw new Error('configEditor service is not available');
      const entry = findPiAiEntry(ctx);
      if (!entry) throw new Error('Không tìm thấy entry include:llm-pi-ai');
      const updatedReport = {};
      await ctx.configEditor.edit(entry, (current = {}) => {
        const next = structuredClone(current);
        if (!next.providers) {
          if (providerId) throw new Error(`Không có provider "${providerId}" trong cấu hình DSH.`);
          return next;
        }
        if (providerId && !Object.hasOwn(next.providers, providerId)) {
          const available = Object.keys(next.providers);
          throw new Error(
            `Không có provider "${providerId}" trong cấu hình DSH.` +
            (available.length > 0 ? ` Provider hiện có: ${available.join(', ')}` : ''),
          );
        }
        let anyChange = false;
        const targetProviders = providerId ? [providerId] : Object.keys(next.providers);
        for (const pid of targetProviders) {
          const provider = next.providers[pid];
          const models = Array.isArray(provider?.models) ? provider.models : [];
          const report = {
            totalModels: models.length,
            changedModels: 0,
            fieldsChanged: {},
            skippedDeclared: 0,
            sanitizedCount: 0,
            details: [],
            detailsTruncated: 0,
          };
          for (const model of models) {
            if (!model || typeof model !== 'object' || typeof model.id !== 'string') continue;
            const declared = normalizeDeclared(model);
            const cap = resolveCapabilities(model, {
              declared: model,
              forceVision: args.forceVision,
              forceThinking: args.forceThinking,
              api: provider.api,
            });
            const changedFields = [];
            const fill = (field, value) => {
              model[field] = value;
              changedFields.push(field);
              report.fieldsChanged[field] = (report.fieldsChanged[field] ?? 0) + 1;
            };
            if (declared.contextWindow === undefined
                && DATA_SOURCES.has(cap.sources.fieldSources.contextWindow)) {
              fill('contextWindow', cap.modelEntry.contextWindow);
            }
            if (declared.maxTokens === undefined
                && DATA_SOURCES.has(cap.sources.fieldSources.maxTokens)) {
              fill('maxTokens', cap.modelEntry.maxTokens);
            }
            if (declared.input === undefined && cap.hasVision
                && DATA_SOURCES.has(cap.sources.fieldSources.input)) {
              fill('input', ['text', 'image']);
            } else if (declared.input !== undefined && !declared.input.includes('image')) {
              const would = resolveCapabilities(model, { declared: {}, api: provider.api });
              if (would.hasVision) report.skippedDeclared++;
            }
            if (declared.reasoningEfforts === undefined && cap.hasThinking
                && cap.sources.reasoningSource !== 'heuristic-ladder') {
              fill('reasoningEfforts', cap.modelEntry.reasoningEfforts);
              if (provider.api === 'openai-completions' && cap.modelEntry.compat) {
                model.compat = { ...cap.modelEntry.compat, ...(model.compat ?? {}) };
              }
            } else if (declared.reasoningEfforts === false) {
              const would = resolveCapabilities(model, { declared: {}, api: provider.api });
              if (would.hasThinking) report.skippedDeclared++;
            }
            // Pre-save validation mirror: heal entries DSH would
            // reject (null reasoning levels from older versions,
            // invalid caps/input) instead of failing the provider.
            const mirror = sanitizeModelEntry(model);
            if (mirror.sanitized) {
              for (const key of Object.keys(model)) {
                if (!Object.hasOwn(mirror.model, key)) delete model[key];
              }
              Object.assign(model, mirror.model);
              report.sanitizedCount++;
              for (const field of mirror.changedFields) {
                if (!changedFields.includes(field)) changedFields.push(field);
              }
            }
            if (changedFields.length > 0) {
              report.changedModels++;
              anyChange = true;
              // Details carry changed models only, capped: a gateway
              // with thousands of models must not flood the tool result.
              if (report.details.length < DETAIL_CAP) {
                report.details.push({
                  id: model.id,
                  changedFields,
                  source: cap.sources.match,
                  reasoningSource: cap.sources.reasoningSource,
                });
              } else {
                report.detailsTruncated++;
              }
            }
          }
          updatedReport[pid] = report;
        }
        return anyChange ? next : current;
      });
      declaredDirty = true;
      return { status: 'success', updatedReport };
    }, { trigger: 'enhance' });
  };

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'discover_custom_models',
      description: 'Discovery model cho provider ĐÃ cấu hình trong DSH: bỏ trống baseURL + providerId = mọi provider đã cấu hình; chỉ providerId = provider đó (dùng baseURL/api/headers/credential đã cấu hình, không cần nhập key). Có baseURL = quét endpoint ad-hoc như cũ. Gắn Vision, Thinking/Effort, Tool Calls theo metadata API (ưu tiên), catalog hãng/pi-ai, models.dev, vendor ladder; lưu models vào DSH và báo nguồn khớp, model thêm/bớt từng provider.',
      parameters: {
        type: 'object',
        properties: {
          baseURL: { type: 'string', description: 'Chỉ cho quét ad-hoc endpoint chưa cấu hình trong DSH. Bỏ trống để discovery provider đã cấu hình.' },
          apiKey: { type: 'string', description: 'API key cho quét ad-hoc (nếu cần xác thực). Provider đã cấu hình tự resolve credential, không cần truyền.' },
          providerId: { type: 'string', description: 'ID provider đã cấu hình trong DSH. Bỏ trống cả baseURL lẫn providerId = mọi provider đã cấu hình. Quét ad-hoc: ID sẽ lưu, trống tự tạo từ hostname.' },
          api: {
            type: 'string',
            enum: ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
            description: 'Giao thức API cho quét ad-hoc. Mặc định openai-completions.',
          },
          forceVision: { type: 'boolean', description: 'Bật Vision cho tất cả model. Mặc định false.' },
          forceThinking: { type: 'boolean', description: 'Bật Thinking cho tất cả model. Mặc định false.' },
          autoSave: { type: 'boolean', description: 'Tự lưu vào cấu hình DSH. Mặc định true.' },
        },
      },
      output: {
        schema: { type: 'object' },
        render(args, value) {
          return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
        },
      },
      execute: discoverModels,
    });

    ctx.tools.register({
      name: 'enhance_existing_providers',
      description: 'Điền metadata còn thiếu cho provider hiện có trong DSH (chỉ điền chỗ trống, không ghi đè khai báo của người dùng kể cả reasoningEfforts:false / input text-only). Runtime enrichment vẫn bổ sung phần còn lại mà không ghi config.',
      parameters: {
        type: 'object',
        properties: {
          providerId: { type: 'string', description: 'Một provider cụ thể, hoặc trống để nâng cấp tất cả.' },
          forceVision: { type: 'boolean', description: 'Bật Vision cho model chưa khai input. Mặc định false.' },
          forceThinking: { type: 'boolean', description: 'Bật Thinking cho model chưa khai reasoningEfforts. Mặc định false.' },
        },
      },
      output: {
        schema: { type: 'object' },
        render(args, value) {
          return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
        },
      },
      execute: enhanceProviders,
    });
  }

  if (ctx.commands && typeof ctx.commands.register === 'function') {
    ctx.commands.register({
      name: 'discover-models',
      description: 'Discovery model: không tham số = mọi provider đã cấu hình, [providerId] = provider đó, hoặc cú pháp cũ <baseURL> [apiKey] [providerId]',
      input: { hint: '[providerId] | <baseURL> [apiKey] [providerId]' },
      // Legacy syntax can carry an apiKey; never record rawInput in the
      // session log (command/run would otherwise persist the secret).
      recordInput: false,
      async handler(invocation) {
        const parsed = parseDiscoverArgs(invocation.rawInput);
        if (parsed.mode === 'invalid') return { kind: 'error', text: parsed.error };
        const args = parsed.mode === 'adhoc'
          ? { baseURL: parsed.baseURL, apiKey: parsed.apiKey, providerId: parsed.providerId, autoSave: true }
          : {
              ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
              autoSave: true,
            };
        try {
          const val = await discoverModels(args);
          if (parsed.mode === 'adhoc') {
            return {
              kind: 'success',
              text: `Đã quét ${val.totalChatModels} chat models từ ${val.discoveredEndpoint} (bỏ ${val.skippedNonChatCount} non-chat).\n- Vision: ${val.visionModelsCount}\n- Thinking: ${val.thinkingModelsCount}\n- Tool Calling: ${val.toolCallingModelsCount}\n- Đã lưu vào DSH: ${val.savedToDsh ? `Thành công (ID: ${val.providerId})` : `Lỗi (ID: ${val.providerId}): ${val.saveError}`}`,
            };
          }
          const lines = val.providers.map((report) => {
            if (report.status === 'skipped') return `- ⏭ ${report.providerId}: bỏ qua (${report.reason})`;
            if (report.status === 'error') return `- ✗ ${report.providerId}: ${report.error}`;
            return `- ✓ ${report.providerId}: ${report.totalChatModels} chat models ` +
              `(+${report.addedCount}/-${report.removedCount}, bỏ ${report.skippedNonChatCount} non-chat)` +
              `${report.sanitizedCount > 0 ? `, đã sửa ${report.sanitizedCount} model không hợp lệ` : ''}` +
              `${report.unchanged ? ', không đổi' : report.savedToDsh ? ', đã lưu' : ', chưa lưu'}`;
          });
          const t = val.totals;
          const text = [
            `Discovery ${t.providers} provider: ${t.succeeded} thành công, ${t.skipped} bỏ qua, ${t.failed} lỗi; ` +
              `${t.totalChatModels} chat models (+${t.addedCount}/-${t.removedCount}).`,
            ...lines,
          ].join('\n');
          return { kind: val.status === 'error' ? 'error' : 'success', text };
        } catch (err) {
          return { kind: 'error', text: `Lỗi: ${scrubRouteError(err)}` };
        }
      },
    });
    ctx.commands.register({
      name: 'enhance-models',
      description: 'Điền metadata còn thiếu cho provider hiện có (không ghi đè khai báo người dùng)',
      input: { hint: '[providerId]' },
      async handler(invocation) {
        const tokens = (invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean);
        if (tokens.length > 1) {
          return { kind: 'error', text: 'Cách dùng: /enhance-models [providerId]' };
        }
        try {
          const { updatedReport } = await enhanceProviders(
            tokens.length === 1 ? { providerId: tokens[0] } : {},
          );
          const entries = Object.entries(updatedReport);
          if (entries.length === 0) {
            return { kind: 'success', text: 'Chưa có provider nào trong cấu hình DSH để điền metadata.' };
          }
          const totalModels = entries.reduce((sum, [, r]) => sum + r.totalModels, 0);
          const totalChanged = entries.reduce((sum, [, r]) => sum + r.changedModels, 0);
          const lines = entries.map(([pid, report]) => {
            const fields = Object.entries(report.fieldsChanged)
              .map(([field, count]) => `${field}×${count}`).join(', ');
            return `- ${pid}: ${formatCount(report.totalModels)} model, ${formatCount(report.changedModels)} đã đổi` +
              `${fields ? ` (${fields})` : ''}` +
              `${report.skippedDeclared > 0 ? `, bỏ qua ${report.skippedDeclared} chỗ đã khai tay` : ''}` +
              `${report.sanitizedCount > 0 ? `, đã sửa ${report.sanitizedCount} model không hợp lệ` : ''}`;
          });
          return {
            kind: 'success',
            text: [
              `Đã điền metadata còn thiếu cho ${entries.length} provider: ` +
                `${formatCount(totalChanged)}/${formatCount(totalModels)} model đã đổi.`,
              ...lines,
            ].join('\n'),
          };
        } catch (err) {
          return { kind: 'error', text: `Lỗi: ${scrubRouteError(err)}` };
        }
      },
    });
    ctx.commands.register({
      name: 'custom-api-status',
      description: 'Trạng thái refresh nền, lần chạy gần nhất/tới, snapshot models.dev và số provider đã cấu hình',
      async handler() {
        try {
          const status = getRefreshStatus();
          const state = ensureDeclared();
          const providerCount = state.readable ? Object.keys(state.providers).length : undefined;
          const lines = [
            'Custom API — trạng thái',
            `- Refresh nền: ${onOff(status.autoRefresh)} (chu kỳ ${status.refreshIntervalMinutes} phút, ` +
              `refresh khi khởi động: ${onOff(status.refreshOnStartup)})`,
            `- Đang chạy: ${status.running ? `có${status.runningTrigger ? ` (${status.runningTrigger})` : ''}` : 'không'}`,
          ];
          if (status.lastRunAt) {
            lines.push(`- Lần chạy gần nhất: ${status.lastRunAt}` +
              `${status.lastTrigger ? ` (${status.lastTrigger})` : ''}` +
              `${status.lastFinishedAt ? `, xong lúc ${status.lastFinishedAt}` : ''}`);
            for (const report of status.lastResult?.providers ?? []) {
              if (report.status === 'skipped') lines.push(`  - ⏭ ${report.providerId}: bỏ qua (${report.reason ?? 'không rõ lý do'})`);
              else if (report.status === 'error') lines.push(`  - ✗ ${report.providerId}: ${report.error ?? 'lỗi không rõ'}`);
              else {
                lines.push(`  - ✓ ${report.providerId}: ${report.totalChatModels} chat models ` +
                  `(+${report.addedCount}/-${report.removedCount})` +
                  `${report.sanitizedCount > 0 ? `, đã sửa ${report.sanitizedCount} model không hợp lệ` : ''}` +
                  `${report.unchanged ? ', không đổi' : report.savedToDsh ? ', đã lưu' : ''}`);
              }
            }
            if (status.lastError) lines.push(`  - Lỗi lần chạy gần nhất: ${status.lastError}`);
          } else {
            lines.push('- Lần chạy gần nhất: chưa chạy lần nào');
          }
          lines.push(`- Lần chạy tới: ${status.nextRunAt ?? 'không có lịch (refresh nền đang tắt)'}`);
          const md = status.modelsDev ?? {};
          lines.push(`- models.dev: ${formatCount(md.count ?? 0)} model` +
            `${md.updatedAt ? `, cập nhật ${md.updatedAt}` : ', chưa có snapshot'}` +
            `, tự refresh: ${onOff(md.autoRefresh ?? status.modelsDevAutoRefresh)}` +
            `${md.refreshing ? ', đang refresh…' : ''}` +
            `${md.lastError ? `, lỗi gần nhất: ${md.lastError}` : ''}`);
          lines.push(providerCount === undefined
            ? `- Provider đã cấu hình: không đọc được (${state.reason})`
            : `- Provider đã cấu hình: ${providerCount}`);
          return { kind: 'success', text: lines.join('\n') };
        } catch (err) {
          return { kind: 'error', text: `Lỗi: ${scrubRouteError(err)}` };
        }
      },
    });
    ctx.commands.register({
      name: 'refresh-metadata',
      description: 'Refresh snapshot metadata models.dev ngay bây giờ',
      async handler() {
        try {
          if (typeof snapshotStore.refreshNow !== 'function') {
            return { kind: 'error', text: 'Lỗi: models.dev refresh không khả dụng trong bản DSH này.' };
          }
          const info = await snapshotStore.refreshNow();
          return {
            kind: 'success',
            text: `Đã refresh metadata models.dev: ${formatCount(info.count ?? 0)} model` +
              `${info.updatedAt ? `, cập nhật ${info.updatedAt}` : ''}.`,
          };
        } catch (err) {
          return { kind: 'error', text: `Lỗi refresh metadata models.dev: ${scrubRouteError(err)}` };
        }
      },
    });
    ctx.commands.register({
      name: 'model-info',
      description: 'Xem metadata đã phân giải của một model (context/output/input/reasoning + nguồn từng trường)',
      input: { hint: '<modelId> [providerId]' },
      async handler(invocation) {
        const state = ensureDeclared();
        const providerIds = state.readable ? Object.keys(state.providers) : [];
        const parsed = parseModelInfoArgs(invocation.rawInput, providerIds);
        if (parsed.error) return { kind: 'error', text: parsed.error };
        const { modelId, providerId } = parsed;
        try {
          const matches = [];
          if (state.readable) {
            const searchIds = providerId ? [providerId] : providerIds;
            for (const pid of searchIds) {
              const provider = state.providers[pid];
              if (!isPlainObject(provider)) continue;
              const entry = Array.isArray(provider.models)
                ? provider.models.find((m) => m && m.id === modelId) : undefined;
              const hasOverride = isPlainObject(provider.modelOverrides)
                && Object.hasOwn(provider.modelOverrides, modelId);
              if (entry !== undefined || hasOverride) matches.push({ pid, provider, entry });
            }
          }
          const formatBlock = (cap, heading) => {
            const entry = cap.modelEntry;
            const fieldSources = cap.sources.fieldSources;
            const reasoning = entry.reasoningEfforts === false
              ? `tắt (nguồn: ${sourceLabel(fieldSources.reasoning)})`
              : `${Object.entries(entry.reasoningEfforts)
                  .filter(([, value]) => value !== null && value !== undefined)
                  .map(([level]) => level).join(', ') || 'không có mức nào'} ` +
                `(nguồn: ${sourceLabel(fieldSources.reasoning)})`;
            const match = cap.sources.match;
            return [
              heading,
              `- contextWindow: ${formatCount(entry.contextWindow)} (nguồn: ${sourceLabel(fieldSources.contextWindow)})`,
              `- maxTokens: ${formatCount(entry.maxTokens)} (nguồn: ${sourceLabel(fieldSources.maxTokens)})`,
              `- input: ${entry.input.join(', ')} (nguồn: ${sourceLabel(fieldSources.input)})`,
              `- reasoningEfforts: ${reasoning}`,
              match
                ? `- Khớp catalog: ${sourceLabel(match.source)} · route ${match.route} · id ${match.modelId} (${match.matchType})`
                : '- Khớp catalog: không khớp nguồn nào',
            ].join('\n');
          };
          if (matches.length > 0) {
            const blocks = matches.slice(0, 5).map(({ pid, provider, entry }) => {
              const { declared } = declaredFor(pid, modelId);
              const cap = resolveCapabilities(
                { id: modelId, ...(entry?.name ? { name: entry.name } : {}) },
                { declared, api: provider.api },
              );
              return formatBlock(cap, `Model: ${modelId} (provider: ${pid})`);
            });
            if (matches.length > 5) blocks.push(`…và ${matches.length - 5} provider nữa cũng có model này.`);
            return { kind: 'success', text: blocks.join('\n\n') };
          }
          const cap = resolveCapabilities({ id: modelId });
          if (!cap.sources.match) {
            const nearby = cap.sources.nearby ?? [];
            return {
              kind: 'error',
              text: `Không khớp catalog nào cho model "${modelId}"` +
                `${providerId ? ` trong provider "${providerId}"` : ''}.` +
                (nearby.length > 0
                  ? `\nModel gần giống: ${nearby.map((n) => n.id ?? n).join(', ')}`
                  : '\nKhông có model gần giống để gợi ý.'),
            };
          }
          return {
            kind: 'success',
            text: formatBlock(cap,
              `Model: ${modelId} (chưa có trong cấu hình provider nào; phân giải theo tên trần từ catalog/models.dev)`),
          };
        } catch (err) {
          return { kind: 'error', text: `Lỗi: ${scrubRouteError(err)}` };
        }
      },
    });
  }
}

/** Test hooks: swap snapshot store / inspect declared state. */
export const __internals = {
  setSnapshotStore(store) { snapshotStore = store; indexCache = undefined; },
  getSnapshotStore() { return snapshotStore; },
  getIndex,
  declaredFor,
  ensureDeclared,
  setSettingsService(service) { settingsService = service; declaredDirty = true; },
  setCredentialsService(service) { credentialsService = service; },
  getScheduler() { return activeScheduler; },
};
