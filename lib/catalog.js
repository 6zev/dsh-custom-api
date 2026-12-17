/**
 * catalog.js — candidate index, name matching tiers and source ranking.
 *
 * Matching/ranking design adapted from pgjh/dsh-model-metadata (MIT),
 * with the -free/-latest deviation documented in names.js.
 *
 * Candidate shape (all sources):
 * { id, bare, name?, route, provider?, source, contextWindow?, maxTokens?,
 *   input?, output?, reasoning?, thinkingLevelMap?, toolCall?, nonChat?,
 *   sequence, routeOrder }
 * source: 'first-party' | 'pi-ai-catalog' | 'models.dev'
 */
import {
  bareName, normalizeName, catalogSuffixKeys, deploymentKeys,
  preferredRoutes, looksNonChat, MIN_NORMALIZED_LENGTH,
} from './names.js';

export const AGGREGATORS = ['opencode', 'opencode-go'];

export const MATCH_TYPES = ['exact', 'case-insensitive', 'normalized', 'catalog-suffix', 'deployment-qualifier'];

export function buildIndex(candidates) {
  const byBare = new Map();
  const byLower = new Map();
  const byNorm = new Map();
  const exactRoute = new Set();
  const push = (map, key, candidate) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [candidate]);
    else if (!list.includes(candidate)) list.push(candidate);
  };
  candidates.forEach((candidate, i) => {
    if (candidate.sequence === undefined) candidate.sequence = i;
    push(byBare, candidate.bare, candidate);
    push(byLower, candidate.bare.toLowerCase(), candidate);
    // A colon marks a variant deployment (`model:free`); separator folding
    // would conflate it with `model-free`, so such rows match exactly only.
    if (!candidate.bare.includes(':')) {
      for (const key of new Set([normalizeName(candidate.bare), normalizeName(candidate.name)])) {
        if (key.length >= MIN_NORMALIZED_LENGTH) push(byNorm, key, candidate);
      }
    }
    if (candidate.source === 'pi-ai-catalog') exactRoute.add(`${candidate.route}\u0000${candidate.id}`);
  });
  return { byBare, byLower, byNorm, exactRoute, candidates };
}

/**
 * Rank one candidate for a bare name within its match tier; smaller wins.
 * Family official route first, then the rest of the bundled pi-ai catalog,
 * then aggregators (they mirror other catalogs), then models.dev tiers:
 * family vendor -> exact bare id -> mirror/alias -> non-chat last.
 */
export function rankCandidate(candidate, bare) {
  const preferred = preferredRoutes(bare);
  const at = preferred.indexOf(candidate.route);
  if (at !== -1) return at;
  if (candidate.source === 'first-party') return 500;
  if (candidate.source === 'models.dev') {
    const vendor = preferred.indexOf(String(candidate.provider ?? ''));
    if (vendor !== -1) return 3000 + vendor;
    if (candidate.nonChat === true) return 3300;
    return (candidate.exactBare ?? candidate.id === bare) ? 3100 : 3200;
  }
  if (AGGREGATORS.includes(candidate.route)) return 2000 + (candidate.routeOrder ?? 900);
  return 1000 + (candidate.routeOrder ?? 900);
}

/**
 * Every candidate matching this configured id, best first.
 * Match tier is primary (deployment-qualifier stripping is a last resort
 * that only runs when all other tiers miss); source rank breaks ties
 * inside a tier. No fuzzy matching, ever.
 */
export function matchCandidates(index, id) {
  const bare = bareName(id);
  const found = new Map(); // candidate -> tier
  const add = (list, tier) => {
    for (const candidate of list ?? []) {
      if (!found.has(candidate) || found.get(candidate) > tier) found.set(candidate, tier);
    }
  };
  add(index.byBare.get(bare), 0);
  add(index.byLower.get(bare.toLowerCase()), 1);
  if (!bare.includes(':')) {
    const norm = normalizeName(bare);
    if (norm.length >= MIN_NORMALIZED_LENGTH) add(index.byNorm.get(norm), 2);
    for (const key of catalogSuffixKeys(bare)) add(index.byNorm.get(key), 3);
    if (found.size === 0) {
      for (const key of deploymentKeys(bare)) add(index.byNorm.get(key), 4);
    }
  }
  return [...found.entries()]
    .map(([candidate, tier]) => ({ candidate, tier, matchType: MATCH_TYPES[tier], rank: rankCandidate(candidate, bare) }))
    .sort((a, b) => a.tier - b.tier || a.rank - b.rank || a.candidate.sequence - b.candidate.sequence);
}

/** Same-family suggestions for a no-match name; never used as metadata. */
export function nearbySuggestions(index, id, limit = 5) {
  const bare = bareName(id);
  const words = bare.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (const head of [words[0], words[1]]) {
    if (head === undefined || head.length < MIN_NORMALIZED_LENGTH) continue;
    const prefix = normalizeName(head);
    const hits = [];
    const seen = new Set();
    for (const [key, list] of index.byNorm) {
      if (key === prefix || !key.startsWith(prefix)) continue;
      for (const candidate of list) {
        const identity = `${candidate.bare}\u0000${candidate.route}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        hits.push(candidate);
        if (hits.length >= 200) break;
      }
      if (hits.length >= 200) break;
    }
    if (hits.length === 0) continue;
    const ranked = hits
      .map((candidate) => ({ candidate, rank: rankCandidate(candidate, bare) }))
      .sort((a, b) => a.rank - b.rank || a.candidate.sequence - b.candidate.sequence);
    const suggestions = [];
    const used = new Set();
    for (const { candidate } of ranked) {
      const name = normalizeName(candidate.bare);
      if (used.has(name)) continue;
      used.add(name);
      suggestions.push({
        id: candidate.bare, route: candidate.route, source: candidate.source,
        ...(candidate.contextWindow !== undefined ? { contextWindow: candidate.contextWindow } : {}),
      });
      if (suggestions.length >= limit) break;
    }
    return suggestions;
  }
  return [];
}

/** Candidates from the installed pi-ai catalog module, if it has the shape. */
export function candidatesFromPiAiCatalog(mod) {
  if (typeof mod?.getBuiltinProviders !== 'function' || typeof mod?.getBuiltinModels !== 'function') return [];
  const candidates = [];
  const routes = mod.getBuiltinProviders();
  routes.forEach((route, routeOrder) => {
    let models = [];
    try { models = mod.getBuiltinModels(route) ?? []; } catch { return; }
    for (const model of models) {
      if (typeof model?.id !== 'string' || model.id.length === 0) continue;
      candidates.push({
        id: model.id,
        bare: bareName(model.id),
        name: typeof model.name === 'string' ? model.name : undefined,
        route,
        provider: route,
        source: 'pi-ai-catalog',
        routeOrder,
        contextWindow: Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : undefined,
        maxTokens: Number.isInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : undefined,
        input: Array.isArray(model.input) ? model.input.filter((m) => m === 'text' || m === 'image') : undefined,
        reasoning: model.reasoning === true,
        thinkingLevelMap: model.thinkingLevelMap && typeof model.thinkingLevelMap === 'object'
          ? model.thinkingLevelMap : undefined,
        nonChat: looksNonChat(model.id) || looksNonChat(model.name),
      });
    }
  });
  return candidates;
}

/**
 * Candidates from the official DeepSeek route catalog
 * (@deepseek-ai/dsh-llm-deepseek), resolved the way the route resolves it.
 * Reasoning levels are the route's own (off/low/high/max, or off-only when
 * thinking is disabled in the user's llm-deepseek section).
 */
export function candidatesFromDeepSeekRoute(mod, section) {
  if (typeof mod?.resolveAdapterOptions !== 'function') return [];
  let options;
  try {
    options = mod.resolveAdapterOptions(section && typeof section === 'object' ? section : {});
  } catch {
    try { options = mod.resolveAdapterOptions({}); } catch { return []; }
  }
  if (!options || !Array.isArray(options.models)) return [];
  const thinkingDisabled = options.defaults?.thinking === 'disabled';
  const thinkingLevelMap = thinkingDisabled
    ? { off: 'off', minimal: null, low: null, medium: null, high: null, xhigh: null, max: null }
    : { off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' };
  return options.models
    .filter((model) => model && typeof model.id === 'string' && model.id.length > 0)
    .map((model) => ({
      id: model.id,
      bare: bareName(model.id),
      name: typeof model.name === 'string' ? model.name : undefined,
      route: 'deepseek-official',
      provider: 'deepseek-official',
      source: 'first-party',
      routeOrder: 0,
      contextWindow: Number.isInteger(model.contextWindow) && model.contextWindow > 0
        ? model.contextWindow
        : (Number.isInteger(options.defaultContextWindow) ? options.defaultContextWindow : undefined),
      maxTokens: Number.isInteger(model.maxTokens) && model.maxTokens > 0
        ? model.maxTokens
        : (Number.isInteger(options.maxTokens) ? options.maxTokens : undefined),
      input: Array.isArray(model.inputModalities)
        ? model.inputModalities.filter((m) => m === 'text' || m === 'image') : undefined,
      reasoning: !thinkingDisabled,
      thinkingLevelMap,
      nonChat: looksNonChat(model.id),
    }));
}
