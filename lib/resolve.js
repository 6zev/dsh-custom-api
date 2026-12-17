/**
 * resolve.js — per-field capability resolution.
 *
 * Source order per field: user-declared -> API endpoint metadata ->
 * family official pi-ai route -> family vendor's models.dev row ->
 * other bundled pi-ai routes -> aggregator routes -> other models.dev
 * rows -> vendor reasoning ladder (levels only). Declared fields win
 * absolutely, including reasoningEfforts:false and text-only input.
 */
import {
  bareName, familyOf, looksNonChat, borrowedThinkingLevelMap, sanitizeReasoningEfforts,
  supportedLevels, thinkingLevelMapFromLevels, preferredRoutes, THINKING_LEVELS,
} from './names.js';

export { sanitizeReasoningEfforts };
import { matchCandidates, nearbySuggestions } from './catalog.js';

export const DEFAULT_CONTEXT_WINDOW = 262144;
export const DEFAULT_MAX_TOKENS = 32768;

const VISION_DESCRIPTION = /\b(vision|visual|multimodal|image input|input images?|accepts? images?|image understanding|image reasoning|text and image)\b/i;
const TEXT_ONLY_DESCRIPTION = /\btext[- ]only\b|\btext input\b/i;
const THINKING_DESCRIPTION = /\b(thinking|reasoning|reasoner|thought|chain[- ]of[- ]thought|deep thinking)\b/i;

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}
function firstPositive(...values) {
  for (const value of values) {
    const parsed = positiveInt(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}
function boolOrUndefined(value) {
  return typeof value === 'boolean' ? value : undefined;
}
function modalityVision(list) {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list.includes('image');
}

function parseReasoningLevels(raw) {
  const levels = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const level = value.toLowerCase() === 'none' ? 'off' : value.toLowerCase();
    if (THINKING_LEVELS.includes(level)) levels.add(level);
  };
  const collect = (value) => {
    if (Array.isArray(value)) for (const item of value) collect(item);
    else if (typeof value === 'string') add(value);
    else if (value && typeof value === 'object') {
      if (Array.isArray(value.values)) collect(value.values);
      if (Array.isArray(value.efforts)) collect(value.efforts);
      if (Array.isArray(value.levels)) collect(value.levels);
      if (typeof value.id === 'string') add(value.id);
    }
  };
  collect(raw.reasoning_options);
  collect(raw.reasoning_efforts);
  collect(raw.supported_reasoning_efforts);
  if (raw.reasoning && typeof raw.reasoning === 'object') {
    collect(raw.reasoning.efforts);
    collect(raw.reasoning.levels);
    collect(raw.reasoning.supported_efforts);
  }
  if (raw.capabilities && typeof raw.capabilities === 'object') collect(raw.capabilities.reasoning_efforts);
  return levels.size > 0 ? [...levels] : undefined;
}

/**
 * Extract capability metadata an API endpoint itself advertised.
 * Explicit false is kept where the shape is unambiguous (boolean flags,
 * modality lists, architecture modality input side).
 */
export function extractApiMetadata(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const result = {};
  const features = Array.isArray(raw.features) ? raw.features : [];
  const supported = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : [];

  // Vision: architecture.modality is "input->output"; only the input side counts.
  let archVision;
  let archOutput;
  if (typeof raw.architecture?.modality === 'string' && raw.architecture.modality.includes('->')) {
    const [inputSide, outputSide] = raw.architecture.modality.split('->');
    archVision = inputSide.split('+').map((s) => s.trim()).includes('image');
    archOutput = outputSide.split('+').map((s) => s.trim()).filter(Boolean);
  }
  result.vision =
    boolOrUndefined(raw.supports_vision) ??
    boolOrUndefined(raw.capabilities?.vision) ??
    boolOrUndefined(raw.model_info?.supports_vision) ??
    modalityVision(raw.modalities?.input) ??
    modalityVision(raw.input_modalities) ??
    modalityVision(raw.architecture?.input_modalities) ??
    archVision ??
    (raw.attachment === true || features.includes('vision') ? true : undefined);
  result.output =
    (Array.isArray(raw.modalities?.output) ? raw.modalities.output : undefined) ??
    (Array.isArray(raw.output_modalities) ? raw.output_modalities : undefined) ??
    (Array.isArray(raw.architecture?.output_modalities) ? raw.architecture.output_modalities : undefined) ??
    archOutput;

  result.toolCall =
    boolOrUndefined(raw.tool_call) ??
    boolOrUndefined(raw.supports_function_calling) ??
    boolOrUndefined(raw.capabilities?.tools) ??
    boolOrUndefined(raw.capabilities?.tool_call) ??
    boolOrUndefined(raw.model_info?.supports_tool_call) ??
    (features.includes('tools') || features.includes('function_calling') ||
     supported.includes('tools') || supported.includes('tool_choice') ? true : undefined);

  result.reasoningLevels = parseReasoningLevels(raw);
  result.reasoning =
    boolOrUndefined(raw.supports_thinking) ??
    (typeof raw.reasoning === 'boolean' ? raw.reasoning : undefined) ??
    boolOrUndefined(raw.capabilities?.reasoning) ??
    boolOrUndefined(raw.capabilities?.thinking) ??
    boolOrUndefined(raw.model_info?.supports_reasoning) ??
    (result.reasoningLevels !== undefined ||
     features.includes('reasoning') || features.includes('thinking') ||
     supported.includes('reasoning') || supported.includes('include_reasoning') ||
     supported.includes('reasoning_effort') ? true : undefined);

  result.contextWindow = firstPositive(
    raw.context_length, raw.context_window, raw.contextWindow, raw.max_input_tokens,
    raw.max_model_len, raw.limit?.context, raw.top_provider?.context_length,
    raw.model_info?.context_length, raw.model_info?.max_input_tokens,
  );
  result.maxTokens = firstPositive(
    raw.max_output_tokens, raw.max_completion_tokens, raw.maxTokens, raw.limit?.output,
    raw.top_provider?.max_completion_tokens, raw.top_provider?.max_output_tokens,
    raw.model_info?.max_output_tokens, raw.max_tokens,
  );
  return result;
}

function levelMap(entries) {
  const map = {};
  for (const level of THINKING_LEVELS) map[level] = entries[level] ?? null;
  return map;
}

const GEMINI_LEVELS = {
  'gemini-4-argon': ['low', 'medium', 'high'],
  'gemini-3.8-flash': ['low', 'medium', 'high'],
  'gemini-3.6-flash': ['minimal', 'low', 'medium', 'high'],
  'gemini-3.5-flash-lite': ['minimal', 'low', 'medium', 'high'],
  'gemini-3.1-pro-preview': ['low', 'medium', 'high'],
  'gemini-3.1-flash-lite-image': ['minimal', 'high'],
  'gemini-3-flash-preview': ['minimal', 'low', 'medium', 'high'],
  'gemini-3-pro-preview': ['low', 'high'],
  'gemini-2.5-pro': ['low', 'medium', 'high'],
  'gemini-2.5-flash': ['low', 'medium', 'high'],
  'gemini-2.5-flash-lite': ['low', 'medium', 'high'],
  'gemini-2.0-flash-thinking': ['low', 'medium', 'high'],
};

/**
 * Vendor reasoning ladder: last fallback for levels when reasoning is
 * known but no catalog level map exists. Unsupported levels are explicit
 * null (omit on the wire), never forced to a neighbouring level.
 */
export function vendorLadder(id) {
  const bare = bareName(id).toLowerCase();
  const family = familyOf(bare);
  switch (family) {
    case 'deepseek':
      return levelMap({ off: 'none', low: 'low', medium: 'high', high: 'high', max: 'max' });
    case 'openai':
    case 'claude':
      return levelMap({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' });
    case 'gemini': {
      const documented = GEMINI_LEVELS[bare] ?? ['low', 'medium', 'high'];
      const entries = {};
      for (const level of documented) entries[level] = level;
      return levelMap(entries);
    }
    case 'grok':
      return levelMap({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' });
    case 'glm':
      return levelMap({ off: 'none', high: 'high', max: 'max' });
    case 'qwen':
      return levelMap({ high: 'high' });
    default:
      return levelMap({ low: 'low', medium: 'medium', high: 'high' });
  }
}

function mapFromLevels(levels) {
  return thinkingLevelMapFromLevels(levels);
}

function heuristicThinking(id, description) {
  const s = bareName(id).toLowerCase();
  return (
    /(^|[-_.])(thinking|reasoner|r1|o1|o3|o4|qwq|qvq)([-_.]|$)/.test(s) ||
    s.includes('reason') || s.includes('think') || s.includes('thought') ||
    /^gemini-(2\.5|3|4)/.test(s) ||
    (s.includes('claude') && /(3[-.]7|sonnet|opus|[-.]4|[-.]5)/.test(s)) ||
    /^gpt-[56]/.test(s) || /^grok-[34]/.test(s) || /^glm-5/.test(s) ||
    s.includes('deepseek-v4') || /^qwen-?3/.test(s) ||
    THINKING_DESCRIPTION.test(description)
  );
}

function heuristicVision(id, description) {
  if (VISION_DESCRIPTION.test(description)) return true;
  const s = bareName(id).toLowerCase();
  return (
    s.includes('vision') || /(^|[-_.])vl([-_.]|$)/.test(s) || s.includes('4o') ||
    s.includes('gemini') || s.includes('claude') || s.includes('pixtral') ||
    s.includes('llava') || s.includes('omni') || s.includes('internvl') ||
    s.includes('multimodal')
  );
}

/** Declared fields from a config model entry; [] / {} mean "no answer". */
export function normalizeDeclared(entry) {
  if (!entry || typeof entry !== 'object') return {};
  const declared = {};
  if (typeof entry.name === 'string' && entry.name.length > 0) declared.name = entry.name;
  const contextWindow = positiveInt(entry.contextWindow);
  if (contextWindow !== undefined) declared.contextWindow = contextWindow;
  const maxTokens = positiveInt(entry.maxTokens);
  if (maxTokens !== undefined) declared.maxTokens = maxTokens;
  if (Array.isArray(entry.input) && entry.input.length > 0) {
    declared.input = entry.input.filter((m) => m === 'text' || m === 'image');
    if (declared.input.length === 0) delete declared.input;
  }
  if (entry.reasoningEfforts === false) declared.reasoningEfforts = false;
  else if (entry.reasoningEfforts && typeof entry.reasoningEfforts === 'object'
           && !Array.isArray(entry.reasoningEfforts)
           && Object.keys(entry.reasoningEfforts).length > 0) {
    // Sanitize, never preserve verbatim: configs written by older
    // versions carry pi-ai null levels DSH now rejects, and they must
    // self-heal on the next discover/refresh/enhance merge. Valid
    // declared wire spellings (off:null, off:'none', ...) survive exact.
    declared.reasoningEfforts = sanitizeReasoningEfforts(entry.reasoningEfforts);
  }
  if (entry.compat && typeof entry.compat === 'object' && Object.keys(entry.compat).length > 0) {
    declared.compat = entry.compat;
  }
  return declared;
}

/**
 * Pre-save validation mirror of DSH's llm-pi-ai model rules. Returns
 * { model, sanitized, changedFields }: the entry to write (the original
 * object when already valid) and whether anything had to be fixed.
 * One bad model is repaired in place — field fixed or dropped — rather
 * than failing the whole provider save/refresh.
 */
export function sanitizeModelEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { model: entry, sanitized: false, changedFields: [] };
  }
  const changedFields = [];
  const next = { ...entry };
  if (next.reasoningEfforts !== undefined && next.reasoningEfforts !== false) {
    if (next.reasoningEfforts && typeof next.reasoningEfforts === 'object'
        && !Array.isArray(next.reasoningEfforts)
        && Object.keys(next.reasoningEfforts).length > 0) {
      const clean = sanitizeReasoningEfforts(next.reasoningEfforts);
      if (JSON.stringify(clean) !== JSON.stringify(next.reasoningEfforts)) {
        next.reasoningEfforts = clean;
        changedFields.push('reasoningEfforts');
      }
    } else {
      // Empty dict / true / string / array: DSH rejects all of these.
      delete next.reasoningEfforts;
      changedFields.push('reasoningEfforts');
    }
  }
  for (const field of ['contextWindow', 'maxTokens']) {
    if (next[field] !== undefined && positiveInt(next[field]) === undefined) {
      delete next[field];
      changedFields.push(field);
    }
  }
  if (next.input !== undefined) {
    const clean = Array.isArray(next.input)
      ? [...new Set(next.input.filter((m) => m === 'text' || m === 'image'))]
      : [];
    if (clean.length === 0) {
      delete next.input;
      changedFields.push('input');
    } else if (JSON.stringify(clean) !== JSON.stringify(next.input)) {
      next.input = clean;
      changedFields.push('input');
    }
  }
  return changedFields.length > 0
    ? { model: next, sanitized: true, changedFields }
    : { model: entry, sanitized: false, changedFields };
}

/**
 * Resolve complete capabilities for one model.
 * opts: { index, declared, forceVision, forceThinking, api, heuristic=true }
 */
export function resolveCapabilities(rawModel, opts = {}) {
  const raw = typeof rawModel === 'string' ? { id: rawModel } : (rawModel ?? {});
  const id = raw.id;
  const bare = bareName(id);
  const declared = opts.declared !== undefined ? normalizeDeclared(opts.declared) : normalizeDeclared(raw);
  const apiMeta = extractApiMetadata(raw);
  const heuristic = opts.heuristic !== false;
  const matches = opts.index ? matchCandidates(opts.index, id) : [];
  const winner = matches[0];
  const description = typeof raw.description === 'string' ? raw.description : '';
  const fieldSources = {};

  const firstCandidateValue = (pick) => {
    for (const match of matches) {
      const value = pick(match.candidate);
      if (value !== undefined) return { value, match };
    }
    return undefined;
  };

  // Context / output caps
  let contextWindow;
  if (declared.contextWindow !== undefined) { contextWindow = declared.contextWindow; fieldSources.contextWindow = 'declared'; }
  else if (apiMeta.contextWindow !== undefined) { contextWindow = apiMeta.contextWindow; fieldSources.contextWindow = 'api'; }
  else {
    const found = firstCandidateValue((c) => c.contextWindow);
    if (found) { contextWindow = found.value; fieldSources.contextWindow = found.match.candidate.source; }
    else { contextWindow = DEFAULT_CONTEXT_WINDOW; fieldSources.contextWindow = 'default'; }
  }
  let maxTokens;
  if (declared.maxTokens !== undefined) { maxTokens = declared.maxTokens; fieldSources.maxTokens = 'declared'; }
  else if (apiMeta.maxTokens !== undefined) { maxTokens = apiMeta.maxTokens; fieldSources.maxTokens = 'api'; }
  else {
    const found = firstCandidateValue((c) => c.maxTokens);
    if (found) { maxTokens = found.value; fieldSources.maxTokens = found.match.candidate.source; }
    else { maxTokens = DEFAULT_MAX_TOKENS; fieldSources.maxTokens = 'default'; }
  }
  maxTokens = Math.min(maxTokens, contextWindow);

  // Vision / input modalities
  let hasVision;
  if (declared.input !== undefined) { hasVision = declared.input.includes('image'); fieldSources.input = 'declared'; }
  else if (opts.forceVision) { hasVision = true; fieldSources.input = 'forced'; }
  else if (apiMeta.vision !== undefined) { hasVision = apiMeta.vision; fieldSources.input = 'api'; }
  else {
    const found = firstCandidateValue((c) => (Array.isArray(c.input) && c.input.length > 0 ? c.input : undefined));
    if (found) { hasVision = found.value.includes('image'); fieldSources.input = found.match.candidate.source; }
    else if (TEXT_ONLY_DESCRIPTION.test(description)) { hasVision = false; fieldSources.input = 'description'; }
    else if (heuristic && heuristicVision(id, description)) { hasVision = true; fieldSources.input = 'heuristic'; }
    else { hasVision = false; fieldSources.input = 'default'; }
  }
  const input = declared.input ?? (hasVision ? ['text', 'image'] : ['text']);

  // Reasoning. `thinkingLevelMap` is the runtime pi-ai shape (explicit
  // null = unsupported); modelEntry.reasoningEfforts is derived from it
  // through sanitizeReasoningEfforts because DSH config rejects null
  // levels other than off.
  let thinkingLevelMap;
  let reasoningSource = 'none';
  if (declared.reasoningEfforts === false) {
    reasoningSource = 'declared';
  } else if (declared.reasoningEfforts !== undefined) {
    // Declared wire spellings win exactly — no borrowed off->none rewrite.
    thinkingLevelMap = { ...declared.reasoningEfforts };
    reasoningSource = 'declared';
  } else if (apiMeta.reasoning === false && !opts.forceThinking) {
    reasoningSource = 'api';
  } else if (apiMeta.reasoningLevels !== undefined) {
    thinkingLevelMap = mapFromLevels(apiMeta.reasoningLevels);
    reasoningSource = 'api';
  } else {
    // A map with no usable non-off level (models.dev toggle-only row,
    // an off-only catalog map) must not win here: sanitizing it would
    // declare the model non-reasoning. It falls through to the next
    // map, then to the vendor ladder, since reasoning itself is known.
    const withMap = matches.find((m) => m.candidate.reasoning === true
      && m.candidate.thinkingLevelMap
      && sanitizeReasoningEfforts(borrowedThinkingLevelMap(m.candidate.thinkingLevelMap)) !== false);
    const reasoningTrue = matches.find((m) => m.candidate.reasoning === true);
    const bundledFalse = matches.find((m) => m.candidate.reasoning === false && m.candidate.source !== 'models.dev');
    if (withMap) {
      thinkingLevelMap = borrowedThinkingLevelMap(withMap.candidate.thinkingLevelMap);
      // Name the family vendor's own models.dev row distinctly: it is
      // the authoritative level list, unlike a mirror row or an
      // aggregator's remapped map.
      reasoningSource = withMap.candidate.source === 'models.dev'
        && preferredRoutes(bare).includes(String(withMap.candidate.provider ?? ''))
        ? 'models.dev-vendor'
        : withMap.candidate.source;
    } else if (opts.forceThinking || apiMeta.reasoning === true || reasoningTrue) {
      thinkingLevelMap = vendorLadder(id);
      reasoningSource = 'vendor-ladder';
    } else if (bundledFalse) {
      reasoningSource = bundledFalse.candidate.source;
    } else if (heuristic && heuristicThinking(id, description)) {
      thinkingLevelMap = vendorLadder(id);
      reasoningSource = 'heuristic-ladder';
    }
  }
  fieldSources.reasoning = reasoningSource;
  // A map with no usable non-off level (e.g. API advertised only
  // "none") is not thinking at all; sanitize decides.
  const reasoningEfforts = thinkingLevelMap !== undefined
    ? sanitizeReasoningEfforts(thinkingLevelMap)
    : false;
  const hasThinking = reasoningEfforts !== false;
  if (!hasThinking) thinkingLevelMap = undefined;

  // Non-chat: explicit API output wins; a text-output model is never filtered.
  let isNonChat;
  if (Array.isArray(apiMeta.output) && apiMeta.output.length > 0) {
    isNonChat = !apiMeta.output.includes('text');
  } else {
    const found = firstCandidateValue((c) => (Array.isArray(c.output) && c.output.length > 0 ? c.output : undefined));
    if (found) isNonChat = !found.value.includes('text');
    else isNonChat = looksNonChat(bare) || looksNonChat(raw.name) || winner?.candidate.nonChat === true;
  }

  const toolFound = firstCandidateValue((c) => c.toolCall);
  const hasToolCall = !isNonChat && (apiMeta.toolCall ?? toolFound?.value ?? true);

  const name = declared.name ?? raw.name ?? raw.display_name ?? winner?.candidate.name ?? id;
  const family = familyOf(bare);
  const modelEntry = {
    id, name, contextWindow, maxTokens, input,
    reasoningEfforts,
  };
  const apiProtocol = opts.api ?? 'openai-completions';
  if (hasThinking && apiProtocol === 'openai-completions') {
    modelEntry.compat = {
      supportsReasoningEffort: true,
      ...(family === 'deepseek' ? { thinkingFormat: 'deepseek' } : {}),
      ...(declared.compat ?? {}),
    };
  } else if (declared.compat !== undefined) {
    modelEntry.compat = { ...declared.compat };
  }

  const modelsDevMatch = matches.find((m) => m.candidate.source === 'models.dev');
  return {
    modelEntry,
    // Full runtime pi-ai map with explicit nulls; modelEntry carries
    // the config-safe sanitized shape instead.
    thinkingLevelMap,
    hasVision,
    hasThinking,
    hasToolCall,
    isNonChat,
    isImageEndpoint: isNonChat,
    sources: {
      matchedInModelsDev: modelsDevMatch ? modelsDevMatch.candidate.bare : null,
      modelsDevProvider: modelsDevMatch ? modelsDevMatch.candidate.provider : null,
      family,
      match: winner ? {
        source: winner.candidate.source,
        route: winner.candidate.route,
        provider: winner.candidate.provider ?? winner.candidate.route,
        modelId: winner.candidate.id,
        matchType: winner.matchType,
      } : null,
      fieldSources,
      reasoningSource,
      ...(winner === undefined && opts.index ? { nearby: nearbySuggestions(opts.index, id) } : {}),
    },
  };
}

const CATALOG_SOURCES = new Set(['first-party', 'pi-ai-catalog', 'models.dev', 'models.dev-vendor']);

/**
 * Enrich one resolved pi-ai model descriptor at runtime. Returns the same
 * object when nothing should change; never mutates the original.
 * opts: { index, declared, declaredCompat }
 */
export function enrichResolvedModel(model, provider, opts = {}) {
  if (!model || typeof model !== 'object' || typeof model.id !== 'string') return model;
  if (opts.index?.exactRoute.has(`${provider}\u0000${model.id}`)) return model;
  const declared = normalizeDeclared(opts.declared);
  const cap = resolveCapabilities(
    { id: model.id, name: model.name },
    { index: opts.index, declared, api: model.api, heuristic: false },
  );
  const next = { ...model };
  let changed = false;

  if (declared.contextWindow === undefined && CATALOG_SOURCES.has(cap.sources.fieldSources.contextWindow)
      && cap.modelEntry.contextWindow !== model.contextWindow) {
    next.contextWindow = cap.modelEntry.contextWindow;
    changed = true;
  }
  if (declared.maxTokens === undefined && CATALOG_SOURCES.has(cap.sources.fieldSources.maxTokens)
      && cap.modelEntry.maxTokens !== model.maxTokens) {
    next.maxTokens = Math.min(cap.modelEntry.maxTokens, next.contextWindow ?? cap.modelEntry.maxTokens);
    changed = true;
  }
  if (declared.input === undefined && CATALOG_SOURCES.has(cap.sources.fieldSources.input)) {
    const current = Array.isArray(model.input) ? model.input : [];
    if (cap.modelEntry.input.length !== current.length
        || cap.modelEntry.input.some((m) => !current.includes(m))) {
      next.input = [...cap.modelEntry.input];
      changed = true;
    }
  }
  if (declared.reasoningEfforts === undefined && cap.hasThinking
      && CATALOG_SOURCES.has(cap.sources.reasoningSource)) {
    if (model.reasoning !== true) {
      next.reasoning = true;
      // Runtime pi-ai map: explicit nulls must stay (absent base
      // levels would read as "supported"). The sanitized config
      // shape in modelEntry is for settings writes only.
      next.thinkingLevelMap = { ...cap.thinkingLevelMap };
      // Turning reasoning on would flip the system prompt to
      // role:"developer" in pi-ai; gateways that only ever saw "system"
      // may 400. Pin it back unless the user declared compat themselves.
      if (!opts.declaredCompat && model.compat?.supportsDeveloperRole === undefined) {
        next.compat = { ...model.compat, supportsDeveloperRole: false };
      }
      changed = true;
    } else if (!model.thinkingLevelMap || typeof model.thinkingLevelMap !== 'object') {
      next.thinkingLevelMap = { ...cap.thinkingLevelMap };
      changed = true;
    }
  }
  return changed ? next : model;
}

/** Fill a modelInfo payload from an enriched descriptor. */
export function enrichModelInfo(info, enriched) {
  if (!info || typeof info !== 'object' || !enriched) return info;
  const next = { ...info };
  let changed = false;
  if (Number.isInteger(enriched.contextWindow) && enriched.contextWindow > 0
      && info.context?.contextWindow !== enriched.contextWindow) {
    next.context = { ...info.context, contextWindow: enriched.contextWindow };
    changed = true;
  }
  if (info.reasoning === undefined && enriched.reasoning === true) {
    const levels = supportedLevels(true, enriched.thinkingLevelMap);
    if (levels.length > 0) {
      const preferred = ['medium', 'high', 'low', 'max', 'xhigh', 'minimal', 'off'];
      const defaultEffort = preferred.find((level) => levels.includes(level));
      next.reasoning = {
        efforts: levels.map((level) => ({ id: level, name: level[0].toUpperCase() + level.slice(1) })),
        ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      };
      changed = true;
    }
  }
  if (Array.isArray(enriched.input) && enriched.input.length > 0) {
    const current = Array.isArray(info.inputModalities) ? info.inputModalities : [];
    if (enriched.input.length !== current.length || enriched.input.some((m) => !current.includes(m))) {
      next.inputModalities = [...enriched.input];
      changed = true;
    }
  }
  return changed ? next : info;
}
