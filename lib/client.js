/**
 * client.js — browser half: the "Custom API" Settings section.
 *
 * Served as-is (no build step) through package.json `dsh.client`; the
 * client module system wraps it in `window.__ModuleLoader__.load`.
 * Settings writes go through ctx.configForms (the authenticated DSH
 * settings path) for namespace `custom-model-discovery`; status and
 * refresh-now use the host plugin's same-origin-guarded routes.
 */
window.__ModuleLoader__.load({
  id: 'dsh-custom-api',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const React = require('react');
    const h = React.createElement;

    const ENTRY_ID = 'custom-model-discovery';
    const LOCALE_NS = 'dsh-custom-api';
    const SECTION_ID = 'custom-api';
    const INTERVAL_PRESETS = [15, 30, 60, 180, 360, 1440];
    const DEFAULTS = {
      autoRefresh: false,
      refreshIntervalMinutes: 60,
      refreshOnStartup: true,
      modelsDevAutoRefresh: true,
    };

    const en = {
      nav: 'Custom API',
      title: 'Custom API model refresh',
      intro: 'Background refresh re-discovers every configured provider, updating its model list and provider metadata. Hand-declared model fields always win, and an unchanged list is not rewritten.',
      autoRefresh: 'Background refresh',
      autoRefreshHint: 'Off by default. When on, discovery runs on the interval below using each provider\'s configured credential.',
      interval: 'Refresh interval',
      intervalMinutes: '{minutes} min',
      intervalHours: '{hours} h',
      intervalDay: '24 h',
      refreshOnStartup: 'Refresh shortly after startup',
      refreshOnStartupHint: 'Only applies while background refresh is on; the first run waits about 30 seconds.',
      modelsDevAutoRefresh: 'models.dev metadata auto-refresh',
      modelsDevAutoRefreshHint: 'Keeps the models.dev snapshot current in the background. Manual metadata refresh works either way.',
      refreshNow: 'Refresh models now',
      refreshMetadata: 'Refresh models.dev metadata',
      refreshing: 'Refreshing…',
      statusTitle: 'Status',
      statusLoading: 'Loading status…',
      statusUnavailable: 'Status route unavailable. The toggles above still work; refresh-now needs the host routes.',
      settingsLoading: 'Loading settings…',
      settingsUnavailable: 'Settings namespace unavailable on this host.',
      settingsReadOnly: 'Settings are read-only on this host.',
      writeFailed: 'Could not save that setting. It may have changed elsewhere; the current value is shown.',
      actionFailed: 'Refresh failed: {reason}',
      refreshDone: 'Refresh finished: {succeeded} succeeded, {skipped} skipped, {failed} failed.',
      metadataDone: 'models.dev metadata refreshed ({count} models).',
      running: 'Running now ({trigger})…',
      lastRun: 'Last run: {time}',
      nextRun: 'Next run: {time}',
      never: 'never',
      notScheduled: 'not scheduled',
      modelsDevStatus: 'models.dev: {count} models, updated {time}',
      modelsDevRefreshing: 'models.dev: refreshing…',
      providerSuccess: '{id}: {count} chat models (+{added}/-{removed}){suffix}',
      providerSkipped: '{id}: skipped ({reason})',
      providerError: '{id}: {error}',
      suffixSaved: ', saved',
      suffixUnchanged: ', unchanged',
      suffixNotSaved: ', not saved',
      suffixSanitized: ', {count} invalid model(s) repaired',
      on: 'On',
      off: 'Off',
    };

    const vi = {
      nav: 'Custom API',
      title: 'Refresh model Custom API',
      intro: 'Refresh nền discovery lại mọi provider đã cấu hình, cập nhật danh sách model và metadata từ provider. Trường model khai tay luôn thắng, danh sách không đổi thì không ghi lại config.',
      autoRefresh: 'Refresh nền',
      autoRefreshHint: 'Mặc định tắt. Khi bật, discovery chạy theo chu kỳ bên dưới bằng credential đã cấu hình của từng provider.',
      interval: 'Chu kỳ refresh',
      intervalMinutes: '{minutes} phút',
      intervalHours: '{hours} giờ',
      intervalDay: '24 giờ',
      refreshOnStartup: 'Refresh ngay sau khi khởi động',
      refreshOnStartupHint: 'Chỉ áp dụng khi refresh nền đang bật; lần chạy đầu chờ khoảng 30 giây.',
      modelsDevAutoRefresh: 'Tự refresh metadata models.dev',
      modelsDevAutoRefreshHint: 'Giữ snapshot models.dev luôn mới ở nền. Tắt vẫn bấm refresh metadata thủ công được.',
      refreshNow: 'Refresh model ngay',
      refreshMetadata: 'Refresh metadata models.dev',
      refreshing: 'Đang refresh…',
      statusTitle: 'Trạng thái',
      statusLoading: 'Đang tải trạng thái…',
      statusUnavailable: 'Không gọi được route trạng thái. Các công tắc phía trên vẫn dùng được; refresh ngay cần route của host plugin.',
      settingsLoading: 'Đang tải cài đặt…',
      settingsUnavailable: 'Host này không phục vụ namespace cài đặt của plugin.',
      settingsReadOnly: 'Cài đặt đang ở chế độ chỉ đọc trên host này.',
      writeFailed: 'Không lưu được cài đặt đó. Có thể nó vừa bị đổi ở nơi khác; giá trị hiện tại đang hiển thị.',
      actionFailed: 'Refresh thất bại: {reason}',
      refreshDone: 'Refresh xong: {succeeded} thành công, {skipped} bỏ qua, {failed} lỗi.',
      metadataDone: 'Đã refresh metadata models.dev ({count} model).',
      running: 'Đang chạy ({trigger})…',
      lastRun: 'Lần chạy gần nhất: {time}',
      nextRun: 'Lần chạy tới: {time}',
      never: 'chưa chạy',
      notScheduled: 'chưa lên lịch',
      modelsDevStatus: 'models.dev: {count} model, cập nhật {time}',
      modelsDevRefreshing: 'models.dev: đang refresh…',
      providerSuccess: '{id}: {count} chat model (+{added}/-{removed}){suffix}',
      providerSkipped: '{id}: bỏ qua ({reason})',
      providerError: '{id}: {error}',
      suffixSaved: ', đã lưu',
      suffixUnchanged: ', không đổi',
      suffixNotSaved: ', chưa lưu',
      suffixSanitized: ', đã sửa {count} model không hợp lệ',
      on: 'Bật',
      off: 'Tắt',
    };

    function fill(template, params) {
      let out = String(template ?? '');
      for (const [key, value] of Object.entries(params ?? {})) {
        out = out.split(`{${key}}`).join(String(value));
      }
      return out;
    }

    let translate = (key, params) => fill(en[key] ?? key, params);
    const t = (key, params) => translate(key, params);

    function formatInterval(minutes) {
      if (minutes === 1440) return t('intervalDay');
      if (minutes % 60 === 0) return t('intervalHours', { hours: minutes / 60 });
      return t('intervalMinutes', { minutes });
    }

    function formatDateTime(value) {
      if (!value) return t('never');
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      try {
        return new Intl.DateTimeFormat(undefined, {
          dateStyle: 'medium', timeStyle: 'short',
        }).format(date);
      } catch {
        return date.toLocaleString();
      }
    }

    function providerLine(report) {
      if (report.status === 'skipped') {
        return t('providerSkipped', { id: report.providerId, reason: report.reason ?? '' });
      }
      if (report.status === 'error') {
        return t('providerError', { id: report.providerId, error: report.error ?? '' });
      }
      const suffix = (report.sanitizedCount > 0
        ? t('suffixSanitized', { count: report.sanitizedCount })
        : '') + (report.unchanged
        ? t('suffixUnchanged')
        : report.savedToDsh ? t('suffixSaved') : t('suffixNotSaved'));
      return t('providerSuccess', {
        id: report.providerId,
        count: report.totalChatModels ?? 0,
        added: report.addedCount ?? 0,
        removed: report.removedCount ?? 0,
        suffix,
      });
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: 16, color: 'inherit' },
      title: { fontSize: 16, fontWeight: 600, margin: 0 },
      intro: { opacity: 0.75, margin: 0, lineHeight: 1.5 },
      row: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: 16, padding: '10px 0', borderTop: '1px solid rgba(127,127,127,0.25)',
      },
      label: { fontWeight: 500 },
      hint: { opacity: 0.7, fontSize: 12, marginTop: 2, lineHeight: 1.45 },
      switchButton: {
        minWidth: 64, padding: '5px 12px', borderRadius: 999,
        border: '1px solid rgba(127,127,127,0.45)', background: 'transparent',
        color: 'inherit', cursor: 'pointer', font: 'inherit',
      },
      switchOn: { background: 'rgba(127,127,127,0.22)', fontWeight: 600 },
      presets: { display: 'flex', flexWrap: 'wrap', gap: 6 },
      preset: {
        padding: '5px 10px', borderRadius: 8,
        border: '1px solid rgba(127,127,127,0.45)', background: 'transparent',
        color: 'inherit', cursor: 'pointer', font: 'inherit',
      },
      presetActive: { background: 'rgba(127,127,127,0.22)', fontWeight: 600 },
      actions: { display: 'flex', flexWrap: 'wrap', gap: 8 },
      action: {
        padding: '7px 14px', borderRadius: 8,
        border: '1px solid rgba(127,127,127,0.45)', background: 'transparent',
        color: 'inherit', cursor: 'pointer', font: 'inherit',
      },
      status: { display: 'flex', flexDirection: 'column', gap: 6, lineHeight: 1.5 },
      muted: { opacity: 0.75 },
      error: { color: 'inherit', opacity: 0.9 },
      list: { margin: 0, paddingLeft: 18 },
    };

    function Toggle({ label, hint, value, disabled, onChange }) {
      return h('div', { style: styles.row },
        h('div', null,
          h('div', { style: styles.label }, label),
          hint ? h('div', { style: styles.hint }, hint) : null),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': value === true,
          'aria-label': label,
          disabled,
          style: { ...styles.switchButton, ...(value ? styles.switchOn : null) },
          onClick: () => onChange(!value),
        }, value ? t('on') : t('off')));
    }

    function useFormSnapshot(form) {
      const subscribe = React.useCallback(
        (listener) => (form && typeof form.subscribe === 'function'
          ? form.subscribe(listener) : () => {}),
        [form],
      );
      const getSnapshot = React.useCallback(
        () => (form && typeof form.getSnapshot === 'function'
          ? form.getSnapshot()
          : { status: 'unavailable', value: undefined, writable: false }),
        [form],
      );
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      }
      const [snapshot, setSnapshot] = React.useState(getSnapshot);
      React.useEffect(() => subscribe(() => setSnapshot(getSnapshot())), [subscribe, getSnapshot]);
      return snapshot;
    }

    async function fetchJson(url, options) {
      const response = await fetch(url, {
        ...options,
        headers: { accept: 'application/json', ...(options?.headers ?? {}) },
      });
      let payload;
      try { payload = await response.json(); } catch { payload = undefined; }
      if (!response.ok || payload?.ok === false) {
        throw new Error(payload?.error ?? `HTTP ${response.status}`);
      }
      return payload;
    }

    function CustomApiSettings({ form }) {
      const snapshot = useFormSnapshot(form);
      const values = { ...DEFAULTS, ...(snapshot?.value ?? {}) };
      const writable = snapshot?.status === 'ready' && snapshot?.writable !== false;
      const [busyField, setBusyField] = React.useState(undefined);
      const [writeError, setWriteError] = React.useState(undefined);
      const [status, setStatus] = React.useState(undefined);
      const [statusError, setStatusError] = React.useState(false);
      const [actionBusy, setActionBusy] = React.useState(undefined);
      const [message, setMessage] = React.useState(undefined);

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const payload = await fetchJson('/custom-api/status');
            if (!alive) return;
            setStatus(payload.status);
            setStatusError(false);
          } catch {
            if (alive) setStatusError(true);
          }
        };
        load();
        const timer = setInterval(load, 5000);
        return () => { alive = false; clearInterval(timer); };
      }, []);

      const write = async (field, value) => {
        if (!form || busyField) return;
        setBusyField(field);
        setWriteError(undefined);
        try {
          const accepted = await form.set(field, value);
          if (accepted === false) setWriteError(t('writeFailed'));
        } catch {
          setWriteError(t('writeFailed'));
        } finally {
          setBusyField(undefined);
        }
      };

      const runAction = async (kind) => {
        if (actionBusy) return;
        setActionBusy(kind);
        setMessage(undefined);
        try {
          const payload = await fetchJson(
            kind === 'models' ? '/custom-api/refresh' : '/custom-api/refresh-metadata',
            { method: 'POST' },
          );
          if (payload.status) setStatus(payload.status);
          setStatusError(false);
          if (kind === 'models' && payload.report?.totals) {
            const totals = payload.report.totals;
            setMessage(t('refreshDone', {
              succeeded: totals.succeeded ?? 0,
              skipped: totals.skipped ?? 0,
              failed: totals.failed ?? 0,
            }));
          } else if (kind === 'metadata') {
            setMessage(t('metadataDone', { count: payload.modelsDev?.count ?? 0 }));
          }
        } catch (error) {
          setMessage(t('actionFailed', { reason: error?.message ?? String(error) }));
        } finally {
          setActionBusy(undefined);
        }
      };

      const interval = values.refreshIntervalMinutes;
      const presets = INTERVAL_PRESETS.includes(interval)
        ? INTERVAL_PRESETS : [...INTERVAL_PRESETS, interval].sort((a, b) => a - b);
      const modelsDev = status?.modelsDev;
      const providers = status?.lastResult?.providers ?? [];

      return h('div', { style: styles.root },
        h('h2', { style: styles.title }, t('title')),
        h('p', { style: styles.intro }, t('intro')),
        snapshot?.status === 'loading'
          ? h('p', { style: styles.muted, role: 'status' }, t('settingsLoading')) : null,
        snapshot?.status === 'unavailable'
          ? h('p', { style: styles.error, role: 'alert' }, t('settingsUnavailable')) : null,
        snapshot?.status === 'ready' && snapshot?.writable === false
          ? h('p', { style: styles.muted, role: 'status' }, t('settingsReadOnly')) : null,
        writeError ? h('p', { style: styles.error, role: 'alert' }, writeError) : null,

        h(Toggle, {
          label: t('autoRefresh'),
          hint: t('autoRefreshHint'),
          value: values.autoRefresh === true,
          disabled: !writable || busyField !== undefined,
          onChange: (value) => write('autoRefresh', value),
        }),
        h('div', { style: styles.row },
          h('div', { style: styles.label }, t('interval')),
          h('div', { style: styles.presets, role: 'group', 'aria-label': t('interval') },
            presets.map((minutes) => h('button', {
              key: minutes,
              type: 'button',
              disabled: !writable || busyField !== undefined,
              'aria-pressed': minutes === interval,
              style: { ...styles.preset, ...(minutes === interval ? styles.presetActive : null) },
              onClick: () => write('refreshIntervalMinutes', minutes),
            }, formatInterval(minutes))))),
        h(Toggle, {
          label: t('refreshOnStartup'),
          hint: t('refreshOnStartupHint'),
          value: values.refreshOnStartup === true,
          disabled: !writable || busyField !== undefined,
          onChange: (value) => write('refreshOnStartup', value),
        }),
        h(Toggle, {
          label: t('modelsDevAutoRefresh'),
          hint: t('modelsDevAutoRefreshHint'),
          value: values.modelsDevAutoRefresh === true,
          disabled: !writable || busyField !== undefined,
          onChange: (value) => write('modelsDevAutoRefresh', value),
        }),

        h('div', { style: styles.actions },
          h('button', {
            type: 'button',
            disabled: actionBusy !== undefined || status?.running === true,
            style: styles.action,
            onClick: () => runAction('models'),
          }, actionBusy === 'models' || status?.running ? t('refreshing') : t('refreshNow')),
          h('button', {
            type: 'button',
            disabled: actionBusy !== undefined,
            style: styles.action,
            onClick: () => runAction('metadata'),
          }, actionBusy === 'metadata' ? t('refreshing') : t('refreshMetadata'))),
        message ? h('p', { style: styles.muted, role: 'status' }, message) : null,

        h('div', { style: styles.status },
          h('div', { style: styles.label }, t('statusTitle')),
          status === undefined && !statusError
            ? h('div', { style: styles.muted }, t('statusLoading')) : null,
          statusError ? h('div', { style: styles.error, role: 'alert' }, t('statusUnavailable')) : null,
          status?.running
            ? h('div', null, t('running', { trigger: status.runningTrigger ?? 'manual' })) : null,
          status ? h('div', { style: styles.muted },
            t('lastRun', { time: formatDateTime(status.lastRunAt) })) : null,
          status ? h('div', { style: styles.muted },
            t('nextRun', {
              time: status.nextRunAt ? formatDateTime(status.nextRunAt) : t('notScheduled'),
            })) : null,
          status?.lastError
            ? h('div', { style: styles.error }, status.lastError) : null,
          modelsDev?.refreshing
            ? h('div', { style: styles.muted }, t('modelsDevRefreshing'))
            : modelsDev
              ? h('div', { style: styles.muted }, t('modelsDevStatus', {
                  count: modelsDev.count ?? 0,
                  time: formatDateTime(modelsDev.updatedAt),
                }))
              : null,
          modelsDev?.lastError
            ? h('div', { style: styles.error }, modelsDev.lastError) : null,
          providers.length > 0
            ? h('ul', { style: styles.list },
                providers.map((report) => h('li', { key: report.providerId }, providerLine(report))))
            : null));
    }

    function apply(ctx) {
      const locale = ctx.locale;
      if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
        const registerDictionaries = () => {
          const disposers = [
            locale.register(LOCALE_NS, 'en', en),
            locale.register(LOCALE_NS, 'vi', vi),
          ].filter((dispose) => typeof dispose === 'function');
          return () => { for (const dispose of disposers) dispose(); };
        };
        if (typeof ctx.effect === 'function') {
          ctx.effect(registerDictionaries, 'dsh-custom-api: dictionaries');
        } else {
          registerDictionaries();
        }
        const bound = locale.bind(LOCALE_NS);
        if (typeof bound === 'function') {
          translate = (key, params) => fill(bound(key, params) ?? en[key] ?? key, params);
        }
      }

      const form = ctx.configForms?.get?.(ENTRY_ID);
      const registerSection = () => ctx.slots.inject('settings.section', () => ctx.slots.register(
        {
          name: 'settings.section',
          id: SECTION_ID,
          order: 12,
          label: () => t('nav'),
          locale: LOCALE_NS,
        },
        () => h(CustomApiSettings, { form }),
      ));

      if (ctx.configForms && typeof ctx.configForms.whileServed === 'function') {
        const watch = () => ctx.configForms.whileServed([ENTRY_ID], registerSection);
        if (typeof ctx.effect === 'function') ctx.effect(watch, 'dsh-custom-api: settings section');
        else watch();
      } else {
        registerSection();
      }
    }

    exports.name = 'dsh-custom-api-ui';
    exports.apply = apply;
    exports.inject = ['slots', 'configForms', 'locale'];
    exports.__test = {
      ENTRY_ID,
      LOCALE_NS,
      SECTION_ID,
      INTERVAL_PRESETS,
      DEFAULTS,
      en,
      vi,
      fill,
      formatInterval,
      formatDateTime,
      providerLine,
      CustomApiSettings,
      Toggle,
    };
    return module.exports;
  },
});
