export const APP_NAME = 'TransPay';
export const APP_VERSION = '0.1.0 (Phase 1)';

export const REGISTRY_DB_NAME = 'tpms_registry';
export const REGISTRY_DB_VERSION = 1;

export const PROFILE_DB_PREFIX = 'tpms_profile_';
export const PROFILE_DB_VERSION = 1;

export const DEFAULT_PROFILE_ID = 'default';
export const DEFAULT_PROFILE_NAME = 'Default Team';

export const DEFAULT_CUTOFF_DAY = 25;
export const THEME_CACHE_KEY = 'tpms_theme_cache';

export const DEFAULT_CATEGORIES = [
  { id: 'j_urgent', label: 'J Urgent', rate: 22, color: '#ef4444' },
  { id: 'j_normal', label: 'J Normal', rate: 17, color: '#f59e0b' },
  { id: 'drama', label: 'Drama', rate: 16, color: '#3b82f6' },
  { id: 'bl', label: 'BL', rate: 16, color: '#a855f7' },
  { id: 'movie', label: 'Movie', rate: 16, color: '#10b981' },
  { id: 'other', label: 'Other', rate: 16, color: '#64748b' }
];

export const ROUTE_TITLES = {
  dashboard: 'Dashboard',
  episodes: 'Episodes',
  translators: 'Translators',
  payroll: 'Payroll',
  reports: 'Excel & Backup',
  settings: 'Settings'
};

export function cloneDefaultCategories() {
  return DEFAULT_CATEGORIES.map((cat) => ({ ...cat }));
}
