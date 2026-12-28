const state = {
  route: 'dashboard',
  selectedCategoryId: 'all',
  activeProfile: null,
  profiles: [],
  settings: null,
  activePeriodKey: null,
  stats: null
};

const listeners = new Set();

export function getState() {
  return state;
}

export function setState(patch) {
  Object.assign(state, patch);
  for (const listener of listeners) {
    listener(state);
  }
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}