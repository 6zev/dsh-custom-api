/**
 * names.js — how this plugin reads a model name, in exactly one place.
 *
 * Name-matching design adapted from pgjh/dsh-model-metadata (MIT):
 * exact -> case-insensitive -> separator-insensitive (id and display name)
 * -> catalog-side decoration suffix -> deployment qualifier as last resort.
 * Deliberate deviation, per this plugin's hard law: `-free`, `:free` and
 * `-latest` are distinct deployments and are NEVER stripped from a
 * configured name, nor appended to reach a catalog row. Only the channel
 * prefix (everything before the last `/`) is dropped.
 */

export function bareName(id) {
  const text = String(id ?? '');
  const at = text.lastIndexOf('/');
  return at === -1 ? text : text.slice(at + 1);
}

/** Separator-insensitive form: `deepseek-v4.1-flash` == `DeepSeek V41 Flash`. */
export function normalizeName(text) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Legacy public normalization kept for normalizeModelId compatibility. */
export function legacyNormalizeModelId(id) {
  return bareName(id)
    .toLowerCase()
    .replace(/[._]/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Decorations a CATALOG row may carry that the configured name lacks.
 * One-directional: a configured name carrying one of these is a different
 * model. `-free`/`-latest` are intentionally absent (distinct deployments).
 */
export const CATALOG_SUFFIXES = ['exp', 'experimental', 'preview'];

/** Deployment qualifiers stripped from the configured name, last resort only. */
export const DEPLOYMENT_QUALIFIERS = ['self', 'official'];

export const MIN_NORMALIZED_LENGTH = 4;

/** Normalized keys for the catalog-suffix tier. */
export function catalogSuffixKeys(bare) {
  const norm = normalizeName(bare);
  if (norm.length < MIN_NORMALIZED_LENGTH) return [];
  return CATALOG_SUFFIXES.map((suffix) => norm + suffix);
}

/**
 * Keys tried only after every other tier missed: configured name minus a
 * trailing `-self`/`-official` word (stackable), plus catalog decorations
 * on the stripped spelling.
 */
export function deploymentKeys(bare) {
  const words = String(bare ?? '').toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
  const keys = [];
  let norm = normalizeName(bare);
  let stripped = 0;
  while (words.length - stripped >= 2) {
    const qualifier = words[words.length - 1 - stripped];
    if (!DEPLOYMENT_QUALIFIERS.includes(qualifier)) break;
    if (!words.slice(0, words.length - stripped - 1).some((w) => !DEPLOYMENT_QUALIFIERS.includes(w))) break;
    stripped++;
    norm = norm.slice(0, norm.length - qualifier.length);
    if (norm.length < MIN_NORMALIZED_LENGTH) break;
    for (const key of [norm, ...CATALOG_SUFFIXES.map((s) => norm + s)]) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

/**
 * Family -> official route/provider names in preference order. Used both
 * for pi-ai catalog routes and models.dev provider ids (aliases included).
 */
export const FAMILY_ROUTES = [
  ['glm', /^glm/i, ['zai', 'zai-coding-cn', 'zhipuai', 'z-ai']],
  ['kimi', /^(kimi|moonshot)/i, ['moonshotai', 'moonshotai-cn']],
  ['deepseek', /^deepseek/i, ['deepseek-official', 'deepseek']],
  ['openai', /^(gpt|chatgpt|o[1-9]|codex)/i, ['openai', 'openai-codex']],
  ['claude', /^claude/i, ['anthropic']],
  ['gemini', /^gemini/i, ['google', 'google-vertex']],
  ['minimax', /^minimax/i, ['minimax', 'minimax-cn']],
  ['mimo', /^mimo/i, ['xiaomi', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp']],
  ['qwen', /^(qwen|qwq)/i, ['qwen-token-plan-cn', 'qwen-token-plan', 'qwen-token-plan-individual', 'alibaba', 'alibaba-cn']],
  ['grok', /^grok/i, ['xai']],
  ['mistral', /^(mistral|magistral|devstral|codestral)/i, ['mistral']],
  // Hy/hunyuan has no vendor route in the bundled catalog; the aggregator
  // is its representative and must not be demoted for this family.
  ['hy', /^(hy[0-9]|hunyuan)/i, ['opencode-go']],
];

const preferredCache = new Map();
export function familyOf(bare) {
  const text = String(bare ?? '');
  for (const [family, pattern] of FAMILY_ROUTES) if (pattern.test(text)) return family;
  return 'other';
}

export function preferredRoutes(bare) {
  const key = String(bare ?? '');
  const cached = preferredCache.get(key);
  if (cached !== undefined) return cached;
  const order = [];
  for (const [, pattern, routes] of FAMILY_ROUTES) if (pattern.test(key)) order.push(...routes);
  if (preferredCache.size > 20000) preferredCache.clear();
  preferredCache.set(key, order);
  return order;
}

const NON_CHAT_PATTERNS = [
  /embed/, /rerank/, /transcribe/, /whisper/, /text-to-speech/, /-tts\b/, /^tts-/,
  /moderation/, /dall-e/, /imagen/, /gpt-image/, /-image\b/, /imagegen/,
  /seedream/, /stable-diffusion/, /^flux/, /-flux/, /text-to-video/, /video-gen/,
  /\bocr\b/, /-ocr\b/, /^ocr-/, /(^|[-_.])imagine([-_.]|$)/,
];

/** Whether an id/name looks like a non-chat endpoint (demote, never drop). */
export function looksNonChat(text) {
  const value = String(text ?? '').toLowerCase();
  return NON_CHAT_PATTERNS.some((pattern) => pattern.test(value));
}

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Normalize advertised reasoning level names: `none` is the wire
 * spelling of `off`, unknown values are ignored, duplicates collapse,
 * and the result is in canonical THINKING_LEVELS order.
 */
export function normalizeReasoningLevels(values) {
  const found = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== 'string') continue;
    const level = value.toLowerCase() === 'none' ? 'off' : value.toLowerCase();
    if (THINKING_LEVELS.includes(level)) found.add(level);
  }
  return THINKING_LEVELS.filter((level) => found.has(level));
}

/**
 * Full pi-ai thinkingLevelMap from a level list: offered levels carry
 * their own name as wire value, unsupported levels are explicit null
 * (absent base levels would read as "supported" in pi-ai). `off`
 * sends "none", the OpenAI-family spelling this plugin uses for every
 * borrowed map (see borrowedThinkingLevelMap); a models.dev `toggle`
 * or an effort value of `none` both land here as `off: 'none'`.
 * Config writes go through sanitizeReasoningEfforts, which omits the
 * null levels DSH rejects.
 */
export function thinkingLevelMapFromLevels(levels) {
  const offered = new Set(normalizeReasoningLevels(levels));
  const map = {};
  for (const level of THINKING_LEVELS) {
    map[level] = offered.has(level) ? (level === 'off' ? 'none' : level) : null;
  }
  return map;
}

/**
 * A borrowed level map made wire-safe for another route: `off` becomes
 * "none" (the OpenAI-family spelling pi-ai falls back to), while
 * `off: null` is preserved — it means "cannot express off, omit the field".
 * Adapted from pgjh/dsh-model-metadata (MIT).
 */
export function borrowedThinkingLevelMap(map) {
  if (!map || typeof map !== 'object') return undefined;
  return { ...map, off: map.off === null ? null : 'none' };
}

/**
 * Config-safe reasoningEfforts shape for DSH's llm-pi-ai settings.
 *
 * DSH rejects a declared dict where any level other than `off` is null
 * or empty ("reasoningEfforts.xhigh needs the wire value dispatch should
 * send; only \"off\" may leave it empty") and rejects the WHOLE provider
 * save for one bad model. The pi-ai thinkingLevelMap shape (explicit
 * null = unsupported) is therefore runtime-only and must never be
 * written to config: unsupported levels are omitted instead, and DSH
 * pins undeclared levels null internally itself.
 *
 * Rules: `off` survives as null or a non-empty wire string, exactly as
 * declared; other known levels survive only with a non-empty wire
 * string; null/empty/non-string/unknown levels are dropped. With no
 * non-off level left the result is `false` (an empty dict and an
 * only-off dict are both invalid in DSH). `false`/`undefined` pass
 * through untouched.
 */
export function sanitizeReasoningEfforts(map) {
  if (map === undefined || map === false) return map;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  const wire = (value) => (typeof value === 'string' && value.trim().length > 0 ? value : undefined);
  const out = {};
  let nonOff = 0;
  for (const level of THINKING_LEVELS) {
    if (!Object.hasOwn(map, level)) continue;
    if (level === 'off') {
      if (map.off === null) out.off = null;
      else if (wire(map.off) !== undefined) out.off = map.off;
      continue;
    }
    if (wire(map[level]) !== undefined) {
      out[level] = map[level];
      nonOff++;
    }
  }
  return nonOff > 0 ? out : false;
}

/** Levels a reasoning model offers under pi-ai's rule. */
export function supportedLevels(reasoning, map) {
  if (reasoning !== true) return [];
  return THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}
