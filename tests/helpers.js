import { bareName } from '../lib/names.js';

let sequence = 0;
export function candidate(overrides = {}) {
  const id = overrides.id ?? 'model-x';
  return {
    id,
    bare: bareName(id),
    route: 'models.dev:mirror',
    provider: 'mirror',
    source: 'models.dev',
    reasoning: false,
    sequence: sequence++,
    ...overrides,
  };
}
export function piAi(overrides = {}) {
  return candidate({
    source: 'pi-ai-catalog',
    route: 'openai',
    provider: 'openai',
    routeOrder: 0,
    ...overrides,
  });
}
