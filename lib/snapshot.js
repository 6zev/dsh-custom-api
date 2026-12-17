/**
 * snapshot.js — models.dev snapshot: flatten, cache, refresh.
 *
 * Snapshot shape is a compatible superset of pgjh/dsh-model-metadata's
 * (MIT): { schemaVersion, fetchedAt, source, etag?, providers, count,
 * models } where each model row is { provider, name?, contextWindow?,
 * maxTokens?, input?, output?, reasoning, reasoningLevels?, toolCall?,
 * nonChat? }.
 * `reasoningLevels` is the compact level list distilled from models.dev
 * `reasoning_options` (effort values, `toggle`/`none` -> `off`); rows
 * written before it existed simply lack the field and yield candidates
 * without a thinkingLevelMap, exactly as before. Reading tolerates both
 * this flattened shape and the raw models.dev api.json shape, so a legacy
 * cache or a snapshot written by the other plugin is understood. A legacy
 * flattened snapshot (no current `schemaVersion`) is still readable, but
 * its ETag must not be revalidated: models.dev may answer 304 for the
 * unchanged upstream document while the flattened rows still lack fields
 * this version knows how to extract, so the next refresh fetches
 * unconditionally and rewrites the file at the current schema.
 */
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import {
  bareName, looksNonChat, normalizeReasoningLevels, thinkingLevelMapFromLevels,
} from './names.js';

export const SNAPSHOT_URL = 'https://models.dev/api.json';
export const SNAPSHOT_SCHEMA_VERSION = 2;
export const SNAPSHOT_TIMEOUT_MS = 180000;
export const START_FLOOR_MS = 15 * 60 * 1000;
export const STALE_MS = 24 * 60 * 60 * 1000;
export const ATTEMPT_FLOOR_MS = 5 * 60 * 1000;
export const DAILY_CHECK_MS = 60 * 60 * 1000;

export function dshHome(env = process.env) {
  const configured = env.DSH_HOME;
  return configured !== undefined && configured.length > 0 ? configured : path.join(homedir(), '.dsh');
}

export function snapshotPath(env = process.env) {
  const configured = env.DSH_CUSTOM_API_SNAPSHOT;
  return configured !== undefined && configured.length > 0
    ? configured
    : path.join(dshHome(env), 'models-dev-snapshot.json');
}

const MODALITIES = ['text', 'image'];

function freeKey(models, id, provider) {
  if (models[id] === undefined) return id;
  const prefixed = `${provider}/${id}`;
  if (models[prefixed] === undefined) return prefixed;
  for (let nth = 2; ; nth++) {
    const candidate = `${provider}/${id}#${nth}`;
    if (models[candidate] === undefined) return candidate;
  }
}

/**
 * Distill models.dev `reasoning_options` into a level list.
 * Shapes seen in the wild: { type: 'toggle' } (thinking can be turned
 * off -> `off`), { type: 'effort', values: [...] } (`none` in values
 * also means `off`), and budget-style options this plugin cannot map
 * to effort levels, which are ignored. A model that does not reason
 * gets no levels even if options are present.
 */
function reasoningLevelsOf(model) {
  if (model.reasoning !== true || !Array.isArray(model.reasoning_options)) return undefined;
  const values = [];
  for (const option of model.reasoning_options) {
    if (!option || typeof option !== 'object') continue;
    if (option.type === 'toggle') values.push('off');
    else if (option.type === 'effort' && Array.isArray(option.values)) values.push(...option.values);
  }
  const levels = normalizeReasoningLevels(values);
  return levels.length > 0 ? levels : undefined;
}

/** Flatten raw models.dev api.json; duplicate ids across providers survive. */
export function flattenModelsDev(raw, url = SNAPSHOT_URL, etag) {
  const models = {};
  let providers = 0;
  for (const [provider, entry] of Object.entries(raw ?? {})) {
    const listed = entry?.models;
    if (listed === null || typeof listed !== 'object') continue;
    providers++;
    for (const [id, model] of Object.entries(listed)) {
      if (model === null || typeof model !== 'object') continue;
      const contextWindow = model.limit?.context;
      const maxTokens = model.limit?.output;
      const input = Array.isArray(model.modalities?.input)
        ? model.modalities.input.filter((m) => MODALITIES.includes(m)) : undefined;
      const output = Array.isArray(model.modalities?.output)
        ? model.modalities.output.filter((m) => typeof m === 'string') : undefined;
      const name = typeof model.name === 'string' ? model.name : id;
      const reasoningLevels = reasoningLevelsOf(model);
      models[freeKey(models, id, provider)] = {
        provider,
        ...(name === id ? {} : { name }),
        ...(Number.isInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
        ...(Number.isInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
        ...(input === undefined || input.length === 0 ? {} : { input }),
        ...(output === undefined || output.length === 0 ? {} : { output }),
        reasoning: model.reasoning === true,
        ...(reasoningLevels !== undefined ? { reasoningLevels } : {}),
        ...(typeof model.tool_call === 'boolean' ? { toolCall: model.tool_call } : {}),
        ...(looksNonChat(name) || looksNonChat(id) ? { nonChat: true } : {}),
      };
    }
  }
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    fetchedAt: new Date().toISOString(),
    source: url,
    ...(typeof etag === 'string' && etag.length > 0 ? { etag } : {}),
    providers,
    count: Object.keys(models).length,
    models,
  };
}

function rowToCandidate(key, row) {
  // Duplicate-disambiguated keys look like `provider/id#2`; the model id is
  // the key minus a trailing #n. Bare name is after the last slash either way.
  const id = key.replace(/#\d+$/, '');
  const provider = typeof row.provider === 'string' ? row.provider : 'unknown';
  // Undo duplicate disambiguation (`provider/id` key for a row whose own id
  // was the bare name) so exact-bare ranking still sees the original id.
  const originalId = id.startsWith(`${provider}/`) ? id.slice(provider.length + 1) : id;
  const reasoning = row.reasoning === true;
  // Old snapshots (and the other plugin's shape) have no reasoningLevels:
  // no map, previous behavior. A reasoning:false row never gets a map,
  // even if a hand-edited row carries levels.
  const reasoningLevels = reasoning ? normalizeReasoningLevels(row.reasoningLevels) : [];
  return {
    id: originalId,
    bare: bareName(originalId),
    exactBare: originalId === bareName(originalId),
    name: typeof row.name === 'string' ? row.name : undefined,
    route: `models.dev:${provider}`,
    provider,
    source: 'models.dev',
    contextWindow: Number.isInteger(row.contextWindow) && row.contextWindow > 0 ? row.contextWindow : undefined,
    maxTokens: Number.isInteger(row.maxTokens) && row.maxTokens > 0 ? row.maxTokens : undefined,
    input: Array.isArray(row.input) ? row.input.filter((m) => MODALITIES.includes(m)) : undefined,
    output: Array.isArray(row.output) ? row.output.filter((m) => typeof m === 'string') : undefined,
    reasoning,
    ...(reasoningLevels.length > 0
      ? { reasoningLevels, thinkingLevelMap: thinkingLevelMapFromLevels(reasoningLevels) }
      : {}),
    toolCall: typeof row.toolCall === 'boolean' ? row.toolCall : undefined,
    nonChat: row.nonChat === true || looksNonChat(id) || looksNonChat(row.name),
  };
}

/**
 * Parse either snapshot shape into candidate rows.
 * Returns { entries, etag, fetchedAt, count, schemaVersion, needsUpgrade }.
 * `needsUpgrade` marks a flattened snapshot written before the current
 * schema: readable as-is, but its ETag must not short-circuit the next
 * refresh (a 304 would preserve rows missing newer extracted fields).
 */
export function parseSnapshotDocument(doc) {
  if (!doc || typeof doc !== 'object') {
    return {
      entries: [], etag: undefined, fetchedAt: undefined, count: 0,
      schemaVersion: undefined, needsUpgrade: false,
    };
  }
  const values = Object.values(doc);
  const isRaw = values.some((v) => v && typeof v === 'object' && v.models && typeof v.models === 'object')
    && !(doc.models && typeof doc.models === 'object' && ('count' in doc || 'fetchedAt' in doc || 'source' in doc));
  if (isRaw) {
    const flat = flattenModelsDev(doc);
    const entries = Object.entries(flat.models).map(([k, r]) => rowToCandidate(k, r));
    return {
      entries, etag: undefined, fetchedAt: undefined, count: entries.length,
      schemaVersion: SNAPSHOT_SCHEMA_VERSION, needsUpgrade: false,
    };
  }
  const models = doc.models && typeof doc.models === 'object' ? doc.models : {};
  const entries = Object.entries(models)
    .filter(([, row]) => row && typeof row === 'object')
    .map(([key, row]) => rowToCandidate(key, row));
  const schemaVersion = Number.isInteger(doc.schemaVersion) ? doc.schemaVersion : undefined;
  return {
    entries,
    etag: typeof doc.etag === 'string' ? doc.etag : undefined,
    fetchedAt: typeof doc.fetchedAt === 'string' ? doc.fetchedAt : undefined,
    count: Number.isInteger(doc.count) && doc.count >= 0 ? doc.count : entries.length,
    schemaVersion,
    needsUpgrade: schemaVersion === undefined || schemaVersion < SNAPSHOT_SCHEMA_VERSION,
  };
}

export async function fetchSnapshotIfChanged(url, etag, fetchImpl = fetch, timeoutMs = SNAPSHOT_TIMEOUT_MS) {
  const headers = typeof etag === 'string' && etag.length > 0 ? { 'if-none-match': etag } : undefined;
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 304) return { unchanged: true };
  if (!response.ok) throw new Error(`${url} answered ${response.status} ${response.statusText ?? ''}`.trim());
  const snapshot = flattenModelsDev(await response.json(), url, response.headers?.get?.('etag') ?? undefined);
  return { snapshot };
}

/** Pure refresh-policy decisions, exported for tests. Age in ms (Infinity = absent). */
export function startDue(ageMs) {
  return !Number.isFinite(ageMs) || ageMs >= START_FLOOR_MS;
}
export function dailyDue(ageMs) {
  return !Number.isFinite(ageMs) || ageMs >= STALE_MS;
}

export class SnapshotStore {
  constructor({
    file, url = SNAPSHOT_URL, fetchImpl = fetch, now = () => Date.now(), logger,
    autoRefresh = true,
  } = {}) {
    this.file = file ?? snapshotPath();
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.logger = logger;
    this.autoRefresh = autoRefresh !== false;
    this.cache = undefined; // { stamp, size, etag, entries, fetchedAt, count, needsUpgrade }
    this.refreshing = undefined;
    this.lastAttemptAt = 0;
    this.lastSuccessAt = undefined;
    this.lastError = undefined;
    this.warnedStamp = undefined;
  }

  /** Toggle background refresh; manual refreshNow() always works. */
  setAutoRefresh(enabled) {
    this.autoRefresh = enabled !== false;
    return this.autoRefresh;
  }

  #stat() {
    try {
      const stats = fs.statSync(this.file);
      return { stamp: stats.mtimeMs, size: stats.size };
    } catch {
      return { stamp: 0, size: 0 };
    }
  }

  /** Entries, hot-reloaded when the file's mtime+size changes. */
  entries() {
    const { stamp, size } = this.#stat();
    if (this.cache && this.cache.stamp === stamp && this.cache.size === size) return this.cache.entries;
    if (stamp === 0) {
      this.cache = {
        stamp, size, etag: undefined, entries: [], fetchedAt: undefined, count: 0,
        needsUpgrade: false,
      };
      return this.cache.entries;
    }
    try {
      const parsed = parseSnapshotDocument(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      this.cache = {
        stamp, size, etag: parsed.etag, entries: parsed.entries,
        fetchedAt: parsed.fetchedAt, count: parsed.count,
        needsUpgrade: parsed.needsUpgrade,
      };
    } catch (error) {
      if (this.warnedStamp !== stamp) {
        this.warnedStamp = stamp;
        this.logger?.warn?.(`dsh-custom-api: cannot read models.dev snapshot at ${this.file} (${error.message}); keeping previous data`);
      }
      // Keep previous entries; remember this stamp so we do not re-read per call.
      this.cache = {
        stamp, size, etag: this.cache?.etag, entries: this.cache?.entries ?? [],
        fetchedAt: this.cache?.fetchedAt, count: this.cache?.count ?? 0,
        needsUpgrade: this.cache?.needsUpgrade ?? false,
      };
    }
    return this.cache.entries;
  }

  get stampKey() {
    const { stamp, size } = this.#stat();
    return `${this.file}:${stamp}:${size}`;
  }

  ageMs() {
    const { stamp } = this.#stat();
    return stamp === 0 ? Number.POSITIVE_INFINITY : this.now() - stamp;
  }

  /** Status for the Settings tab; no file path or etag leaves the host. */
  info() {
    const entries = this.entries();
    const { stamp } = this.#stat();
    const updatedAt = this.cache?.fetchedAt
      ?? (stamp > 0 ? new Date(stamp).toISOString() : undefined);
    return {
      autoRefresh: this.autoRefresh,
      refreshing: this.refreshing !== undefined,
      count: this.cache?.count ?? entries.length,
      ...(updatedAt ? { updatedAt } : {}),
      ...(this.lastAttemptAt > 0
        ? { lastAttemptAt: new Date(this.lastAttemptAt).toISOString() } : {}),
      ...(this.lastSuccessAt ? { lastSuccessAt: this.lastSuccessAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * Start a background refresh when due for the reason ('start'|'daily'|'manual').
   * Deduplicated in-flight; automatic attempts floored after failure.
   * Returns whether a fetch was started.
   */
  refreshIfDue(reason = 'start') {
    if (typeof this.fetchImpl !== 'function') return false;
    if (reason !== 'manual' && !this.autoRefresh) return false;
    if (this.refreshing !== undefined) return false;
    const now = this.now();
    if (reason !== 'manual' && now - this.lastAttemptAt < ATTEMPT_FLOOR_MS) return false;
    const age = this.ageMs();
    this.entries(); // populate needsUpgrade from the current file
    // A legacy-schema snapshot is due immediately, however fresh the file:
    // its rows may lack fields this version extracts (reasoningLevels).
    const due = reason === 'manual' || this.cache?.needsUpgrade === true
      ? true
      : reason === 'daily' ? dailyDue(age) : startDue(age);
    if (!due) return false;
    this.#startRefresh(now).catch(() => { /* logged in #startRefresh */ });
    return true;
  }

  /**
   * Force a refresh now (Settings tab), joining any in-flight refresh.
   * Bypasses the attempt floor and the auto-refresh toggle; rejects on
   * failure so the caller can report it, keeping existing data.
   */
  async refreshNow() {
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('models.dev fetch is not available');
    }
    if (this.refreshing !== undefined) {
      await this.refreshing;
      return this.info();
    }
    await this.#startRefresh(this.now());
    return this.info();
  }

  #startRefresh(now) {
    this.lastAttemptAt = now;
    const run = this.#refreshNow()
      .then((result) => {
        this.lastSuccessAt = new Date(this.now()).toISOString();
        this.lastError = undefined;
        return result;
      })
      .catch((error) => {
        this.lastError = String(error?.message ?? error);
        this.logger?.warn?.(`dsh-custom-api: models.dev snapshot refresh failed (${error.message}); keeping existing data`);
        throw error;
      })
      .finally(() => {
        if (this.refreshing === run) this.refreshing = undefined;
      });
    this.refreshing = run;
    return run;
  }

  async #refreshNow() {
    this.entries(); // populate etag/needsUpgrade from current file
    // Legacy schema: skip the conditional request. A 304 would keep rows
    // that predate fields this version extracts (e.g. reasoningLevels).
    const etag = this.cache?.needsUpgrade === true ? undefined : this.cache?.etag;
    const result = await fetchSnapshotIfChanged(this.url, etag, this.fetchImpl);
    if (result.unchanged === true) {
      const when = new Date(this.now());
      try { fs.utimesSync(this.file, when, when); } catch { /* vanished; age rule stays */ }
      this.cache = undefined;
      this.logger?.info?.('dsh-custom-api: models.dev snapshot already current (304)');
      return { unchanged: true, count: this.entries().length };
    }
    const temporary = `${this.file}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(result.snapshot), 'utf8');
      fs.renameSync(temporary, this.file);
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* nothing to clean */ }
    }
    this.cache = undefined;
    this.logger?.info?.(`dsh-custom-api: refreshed models.dev snapshot (${result.snapshot.count} models) -> ${this.file}`);
    return { unchanged: false, count: result.snapshot.count };
  }
}
