/**
 * refresh.js — background discovery scheduler + refresh status.
 *
 * The scheduler owns the single-flight gate shared by automatic runs,
 * manual configured/all discovery, single-provider discovery and the
 * Settings tab's Refresh-now button, so two discoveries never write the
 * DSH config at the same time. Identical all-provider runs join the
 * in-flight promise; different work queues behind it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { dshHome } from './snapshot.js';

export const SETTINGS_NAMESPACE = 'custom-model-discovery';
export const STARTUP_DELAY_MS = 30 * 1000;
export const DEFAULT_REFRESH_SETTINGS = Object.freeze({
  autoRefresh: false,
  refreshIntervalMinutes: 60,
  refreshOnStartup: true,
  modelsDevAutoRefresh: true,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readSettingValue(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get(); } catch { return undefined; }
  }
  return value;
}

/**
 * Normalize plugin settings from volatile refs, plain config, or a mix.
 * Invalid values fall back to defaults; the interval is clamped to the
 * schema range so a hand-edited config cannot create a hot loop.
 */
export function normalizeRefreshSettings(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const bool = (field) => {
    const value = readSettingValue(source[field]);
    return typeof value === 'boolean' ? value : DEFAULT_REFRESH_SETTINGS[field];
  };
  const rawInterval = Number(readSettingValue(source.refreshIntervalMinutes));
  const refreshIntervalMinutes = Number.isFinite(rawInterval)
    ? Math.min(1440, Math.max(5, Math.round(rawInterval)))
    : DEFAULT_REFRESH_SETTINGS.refreshIntervalMinutes;
  return {
    autoRefresh: bool('autoRefresh'),
    refreshIntervalMinutes,
    refreshOnStartup: bool('refreshOnStartup'),
    modelsDevAutoRefresh: bool('modelsDevAutoRefresh'),
  };
}

function count(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Reduce a discovery report to the status shape persisted on disk and
 * returned by GET /custom-api/status. Deliberately drops endpoints,
 * model id lists, credential sources and any other provider config:
 * only ids, statuses, counts and already-scrubbed errors survive.
 */
export function summarizeDiscoveryReport(report, { trigger, startedAt, finishedAt } = {}) {
  if (!isPlainObject(report)) return undefined;
  const providers = (Array.isArray(report.providers) ? report.providers : []).map((entry) => ({
    providerId: String(entry?.providerId ?? ''),
    status: ['success', 'skipped', 'error'].includes(entry?.status) ? entry.status : 'error',
    ...(entry?.reason ? { reason: String(entry.reason) } : {}),
    ...(entry?.error ? { error: String(entry.error) } : {}),
    totalDiscovered: count(entry?.totalDiscovered),
    totalChatModels: count(entry?.totalChatModels),
    skippedNonChatCount: count(entry?.skippedNonChatCount),
    addedCount: count(entry?.addedCount),
    removedCount: count(entry?.removedCount),
    sanitizedCount: count(entry?.sanitizedCount),
    savedToDsh: entry?.savedToDsh === true,
    unchanged: entry?.unchanged === true,
  }));
  const totals = isPlainObject(report.totals) ? report.totals : {};
  return {
    status: ['success', 'partial', 'error'].includes(report.status) ? report.status : 'error',
    mode: typeof report.mode === 'string' ? report.mode : 'all-configured',
    ...(trigger ? { trigger } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    providers,
    totals: {
      providers: count(totals.providers ?? providers.length),
      succeeded: count(totals.succeeded),
      skipped: count(totals.skipped),
      failed: count(totals.failed),
      totalDiscovered: count(totals.totalDiscovered),
      totalChatModels: count(totals.totalChatModels),
      skippedNonChatCount: count(totals.skippedNonChatCount),
      addedCount: count(totals.addedCount),
      removedCount: count(totals.removedCount),
      savedProviders: count(totals.savedProviders),
      unchangedProviders: count(totals.unchangedProviders),
      sanitizedCount: count(totals.sanitizedCount),
    },
  };
}

export function refreshStatusPath(env = process.env, home = undefined) {
  const configured = env.DSH_CUSTOM_API_REFRESH_STATUS;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  const base = typeof home === 'string' && home.length > 0 ? home : dshHome(env);
  return path.join(base, 'custom-api-refresh-status.json');
}

/** Read a persisted status summary; any problem means "no history". */
export function readRefreshStatus(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed)) return undefined;
    return {
      ...(typeof parsed.lastRunAt === 'string' ? { lastRunAt: parsed.lastRunAt } : {}),
      ...(typeof parsed.lastFinishedAt === 'string' ? { lastFinishedAt: parsed.lastFinishedAt } : {}),
      ...(typeof parsed.lastTrigger === 'string' ? { lastTrigger: parsed.lastTrigger } : {}),
      ...(parsed.lastResult ? { lastResult: summarizeDiscoveryReport(parsed.lastResult) } : {}),
      ...(typeof parsed.lastError === 'string' ? { lastError: parsed.lastError } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Persist only the summarized status, atomically and best-effort. */
export function writeRefreshStatus(file, status) {
  const payload = {
    ...(status?.lastRunAt ? { lastRunAt: status.lastRunAt } : {}),
    ...(status?.lastFinishedAt ? { lastFinishedAt: status.lastFinishedAt } : {}),
    ...(status?.lastTrigger ? { lastTrigger: status.lastTrigger } : {}),
    ...(status?.lastResult ? { lastResult: summarizeDiscoveryReport(status.lastResult) } : {}),
    ...(status?.lastError ? { lastError: String(status.lastError) } : {}),
  };
  const temporary = `${file}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(payload), 'utf8');
    fs.renameSync(temporary, file);
    return true;
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    return false;
  }
}

export class RefreshScheduler {
  constructor({
    runAll,
    getSettings = () => DEFAULT_REFRESH_SETTINGS,
    now = () => Date.now(),
    setTimer = (callback, delay) => setTimeout(callback, delay),
    clearTimer = (timer) => clearTimeout(timer),
    startupDelayMs = STARTUP_DELAY_MS,
    onStatus = undefined,
    initialStatus = undefined,
    logger = undefined,
  } = {}) {
    if (typeof runAll !== 'function') throw new TypeError('RefreshScheduler requires runAll');
    this.runAll = runAll;
    this.getSettings = getSettings;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.startupDelayMs = startupDelayMs;
    this.onStatus = onStatus;
    this.logger = logger;

    this.started = false;
    this.disposed = false;
    this.timer = undefined;
    this.nextRunAt = undefined;
    this.pendingStartup = false;
    this.settings = normalizeRefreshSettings(this.#readSettings());

    this.queueDepth = 0;
    this.scheduleAfterDrain = false;
    this.tail = Promise.resolve();
    this.joinable = new Map();
    this.running = false;
    this.runningTrigger = undefined;
    this.lastRunAt = initialStatus?.lastRunAt;
    this.lastFinishedAt = initialStatus?.lastFinishedAt;
    this.lastTrigger = initialStatus?.lastTrigger;
    this.lastResult = initialStatus?.lastResult
      ? summarizeDiscoveryReport(initialStatus.lastResult) : undefined;
    this.lastError = initialStatus?.lastError;
  }

  #readSettings() {
    try { return this.getSettings(); } catch { return DEFAULT_REFRESH_SETTINGS; }
  }

  #iso(timestamp = this.now()) {
    return new Date(timestamp).toISOString();
  }

  #emitStatus() {
    try { this.onStatus?.(this.status()); } catch { /* status is best effort */ }
  }

  status(extra = {}) {
    return {
      enabled: this.settings.autoRefresh,
      autoRefresh: this.settings.autoRefresh,
      refreshIntervalMinutes: this.settings.refreshIntervalMinutes,
      refreshOnStartup: this.settings.refreshOnStartup,
      modelsDevAutoRefresh: this.settings.modelsDevAutoRefresh,
      running: this.running,
      ...(this.runningTrigger ? { runningTrigger: this.runningTrigger } : {}),
      ...(this.lastRunAt ? { lastRunAt: this.lastRunAt } : {}),
      ...(this.lastFinishedAt ? { lastFinishedAt: this.lastFinishedAt } : {}),
      ...(this.lastTrigger ? { lastTrigger: this.lastTrigger } : {}),
      ...(this.lastResult ? { lastResult: this.lastResult } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      nextRunAt: this.nextRunAt === undefined ? null : this.#iso(this.nextRunAt),
      ...extra,
    };
  }

  start() {
    if (this.started || this.disposed) return;
    this.started = true;
    this.settings = normalizeRefreshSettings(this.#readSettings());
    if (!this.settings.autoRefresh) {
      this.#emitStatus();
      return;
    }
    if (this.settings.refreshOnStartup) {
      this.pendingStartup = true;
      this.#schedule(this.startupDelayMs);
    } else {
      this.#schedule(this.settings.refreshIntervalMinutes * 60 * 1000);
    }
    this.#emitStatus();
  }

  /**
   * React to a live settings edit. Turning auto-refresh on schedules a
   * normal interval (Refresh now is the immediate path); changing the
   * interval reschedules a pending interval run; turning it off cancels.
   * A pending startup run keeps its short delay across interval edits.
   */
  settingsChanged() {
    if (this.disposed) return;
    const previous = this.settings;
    const next = normalizeRefreshSettings(this.#readSettings());
    this.settings = next;
    if (!this.started) return;
    if (!next.autoRefresh) {
      this.pendingStartup = false;
      this.#cancelTimer();
      this.#emitStatus();
      return;
    }
    if (!previous.autoRefresh) {
      this.pendingStartup = false;
      if (!this.running && this.queueDepth === 0) {
        this.#schedule(next.refreshIntervalMinutes * 60 * 1000);
      } else {
        this.scheduleAfterDrain = true;
      }
      this.#emitStatus();
      return;
    }
    if (previous.refreshIntervalMinutes !== next.refreshIntervalMinutes
        && !this.pendingStartup && !this.running && this.queueDepth === 0) {
      this.#schedule(next.refreshIntervalMinutes * 60 * 1000);
    }
    this.#emitStatus();
  }

  /** Trigger an all-provider refresh now (auto, manual command, tab). */
  trigger(trigger = 'manual') {
    return this.runExclusive(() => this.runAll(trigger), {
      joinKey: 'all-configured',
      trigger,
      updateStatus: true,
    });
  }

  /**
   * Run discovery work through the shared gate. Work with the same
   * joinKey joins the active/queued promise instead of running twice;
   * other work queues in order. This is what keeps a manual
   * single-provider run and an automatic all-provider run from writing
   * config concurrently.
   */
  runExclusive(task, { joinKey, trigger = 'manual', updateStatus = false } = {}) {
    if (this.disposed) return Promise.reject(new Error('refresh scheduler đã dừng'));
    if (joinKey && this.joinable.has(joinKey)) return this.joinable.get(joinKey);

    const execute = async () => {
      const startedAtMs = this.now();
      const startedAt = this.#iso(startedAtMs);
      this.running = true;
      this.runningTrigger = trigger;
      if (updateStatus) {
        this.pendingStartup = false;
        this.scheduleAfterDrain = true;
        this.#cancelTimer();
        this.lastRunAt = startedAt;
        this.lastTrigger = trigger;
        this.lastError = undefined;
        this.#emitStatus();
      }
      try {
        const result = await task();
        if (updateStatus) {
          const finishedAt = this.#iso();
          this.lastFinishedAt = finishedAt;
          this.lastResult = summarizeDiscoveryReport(result, {
            trigger, startedAt, finishedAt,
          });
          this.lastError = undefined;
        }
        return result;
      } catch (error) {
        if (updateStatus) {
          this.lastFinishedAt = this.#iso();
          this.lastError = String(error?.message ?? error);
        }
        throw error;
      } finally {
        this.running = false;
        this.runningTrigger = undefined;
        this.queueDepth--;
        if (joinKey && this.joinable.get(joinKey) === promise) this.joinable.delete(joinKey);
        if (this.queueDepth === 0 && this.scheduleAfterDrain) this.#scheduleAfterRun();
        this.#emitStatus();
      }
    };

    this.queueDepth++;
    const promise = this.queueDepth === 1
      ? execute()
      : this.tail.then(execute, execute);
    // The tail never rejects, so queued work always gets its turn.
    this.tail = promise.then(() => undefined, () => undefined);
    if (joinKey) this.joinable.set(joinKey, promise);
    return promise;
  }

  #scheduleAfterRun() {
    this.scheduleAfterDrain = false;
    this.settings = normalizeRefreshSettings(this.#readSettings());
    if (this.disposed || !this.started || !this.settings.autoRefresh) {
      this.#cancelTimer();
      return;
    }
    // Only schedule once the queue drains; a queued run reschedules again
    // when it finishes, so runs never overlap even if one exceeds the
    // interval.
    if (this.queueDepth > 0) return;
    this.#schedule(this.settings.refreshIntervalMinutes * 60 * 1000);
  }

  #schedule(delayMs) {
    this.#cancelTimer();
    const delay = Math.max(0, delayMs);
    this.nextRunAt = this.now() + delay;
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      this.nextRunAt = undefined;
      this.pendingStartup = false;
      this.trigger('auto').catch((error) => {
        this.logger?.warn?.(`dsh-custom-api: background refresh failed (${error.message})`);
      });
    }, delay);
    this.timer?.unref?.();
  }

  #cancelTimer() {
    if (this.timer !== undefined) {
      try { this.clearTimer(this.timer); } catch { /* already gone */ }
      this.timer = undefined;
    }
    this.nextRunAt = undefined;
  }

  dispose() {
    this.disposed = true;
    this.pendingStartup = false;
    this.#cancelTimer();
    this.#emitStatus();
  }
}
