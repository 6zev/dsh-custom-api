/**
 * discover.js — model discovery for providers already configured in DSH,
 * plus the legacy ad-hoc endpoint scan.
 *
 * Listing rules mirror DSH's own discovery (dsh-llm-pi-ai): listable
 * protocols, per-protocol listing URL and auth header, stored provider
 * headers applied first and auth overwriting them. Credentials are held
 * in memory only: never logged, returned, or embedded in error messages.
 */
import { createHash } from 'node:crypto';
import { normalizeDeclared, sanitizeModelEntry } from './resolve.js';

export const LISTABLE_PROTOCOLS = new Set([
  'anthropic-messages',
  'google-generative-ai',
  'openai-completions',
  'openai-responses',
]);

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Whether a string could name a credential reference (POSIX identifier). */
export function isCredentialRefName(value) {
  return typeof value === 'string' && REF_PATTERN.test(value);
}

/** Whether a provider id can address a stored credential record. */
export function isCredentialKeySegment(value) {
  return typeof value === 'string' && KEY_SEGMENT_PATTERN.test(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge discovered entries under fields the user declared by hand.
 * Every merged entry passes the pre-save validation mirror, so a
 * poisoned existing entry (e.g. reasoningEfforts with null levels
 * written by an older version) self-heals instead of being preserved
 * verbatim and failing the whole provider save in DSH.
 */
export function mergeDiscoveredModels(existingModels, discoveredModels) {
  const existingById = new Map(
    (Array.isArray(existingModels) ? existingModels : []).filter((m) => m?.id).map((m) => [m.id, m]),
  );
  return (discoveredModels ?? []).map((model) => {
    const prior = existingById.get(model.id);
    if (!prior) return sanitizeModelEntry(model).model;
    const declared = normalizeDeclared(prior);
    return sanitizeModelEntry({
      ...model,
      ...(declared.name !== undefined ? { name: declared.name } : {}),
      ...(declared.contextWindow !== undefined ? { contextWindow: declared.contextWindow } : {}),
      ...(declared.maxTokens !== undefined ? { maxTokens: declared.maxTokens } : {}),
      ...(declared.input !== undefined ? { input: declared.input } : {}),
      ...(declared.reasoningEfforts !== undefined ? { reasoningEfforts: declared.reasoningEfforts } : {}),
      ...(declared.compat !== undefined
        ? { compat: { ...model.compat, ...declared.compat } }
        : (model.compat !== undefined ? { compat: model.compat } : {})),
    }).model;
  });
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.keys(value).sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

/** Whether two model lists are identical (object key order aside). */
export function modelsEqual(left, right) {
  return JSON.stringify(canonical(left ?? [])) === JSON.stringify(canonical(right ?? []));
}

/** DSH listing URL for a configured provider baseURL + protocol. */
export function listingUrl(baseURL, api) {
  const base = String(baseURL).trim().replace(/\/+$/, '');
  if (api === 'google-generative-ai') return `${base}/models?pageSize=1000`;
  if (api !== 'anthropic-messages') return `${base}/models`;
  return `${base.endsWith('/v1') ? base.slice(0, -3) : base}/v1/models?limit=1000`;
}

/**
 * Alternate /v1 spelling of a listing URL, tried once when the primary
 * answers 404 (gateways publish both spellings of the same root).
 */
export function alternateListingUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/v1/models')) {
      parsed.pathname = `${parsed.pathname.slice(0, -'/v1/models'.length)}/models`;
    } else if (parsed.pathname.endsWith('/models')) {
      parsed.pathname = `${parsed.pathname.slice(0, -'/models'.length)}/v1/models`;
    } else {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Parse a model-listing reply into raw entries the capability resolver
 * reads. Google entries carry resource names (`models/<id>`) and token
 * limits under their own field names; both are mapped here.
 */
export function parseListing(data, api) {
  if (api === 'google-generative-ai') {
    const listed = Array.isArray(data?.models) ? data.models : [];
    const models = [];
    for (const entry of listed) {
      if (!isPlainObject(entry) || typeof entry.name !== 'string') continue;
      const id = entry.name.replace(/^models\//, '');
      if (id.length === 0) continue;
      models.push({
        ...entry,
        id,
        name: typeof entry.displayName === 'string' && entry.displayName.length > 0
          ? entry.displayName : id,
        ...(Number.isInteger(entry.inputTokenLimit) && entry.inputTokenLimit > 0
          ? { context_length: entry.inputTokenLimit } : {}),
        ...(Number.isInteger(entry.outputTokenLimit) && entry.outputTokenLimit > 0
          ? { max_output_tokens: entry.outputTokenLimit } : {}),
      });
    }
    return models;
  }
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (isPlainObject(data?.models)) {
    return Object.entries(data.models)
      .filter(([, raw]) => isPlainObject(raw))
      .map(([key, raw]) => ({ ...raw, id: key || raw.id }));
  }
  if (Array.isArray(data?.models)) return data.models;
  return [];
}

export function scrubSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    out = out.split(secret).join('[redacted]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[redacted]');
  }
  return out;
}

/**
 * Credential ref an ad-hoc key is stored under: the provider's existing
 * valid ref when it has one (rotation keeps the name the user sees),
 * otherwise a derived POSIX name. The hash suffix keeps ids that differ
 * only in punctuation ("a-b" vs "a_b") from sharing one stored key.
 */
export function credentialRefForProvider(providerId, existingRef) {
  if (isCredentialRefName(existingRef)) return existingRef;
  const slug = String(providerId ?? 'provider')
    .toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)
    || 'PROVIDER';
  const hash = createHash('sha256').update(String(providerId ?? '')).digest('hex').slice(0, 8)
    .toUpperCase();
  return `CUSTOM_API_${slug}_${hash}_API_KEY`;
}

/**
 * Persist an ad-hoc API key through the host credentials service and
 * return the ref to write into apiKeyEnv. The raw key must never land
 * in provider config: llm-pi-ai validates apiKeyEnv as a credential
 * ref, and config files get synced/shared. No service (or no set())
 * means a clear failure — never a raw-storage fallback.
 */
export async function storeAdHocCredential({ credentials, providerId, apiKey, existingRef }) {
  if (!credentials || typeof credentials.set !== 'function') {
    throw new Error(
      'credentials service không khả dụng nên không lưu được apiKey an toàn; ' +
      'provider không được lưu (không ghi raw key vào cấu hình). ' +
      'Hãy cấu hình provider kèm apiKeyEnv trong Settings, hoặc bật credentials service.',
    );
  }
  const ref = credentialRefForProvider(providerId, existingRef);
  try {
    await credentials.set(ref, apiKey);
  } catch (err) {
    throw new Error(scrubSecrets(
      `không lưu được apiKey qua credentials service: ${err.message}`, [apiKey],
    ));
  }
  return ref;
}

function buildHeaders({ api, apiKey, providerHeaders }) {
  const headers = {};
  const set = (name, value) => {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
    }
    headers[name] = value;
  };
  if (isPlainObject(providerHeaders)) {
    for (const [name, value] of Object.entries(providerHeaders)) {
      if (value !== undefined && value !== null) set(name, String(value));
    }
  }
  set('Accept', 'application/json');
  if (api === 'anthropic-messages') {
    set('anthropic-version', '2023-06-01');
    if (apiKey) set('x-api-key', apiKey);
  } else if (api === 'google-generative-ai') {
    if (apiKey) set('x-goog-api-key', apiKey);
  } else if (apiKey) {
    set('Authorization', `Bearer ${apiKey}`);
  }
  return headers;
}

async function fetchListingJson(url, headers, fetchImpl, secrets) {
  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(30000) });
  } catch (err) {
    throw new Error(scrubSecrets(`không gọi được ${url}: ${err.message}`, secrets));
  }
  if (!res.ok) {
    const error = new Error(`HTTP ${res.status} ${res.statusText ?? ''} từ ${url}`.trim());
    error.status = res.status;
    throw error;
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`${url} không trả JSON hợp lệ`);
  }
}

/**
 * Fetch a configured provider's listing following DSH rules, with one
 * alternate-/v1 retry on 404. Returns { url, models } (models may be
 * empty; the caller decides whether that is safe to save).
 */
export async function fetchConfiguredListing({ baseURL, api, apiKey, providerHeaders, fetchImpl = fetch }) {
  const secrets = [apiKey, ...Object.values(isPlainObject(providerHeaders) ? providerHeaders : {})];
  const headers = buildHeaders({ api, apiKey, providerHeaders });
  const primary = listingUrl(baseURL, api);
  try {
    const data = await fetchListingJson(primary, headers, fetchImpl, secrets);
    return { url: primary, models: parseListing(data, api) };
  } catch (err) {
    if (err.status !== 404) throw err;
    const alternate = alternateListingUrl(primary);
    if (alternate === undefined || alternate === primary) throw err;
    const data = await fetchListingJson(alternate, headers, fetchImpl, secrets);
    return { url: alternate, models: parseListing(data, api) };
  }
}

/**
 * Legacy ad-hoc scan: try the URL spellings the plugin has always tried.
 * Empty listings fall through to the next spelling, then error.
 */
export async function fetchAdHocListing({ baseURL, apiKey, api = 'openai-completions', fetchImpl = fetch }) {
  const cleanUrl = String(baseURL).trim().replace(/\/+$/, '');
  const urlsToTry = cleanUrl.endsWith('/v1')
    ? [`${cleanUrl}/models`]
    : [`${cleanUrl}/v1/models`, `${cleanUrl}/models`];
  const headers = buildHeaders({ api, apiKey });
  let lastError = null;
  for (const url of urlsToTry) {
    try {
      const data = await fetchListingJson(url, headers, fetchImpl, [apiKey]);
      const models = parseListing(data, api);
      if (models.length > 0) return { url, models };
      lastError = new Error(`empty model list from ${url}`);
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    scrubSecrets(
      `Không thể lấy danh sách model từ ${baseURL}: ${lastError?.message ?? 'Không tìm thấy models'}`,
      [apiKey],
    ),
  );
}

/**
 * Resolve a configured provider's API key, in memory only.
 * Returns { apiKey, source } where apiKey may be undefined (fetch
 * unauthenticated; provider headers may carry auth). Throws a
 * per-provider error naming the credential ref when apiKeyEnv names a
 * reference that cannot be resolved — never fetch unauthenticated then.
 */
export async function resolveProviderCredential(providerId, provider, {
  credentials, env = process.env, warn,
} = {}) {
  const ref = provider?.apiKeyEnv;
  if (typeof ref === 'string' && ref.length > 0) {
    if (isCredentialRefName(ref)) {
      let value;
      try {
        value = (await credentials?.resolve?.(ref))?.value;
      } catch { value = undefined; }
      if (typeof value !== 'string' || value.length === 0) value = env?.[ref];
      if (typeof value === 'string' && value.length > 0) {
        return { apiKey: value, source: 'credential-ref' };
      }
      throw new Error(
        `provider "${providerId}": không resolve được credential "${ref}" ` +
        '(apiKeyEnv) qua credentials service hay biến môi trường; không fetch khi chưa có key',
      );
    }
    // Legacy: old plugin versions wrote the raw key into apiKeyEnv.
    warn?.(
      `dsh-custom-api: provider "${providerId}" có apiKeyEnv không phải tên credential ref; ` +
      'coi như raw key kiểu cũ để tương thích. Nên chuyển sang credential ref trong Settings.',
    );
    return { apiKey: ref, source: 'legacy-raw' };
  }
  if (credentials && typeof credentials.readRecord === 'function'
      && isCredentialKeySegment(providerId)) {
    try {
      const record = await credentials.readRecord(`llm-pi-ai/${providerId}`);
      if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key.length > 0) {
        return { apiKey: record.key, source: 'stored-record' };
      }
    } catch { /* no stored record readable; fall through to unauthenticated */ }
  }
  return { apiKey: undefined, source: 'none' };
}

/** Analyze raw listing entries into model entries + report details. */
export function analyzeModels(rawModels, { resolve, forceVision = false, forceThinking = false, api }) {
  const analyzedModels = [];
  const details = [];
  const skippedNonChat = [];
  let visionCount = 0;
  let thinkingCount = 0;
  let toolCount = 0;
  for (const raw of rawModels) {
    if (!raw || typeof raw.id !== 'string' || raw.id.length === 0) continue;
    // Google entries that cannot generate content are not chat models.
    if (Array.isArray(raw.supportedGenerationMethods)
        && raw.supportedGenerationMethods.length > 0
        && !raw.supportedGenerationMethods.includes('generateContent')) {
      skippedNonChat.push(raw.id);
      continue;
    }
    const cap = resolve(raw, { forceVision, forceThinking, api });
    if (cap.isNonChat) {
      skippedNonChat.push(raw.id);
      continue;
    }
    if (cap.hasVision) visionCount++;
    if (cap.hasThinking) thinkingCount++;
    if (cap.hasToolCall) toolCount++;
    analyzedModels.push(cap.modelEntry);
    details.push({
      id: cap.modelEntry.id,
      name: cap.modelEntry.name,
      family: cap.sources.family,
      vision: cap.hasVision,
      thinking: cap.hasThinking,
      reasoningEfforts: cap.modelEntry.reasoningEfforts,
      toolCall: cap.hasToolCall,
      contextWindow: cap.modelEntry.contextWindow,
      maxTokens: cap.modelEntry.maxTokens,
      source: cap.sources.match,
      fieldSources: cap.sources.fieldSources,
      ...(cap.sources.nearby ? { nearby: cap.sources.nearby } : {}),
    });
  }
  return { analyzedModels, details, skippedNonChat, visionCount, thinkingCount, toolCount };
}

/**
 * Discovery for providers already configured in DSH.
 * providerId omitted = every configured provider, sequentially; one
 * failure never stops the rest. saveModels(providerId, models) persists
 * only the models list (injected so config handling stays in index.js).
 */
export async function discoverConfiguredProviders({
  providers, providerId, autoSave = true, forceVision = false, forceThinking = false,
  credentials, env = process.env, fetchImpl = fetch, resolve, saveModels, warn,
}) {
  const allIds = Object.keys(providers ?? {});
  let targetIds;
  if (providerId) {
    if (!Object.hasOwn(providers ?? {}, providerId)) {
      throw new Error(
        `Không có provider "${providerId}" trong cấu hình DSH. ` +
        `Provider hiện có: ${allIds.length > 0 ? allIds.join(', ') : '(chưa có provider nào)'}`,
      );
    }
    targetIds = [providerId];
  } else {
    targetIds = allIds;
  }

  const reports = [];
  for (const id of targetIds) {
    const provider = isPlainObject(providers[id]) ? providers[id] : {};
    const api = typeof provider.api === 'string' && provider.api.length > 0
      ? provider.api : 'openai-completions';
    const baseURL = typeof provider.baseURL === 'string' ? provider.baseURL.trim() : '';
    if (baseURL.length === 0) {
      reports.push({ providerId: id, status: 'skipped', reason: 'chưa cấu hình baseURL', savedToDsh: false });
      continue;
    }
    if (!LISTABLE_PROTOCOLS.has(api)) {
      reports.push({
        providerId: id, status: 'skipped',
        reason: `giao thức "${api}" không có model listing đọc được`,
        savedToDsh: false,
      });
      continue;
    }
    const existingIds = (Array.isArray(provider.models) ? provider.models : [])
      .map((m) => m?.id).filter((m) => typeof m === 'string');
    try {
      const { apiKey, source: credentialSource } = await resolveProviderCredential(
        id, provider, { credentials, env, warn },
      );
      const { url, models: rawModels } = await fetchConfiguredListing({
        baseURL, api, apiKey, providerHeaders: provider.headers, fetchImpl,
      });
      const analyzed = analyzeModels(rawModels, { resolve, forceVision, forceThinking, api });
      if (analyzed.analyzedModels.length === 0) {
        reports.push({
          providerId: id, status: 'error', discoveredEndpoint: url,
          totalDiscovered: rawModels.length, totalChatModels: 0,
          skippedNonChatCount: analyzed.skippedNonChat.length,
          skippedNonChat: analyzed.skippedNonChat,
          savedToDsh: false,
          error: 'endpoint không trả chat model nào; giữ nguyên danh sách model hiện có, không lưu',
        });
        continue;
      }
      const newIds = analyzed.analyzedModels.map((m) => m.id);
      const added = newIds.filter((m) => !existingIds.includes(m));
      const removed = existingIds.filter((m) => !newIds.includes(m));
      // Compare the final merged list (declared fields applied) with the
      // current one: an identical result must not churn the settings
      // revision, especially on a background refresh cycle.
      const mergedModels = mergeDiscoveredModels(provider.models, analyzed.analyzedModels);
      // Models the pre-save mirror had to repair (poisoned existing
      // entries self-healing, or invalid discovered fields dropped).
      const existingById = new Map(
        (Array.isArray(provider.models) ? provider.models : [])
          .filter((m) => m?.id).map((m) => [m.id, m]),
      );
      const sanitizedCount = analyzed.analyzedModels.filter((model) => {
        const prior = existingById.get(model.id);
        return sanitizeModelEntry(model).sanitized
          || (prior !== undefined && sanitizeModelEntry(prior).sanitized);
      }).length;
      let unchanged = modelsEqual(provider.models, mergedModels);
      let saved = false;
      let saveError = null;
      if (autoSave && !unchanged) {
        try {
          const outcome = await saveModels(id, analyzed.analyzedModels);
          if (outcome?.unchanged === true) unchanged = true;
          else saved = true;
        } catch (err) {
          saveError = scrubSecrets(err.message, [
            apiKey,
            ...Object.values(isPlainObject(provider.headers) ? provider.headers : {}),
          ]);
        }
      }
      reports.push({
        providerId: id,
        status: saveError ? 'error' : 'success',
        discoveredEndpoint: url,
        credentialSource,
        totalDiscovered: rawModels.length,
        totalChatModels: analyzed.analyzedModels.length,
        skippedNonChatCount: analyzed.skippedNonChat.length,
        skippedNonChat: analyzed.skippedNonChat,
        visionModelsCount: analyzed.visionCount,
        thinkingModelsCount: analyzed.thinkingCount,
        toolCallingModelsCount: analyzed.toolCount,
        addedModels: added,
        removedModels: removed,
        addedCount: added.length,
        removedCount: removed.length,
        sanitizedCount,
        savedToDsh: saved,
        unchanged,
        ...(saveError ? { error: saveError } : {}),
      });
    } catch (err) {
      reports.push({
        providerId: id, status: 'error', savedToDsh: false,
        error: scrubSecrets(err.message, [
          typeof provider.apiKeyEnv === 'string' && !isCredentialRefName(provider.apiKeyEnv)
            ? provider.apiKeyEnv : undefined,
          ...Object.values(isPlainObject(provider.headers) ? provider.headers : {}),
        ]),
      });
    }
  }

  const sum = (pick) => reports.reduce((total, r) => total + (pick(r) ?? 0), 0);
  const succeeded = reports.filter((r) => r.status === 'success').length;
  const failed = reports.filter((r) => r.status === 'error').length;
  return {
    status: failed === 0 ? 'success' : (succeeded > 0 ? 'partial' : 'error'),
    mode: providerId ? 'configured' : 'all-configured',
    providers: reports,
    totals: {
      providers: reports.length,
      succeeded,
      skipped: reports.filter((r) => r.status === 'skipped').length,
      failed,
      totalDiscovered: sum((r) => r.totalDiscovered),
      totalChatModels: sum((r) => r.totalChatModels),
      skippedNonChatCount: sum((r) => r.skippedNonChatCount),
      addedCount: sum((r) => r.addedCount),
      removedCount: sum((r) => r.removedCount),
      savedProviders: reports.filter((r) => r.savedToDsh).length,
      unchangedProviders: reports.filter((r) => r.unchanged).length,
      sanitizedCount: sum((r) => r.sanitizedCount),
    },
  };
}

/**
 * Parse /discover-models arguments:
 *   []                                  -> all configured providers
 *   [providerId]                        -> that configured provider
 *   [http(s)://baseURL, apiKey?, id?]   -> legacy ad-hoc scan
 */
export function parseDiscoverArgs(rawInput) {
  const parts = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { mode: 'all-configured' };
  if (/^https?:\/\//i.test(parts[0])) {
    return { mode: 'adhoc', baseURL: parts[0], apiKey: parts[1] ?? '', providerId: parts[2] ?? '' };
  }
  if (parts.length === 1) return { mode: 'configured', providerId: parts[0] };
  return {
    mode: 'invalid',
    error: 'Cú pháp: /discover-models [providerId]  (không có id = mọi provider đã cấu hình; ' +
      'cú pháp cũ /discover-models <baseURL> [apiKey] [providerId] vẫn dùng được)',
  };
}
