/**
 * snapshot.js — models.dev snapshot: flatten, cache, refresh.
 *
 * Snapshot shape is a compatible superset of pgjh/dsh-model-metadata's
 * (MIT): { fetchedAt, source, etag?, providers, count, models } where each
 * model row is { provider, name?, contextWindow?, maxTokens?, input?,
 * output?, reasoning, toolCall?, nonChat? }. Reading tolerates both this
 * flattened shape and the raw models.dev api.json shape, so a legacy cache
 * or a snapshot written by the other plugin is understood.
 */
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { bareName, looksNonChat } from './names.js';

export const SNAPSHOT_URL = 'https://models.dev/api.json';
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
      models[freeKey(models, id, provider)] = {
        provider,
        ...(name === id ? {} : { name }),
        ...(Number.isInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
        ...(Number.isInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
        ...(input === undefined || input.length === 0 ? {} : { input }),
        ...(output === undefined || output.length === 0 ? {} : { output }),
        reasoning: model.reasoning === true,
        ...(typeof model.tool_call === 'boolean' ? { toolCall: model.tool_call } : {}),
        ...(looksNonChat(name) || looksNonChat(id) ? { nonChat: true } : {}),
      };
    }
  }
  return {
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
    reasoning: row.reasoning === true,
    toolCall: typeof row.toolCall === 'boolean' ? row.toolCall : undefined,
    nonChat: row.nonChat === true || looksNonChat(id) || looksNonChat(row.name),
  };
}

/**
 * Parse either snapshot shape into candidate rows.
 * Returns { entries, etag }.
 */
export function parseSnapshotDocument(doc) {
  if (!doc || typeof doc !== 'object') return { entries: [], etag: undefined };
  const values = Object.values(doc);
  const isRaw = values.some((v) => v && typeof v === 'object' && v.models && typeof v.models === 'object')
    && !(doc.models && typeof doc.models === 'object' && ('count' in doc || 'fetchedAt' in doc || 'source' in doc));
  if (isRaw) {
    const flat = flattenModelsDev(doc);
    return { entries: Object.entries(flat.models).map(([k, r]) => rowToCandidate(k, r)), etag: undefined };
  }
  const models = doc.models && typeof doc.models === 'object' ? doc.models : {};
  return {
    entries: Object.entries(models)
      .filter(([, row]) => row && typeof row === 'object')
      .map(([key, row]) => rowToCandidate(key, row)),
    etag: typeof doc.etag === 'string' ? doc.etag : undefined,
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
  constructor({ file, url = SNAPSHOT_URL, fetchImpl = fetch, now = () => Date.now(), logger } = {}) {
    this.file = file ?? snapshotPath();
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.logger = logger;
    this.cache = undefined; // { stamp, size, etag, entries }
    this.refreshing = undefined;
    this.lastAttemptAt = 0;
    this.warnedStamp = undefined;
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
      this.cache = { stamp, size, etag: undefined, entries: [] };
      return this.cache.entries;
    }
    try {
      const parsed = parseSnapshotDocument(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      this.cache = { stamp, size, etag: parsed.etag, entries: parsed.entries };
    } catch (error) {
      if (this.warnedStamp !== stamp) {
        this.warnedStamp = stamp;
        this.logger?.warn?.(`dsh-custom-api: cannot read models.dev snapshot at ${this.file} (${error.message}); keeping previous data`);
      }
      // Keep previous entries; remember this stamp so we do not re-read per call.
      this.cache = { stamp, size, etag: this.cache?.etag, entries: this.cache?.entries ?? [] };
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

  /**
   * Start a background refresh when due for the reason ('start'|'daily'|'manual').
   * Deduplicated in-flight; automatic attempts floored after failure.
   * Returns whether a fetch was started.
   */
  refreshIfDue(reason = 'start') {
    if (typeof this.fetchImpl !== 'function') return false;
    if (this.refreshing !== undefined) return false;
    const now = this.now();
    if (reason !== 'manual' && now - this.lastAttemptAt < ATTEMPT_FLOOR_MS) return false;
    const age = this.ageMs();
    const due = reason === 'manual' ? true : reason === 'daily' ? dailyDue(age) : startDue(age);
    if (!due) return false;
    this.lastAttemptAt = now;
    this.refreshing = this.#refreshNow()
      .catch((error) => {
        this.logger?.warn?.(`dsh-custom-api: models.dev snapshot refresh failed (${error.message}); keeping existing data`);
      })
      .finally(() => { this.refreshing = undefined; });
    return true;
  }

  async #refreshNow() {
    this.entries(); // populate etag from current file
    const result = await fetchSnapshotIfChanged(this.url, this.cache?.etag, this.fetchImpl);
    if (result.unchanged === true) {
      const when = new Date(this.now());
      try { fs.utimesSync(this.file, when, when); } catch { /* vanished; age rule stays */ }
      this.cache = undefined;
      this.logger?.info?.('dsh-custom-api: models.dev snapshot already current (304)');
      return;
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
  }
}
