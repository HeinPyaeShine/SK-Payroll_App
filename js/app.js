import {
  APP_VERSION,
  THEME_CACHE_KEY,
  ROUTE_TITLES,
  cloneDefaultCategories
} from './config.js';
import {
  getProfileDbName,
  idbCount,
  idbCountByIndex,
  idbGetAllByIndex,
  openProfileDB,
  readProfileSettings,
  saveSetting
} from './db.js';
import {
  createProfile,
  deleteProfile,
  initProfiles,
  listProfiles,
  renameProfile,
  setActiveProfileId
} from './profiles.js';
import { getState, setState } from './state.js';
import {
  escapeHtml,
  formatBytes,
  formatMMK,
  formatNumber,
  getPeriodBounds,
  getPeriodKeyForDate,
  getTodayIso,
  isValidCutoffDay,
  shiftPeriodKey
} from './utils.js';
import { renderTranslatorsView } from './ui/translatorsView.js';

const $ = (id) => document.getElementById(id);

let activeDb = null;
let confirmResolver = null;
let activeProfileToken = 0;

/* -------------------------------------------------------------------------- */
/*  Helpers: Theme, Toasts, Modals                                            */
/* -------------------------------------------------------------------------- */

function getInitial(name) {
  const clean = String(name || '').trim();
  return clean ? Array.from(clean)[0].toUpperCase() : 'D';
}

function applyTheme(theme) {
  const safeTheme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = safeTheme;

  try {
    localStorage.setItem(THEME_CACHE_KEY, safeTheme);
  } catch (_) {}

  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', safeTheme === 'light' ? '#f3f5f8' : '#0b1120');
  }

  const moon = $('themeIconMoon');
  const sun = $('themeIconSun');
  if (moon && sun) {
    moon.hidden = safeTheme === 'light';
    sun.hidden = safeTheme !== 'light';
  }
}

function showToast(message, type = 'default') {
  const stack = $('toastStack');
  if (!stack) return;

  const toast = document.createElement('div');
  const variant = ['success', 'warning', 'danger'].includes(type) ? ` toast-${type}` : '';
  toast.className = `toast${variant}`;
  toast.textContent = String(message || '');
  stack.appendChild(toast);

  const remove = () => {
    if (!toast.parentNode) return;
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 220);
  };

  toast.addEventListener('click', remove);
  setTimeout(remove, 3400);
}

function openModal(id) {
  const el = $(id);
  if (el) el.hidden = false;
}

function closeModal(id) {
  const el = $(id);
  if (el) el.hidden = true;
}

function resolveConfirm(result) {
  closeModal('confirmModal');
  const resolver = confirmResolver;
  confirmResolver = null;
  if (typeof resolver === 'function') {
    resolver(Boolean(result));
  }
}

function askConfirm({ title, message, confirmLabel = 'Confirm' }) {
  if (confirmResolver) {
    confirmResolver(false);
    confirmResolver = null;
  }

  const titleEl = $('confirmTitle');
  const msgEl = $('confirmMessage');
  const okBtn = $('confirmOkBtn');

  if (titleEl) titleEl.textContent = title || 'Confirm Action';
  if (msgEl) msgEl.textContent = message || 'Are you sure?';
  if (okBtn) okBtn.textContent = confirmLabel || 'Confirm';

  openModal('confirmModal');

  return new Promise((resolve) => {
    confirmResolver = resolve;
    setTimeout(() => okBtn?.focus(), 30);
  });
}

/* -------------------------------------------------------------------------- */
/*  Data Aggregation & Profile Lifecycle                                      */
/* -------------------------------------------------------------------------- */

async function computeDashboardStats(db, periodKey, categories) {
  const safeCategories = Array.isArray(categories) && categories.length > 0
    ? categories
    : cloneDefaultCategories();

  const [
    totalEpisodesAllTime,
    totalTranslators,
    activeTranslators,
    episodes,
    assignments,
    payments
  ] = await Promise.all([
    idbCount(db, 'episodes'),
    idbCount(db, 'translators'),
    idbCountByIndex(db, 'translators', 'status', 'active'),
    idbGetAllByIndex(db, 'episodes', 'periodKey', periodKey),
    idbGetAllByIndex(db, 'assignments', 'periodKey', periodKey),
    idbGetAllByIndex(db, 'payrollPayments', 'periodKey', periodKey)
  ]);

  const byCategory = {};
  const rateMap = new Map();

  for (const cat of safeCategories) {
    byCategory[cat.id] = { episodes: 0, lines: 0, salary: 0 };
    rateMap.set(cat.id, Number(cat.rate) || 0);
  }

  const episodeCategoryMap = new Map();
  for (const ep of episodes) {
    if (!ep) continue;
    episodeCategoryMap.set(ep.id, ep.categoryId);
    if (!byCategory[ep.categoryId]) {
      byCategory[ep.categoryId] = { episodes: 0, lines: 0, salary: 0 };
    }
    byCategory[ep.categoryId].episodes += 1;
  }

  let totalLines = 0;
  let totalSalary = 0;

  for (const a of assignments) {
    if (!a) continue;
    const rawCount = a.lineCount ?? a.lines;
    const lines = Number(
      rawCount !== undefined
        ? rawCount
        : (a.endLine && a.startLine ? Number(a.endLine) - Number(a.startLine) + 1 : 0)
    ) || 0;

    const catId = a.categoryId || episodeCategoryMap.get(a.episodeId) || 'other';
    const rate = Number(a.rateSnapshot ?? rateMap.get(catId) ?? 0) || 0;
    const salary = Math.round(lines * rate);

    if (!byCategory[catId]) {
      byCategory[catId] = { episodes: 0, lines: 0, salary: 0 };
    }
    byCategory[catId].lines += lines;
    byCategory[catId].salary += salary;
    totalLines += lines;
    totalSalary += salary;
  }

  let paidSalary = 0;
  for (const p of payments) {
    if (!p || p.status !== 'paid') continue;
    paidSalary += Number(p.amount ?? p.paidAmount ?? 0) || 0;
  }
  paidSalary = Math.min(totalSalary, Math.max(0, Math.round(paidSalary)));
  const unpaidSalary = Math.max(0, totalSalary - paidSalary);

  return {
    totalEpisodes: episodes.length,
    totalEpisodesAllTime,
    totalLines,
    activeTranslators,
    totalTranslators,
    totalSalary,
    paidSalary,
    unpaidSalary,
    byCategory
  };
}

async function refreshStatsForActivePeriod(overridePeriodKey = null) {
  if (!activeDb) return;
  const current = getState();
  const periodKey = overridePeriodKey || current.activePeriodKey;
  const categories = current.settings?.categories || cloneDefaultCategories();
  const stats = await computeDashboardStats(activeDb, periodKey, categories);
  setState({ activePeriodKey: periodKey, stats });
}

async function activateProfile(profile, preferredPeriodKey = null) {
  const token = ++activeProfileToken;
  const db = await openProfileDB(profile.id);
  const settings = await readProfileSettings(db);
  const profiles = await listProfiles();

  const cutoffDay = isValidCutoffDay(settings.cutoffDay) ? Number(settings.cutoffDay) : 25;
  const safeSettings = {
    ...settings,
    cutoffDay,
    theme: settings.theme === 'light' ? 'light' : 'dark',
    categories: Array.isArray(settings.categories) && settings.categories.length > 0
      ? settings.categories
      : cloneDefaultCategories()
  };

  const activePeriodKey =
    preferredPeriodKey || getPeriodKeyForDate(getTodayIso(), safeSettings.cutoffDay);

  const stats = await computeDashboardStats(db, activePeriodKey, safeSettings.categories);

  if (token !== activeProfileToken) return;

  activeDb = db;
  applyTheme(safeSettings.theme);

  setState({
    profiles,
    activeProfile: profile,
    settings: safeSettings,
    activePeriodKey,
    stats
  });

  renderCurrentView();
}

/* -------------------------------------------------------------------------- */
/*  Chrome & Navigation                                                       */
/* -------------------------------------------------------------------------- */

function updateChrome() {
  const { route, activeProfile, activePeriodKey } = getState();

  const pageTitle = $('pageTitle');
  if (pageTitle) {
    pageTitle.textContent = ROUTE_TITLES[route] || 'Dashboard';
  }

  const periodText = $('periodKeyText');
  if (periodText) {
    periodText.textContent = activePeriodKey || '—';
  }

  const initialEl = $('activeProfileInitial');
  const nameEl = $('activeProfileName');
  if (activeProfile) {
    if (initialEl) initialEl.textContent = getInitial(activeProfile.name);
    if (nameEl) nameEl.textContent = activeProfile.name;
  }

  document.querySelectorAll('[data-route]').forEach((btn) => {
    const isActive = btn.dataset.route === route;
    btn.classList.toggle('active', isActive);
    if (isActive) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });
}

function navigate(route) {
  if (!route) return;
  setState({ route });
  renderCurrentView();
}

/* -------------------------------------------------------------------------- */
/*  View: Dashboard                                                           */
/* -------------------------------------------------------------------------- */

function renderDashboardView() {
  const container = $('viewRoot');
  const { settings, activePeriodKey, stats } = getState();
  if (!container || !settings || !stats) return;

  const bounds = getPeriodBounds(activePeriodKey, settings.cutoffDay);
  const categories = Array.isArray(settings.categories) ? settings.categories : [];
  const maxCatLines = Math.max(
    1,
    ...categories.map((c) => stats.byCategory[c.id]?.lines || 0)
  );

  const categoryCardsHtml = categories
    .map((cat) => {
      const catStat = stats.byCategory[cat.id] || { episodes: 0, lines: 0, salary: 0 };
      return `
        <button
          type="button"
          class="category-card"
          style="--cat-color: ${escapeHtml(cat.color)}"
          data-open-category="${escapeHtml(cat.id)}"
        >
          <div class="category-top">
            <span class="category-name">${escapeHtml(cat.label)}</span>
            <span class="category-rate">${formatNumber(cat.rate)} MMK/line</span>
          </div>
          <div class="category-meta">
            <span>${formatNumber(catStat.episodes)} ep • ${formatNumber(catStat.lines)} lines</span>
            <span>${formatMMK(catStat.salary)}</span>
          </div>
        </button>
      `;
    })
    .join('');

  const barsHtml = categories
    .map((cat) => {
      const catStat = stats.byCategory[cat.id] || { episodes: 0, lines: 0, salary: 0 };
      const pct = catStat.lines > 0 ? Math.max(3, Math.round((catStat.lines / maxCatLines) * 100)) : 0;
      return `
        <div class="stats-row" style="--cat-color: ${escapeHtml(cat.color)}">
          <div class="stats-cat">
            <span class="cat-dot" aria-hidden="true"></span>
            <span>${escapeHtml(cat.label)}</span>
          </div>
          <div class="stats-track" aria-hidden="true">
            <div class="stats-fill" style="width: ${pct}%"></div>
          </div>
          <div class="stats-num">${formatNumber(catStat.lines)} lines</div>
        </div>
      `;
    })
    .join('');

  container.innerHTML = `
    <section class="period-banner">
      <div>
        <div class="period-banner-title">Active Payroll Cycle</div>
        <div class="period-banner-dates">${escapeHtml(bounds?.label || activePeriodKey)}</div>
      </div>
      <span class="badge badge-accent">Cutoff day: ${formatNumber(settings.cutoffDay)}</span>
    </section>

    <section class="kpi-grid" aria-label="Payroll summary metrics">
      <div class="kpi-card">
        <div class="kpi-label">Total Episodes</div>
        <div class="kpi-value">${formatNumber(stats.totalEpisodes)}</div>
        <div class="kpi-foot">${formatNumber(stats.totalEpisodesAllTime)} stored all-time</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Translated Lines</div>
        <div class="kpi-value accent">${formatNumber(stats.totalLines)}</div>
        <div class="kpi-foot">This payroll period</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Active Translators</div>
        <div class="kpi-value">${formatNumber(stats.activeTranslators)}</div>
        <div class="kpi-foot">${formatNumber(stats.totalTranslators)} total in roster</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Monthly Salary</div>
        <div class="kpi-value">${formatMMK(stats.totalSalary)}</div>
        <div class="kpi-foot">All ${formatNumber(categories.length)} categories combined</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Unpaid Salary</div>
        <div class="kpi-value warning">${formatMMK(stats.unpaidSalary)}</div>
        <div class="kpi-foot">Pending payout</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Paid Salary</div>
        <div class="kpi-value success">${formatMMK(stats.paidSalary)}</div>
        <div class="kpi-foot">Marked paid</div>
      </div>
    </section>

    <section>
      <div class="section-head">
        <div>
          <h2 class="section-title">Categories</h2>
          <p class="section-sub">Tap a category to filter its episodes. Edit rates anytime in Settings.</p>
        </div>
      </div>
      <div class="category-grid">${categoryCardsHtml}</div>
    </section>

    <section class="card">
      <div class="section-head">
        <div>
          <h2 class="section-title">Monthly Statistics</h2>
          <p class="section-sub">Translated line volume by category for ${escapeHtml(activePeriodKey)}.</p>
        </div>
      </div>
      <div class="stats-list">${barsHtml}</div>
    </section>
  `;

  container.querySelectorAll('[data-open-category]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setState({
        selectedCategoryId: btn.dataset.openCategory,
        route: 'episodes'
      });
      renderCurrentView();
    });
  });
}

/* -------------------------------------------------------------------------- */
/*  View: Translators (Phase 2)                                               */
/* -------------------------------------------------------------------------- */

async function renderTranslatorsRoute() {
  const container = $('viewRoot');
  const { activeProfile, activePeriodKey } = getState();
  if (!container || !activeProfile) return;

  try {
    const db = activeDb || (await openProfileDB(activeProfile.id));
    if (getState().route !== 'translators' || getState().activeProfile?.id !== activeProfile.id) {
      return;
    }

    await renderTranslatorsView({
      container,
      db,
      activePeriodKey,
      toast: showToast,
      confirm: askConfirm,
      onDataChange: async () => {
        const current = getState();
        const stats = await computeDashboardStats(
          db,
          current.activePeriodKey,
          current.settings?.categories || cloneDefaultCategories()
        );
        setState({ stats });
      }
    });
  } catch (err) {
    console.error(err);
    showToast(`Failed to load translators: ${err?.message || err}`, 'danger');
  }
}

/* -------------------------------------------------------------------------- */
/*  View: Settings                                                            */
/* -------------------------------------------------------------------------- */

async function updateStoragePanel(profileId) {
  const usedEl = $('storageUsedVal');
  const quotaEl = $('storageQuotaVal');
  const fillEl = $('storageBarFill');
  const dbNameEl = $('storageDbNameVal');

  if (dbNameEl) {
    dbNameEl.textContent = getProfileDbName(profileId);
  }

  if (!navigator.storage || typeof navigator.storage.estimate !== 'function') {
    if (usedEl) usedEl.textContent = 'Unavailable';
    if (quotaEl) quotaEl.textContent = 'Unavailable';
    return;
  }

  try {
    const est = await navigator.storage.estimate();
    if (getState().route !== 'settings') return;
    const usage = Number(est.usage) || 0;
    const quota = Number(est.quota) || 0;
    const pct = quota > 0 ? Math.min(100, Math.max(usage > 0 ? 2 : 0, (usage / quota) * 100)) : 0;

    if (usedEl) usedEl.textContent = formatBytes(usage);
    if (quotaEl) quotaEl.textContent = quota > 0 ? formatBytes(quota) : '—';
    if (fillEl) fillEl.style.width = `${pct.toFixed(1)}%`;
  } catch (_) {
    if (usedEl) usedEl.textContent = 'Unavailable';
    if (quotaEl) quotaEl.textContent = 'Unavailable';
  }
}

function renderSettingsView() {
  const container = $('viewRoot');
  const { activeProfile, settings, stats, activePeriodKey } = getState();
  if (!container || !activeProfile || !settings || !stats) return;

  const categories = Array.isArray(settings.categories) ? settings.categories : cloneDefaultCategories();

  const rateRowsHtml = categories
    .map((cat) => `
      <div class="rate-row" style="--cat-color: ${escapeHtml(cat.color)}">
        <div class="stats-cat">
          <span class="cat-dot" aria-hidden="true"></span>
          <span>${escapeHtml(cat.label)}</span>
        </div>
        <div class="rate-input-wrap">
          <input
            type="number"
            class="input tabular"
            min="0"
            step="1"
            data-rate-id="${escapeHtml(cat.id)}"
            value="${escapeHtml(cat.rate)}"
            aria-label="${escapeHtml(cat.label)} rate in MMK per line"
          />
          <span class="rate-unit">MMK/line</span>
        </div>
      </div>
    `)
    .join('');

  container.innerHTML = `
    <div class="settings-grid">
      <section class="card">
        <div class="section-head">
          <div>
            <h2 class="section-title">Appearance</h2>
            <p class="section-sub">Choose your preferred color theme for this profile.</p>
          </div>
        </div>
        <div class="segment-row" role="group" aria-label="Color theme">
          <button type="button" class="segment-btn ${settings.theme === 'dark' ? 'active' : ''}" data-set-theme="dark">
            Dark Mode
          </button>
          <button type="button" class="segment-btn ${settings.theme === 'light' ? 'active' : ''}" data-set-theme="light">
            Light Mode
          </button>
        </div>
      </section>

      <section class="card">
        <div class="section-head">
          <div>
            <h2 class="section-title">Payroll Cutoff Day</h2>
            <p class="section-sub">Day of the month (1–28) when a new payroll cycle starts.</p>
          </div>
        </div>
        <form id="cutoffForm" novalidate>
          <label for="cutoffDayInput" class="field-label">Cutoff Day (1–28)</label>
          <div class="input-row">
            <input
              type="number"
              id="cutoffDayInput"
              class="input tabular"
              min="1"
              max="28"
              step="1"
              value="${escapeHtml(settings.cutoffDay)}"
            />
            <button type="submit" class="btn btn-primary">Save</button>
          </div>
          <p class="field-hint">
            Day 25 means each cycle runs from the 25th of the previous month through the 24th of the payroll month. Active cycle: <strong>${escapeHtml(activePeriodKey)}</strong>.
          </p>
          <p id="cutoffError" class="field-error" hidden></p>
        </form>
      </section>

      <section class="card">
        <div class="section-head">
          <div>
            <h2 class="section-title">Category Rates (MMK / line)</h2>
            <p class="section-sub">Changes apply to future assignments without altering past rate snapshots.</p>
          </div>
        </div>
        <form id="ratesForm" novalidate>
          <div>${rateRowsHtml}</div>
          <p id="ratesError" class="field-error" hidden></p>
          <div class="form-actions">
            <button type="button" id="resetRatesBtn" class="btn btn-secondary">Reset Defaults</button>
            <button type="submit" class="btn btn-primary">Save Rates</button>
          </div>
        </form>
      </section>

      <section class="card">
        <div class="section-head">
          <div>
            <h2 class="section-title">Profile & Local Storage</h2>
            <p class="section-sub">All records live in IndexedDB on this device only.</p>
          </div>
          <button type="button" id="openProfilesFromSettings" class="btn btn-secondary btn-sm">Manage Profiles</button>
        </div>

        <div class="kv-grid">
          <div class="kv-box">
            <div class="kv-key">Active Profile</div>
            <div class="kv-val">${escapeHtml(activeProfile.name)}</div>
          </div>
          <div class="kv-box">
            <div class="kv-key">Database Name</div>
            <div class="kv-val" id="storageDbNameVal">${escapeHtml(getProfileDbName(activeProfile.id))}</div>
          </div>
          <div class="kv-box">
            <div class="kv-key">Translators / Episodes</div>
            <div class="kv-val">${formatNumber(stats.totalTranslators)} / ${formatNumber(stats.totalEpisodesAllTime)}</div>
          </div>
          <div class="kv-box">
            <div class="kv-key">App Version</div>
            <div class="kv-val">${escapeHtml(APP_VERSION)}</div>
          </div>
          <div class="kv-box">
            <div class="kv-key">Estimated Usage</div>
            <div class="kv-val" id="storageUsedVal">Calculating…</div>
          </div>
          <div class="kv-box">
            <div class="kv-key">Browser Quota</div>
            <div class="kv-val" id="storageQuotaVal">Calculating…</div>
          </div>
        </div>

        <div class="storage-bar-track" aria-hidden="true">
          <div class="storage-bar-fill" id="storageBarFill" style="width: 0%"></div>
        </div>

        <div class="info-callout">
          <strong>Offline & No VPN:</strong> Data stays strictly inside this browser profile. Use JSON backup (Phases 5–6) to transfer between Android and laptop.
        </div>
      </section>
    </div>
  `;

  container.querySelectorAll('[data-set-theme]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextTheme = btn.dataset.setTheme === 'light' ? 'light' : 'dark';
      await handleThemeChange(nextTheme);
      renderSettingsView();
    });
  });

  container.querySelector('#cutoffForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('cutoffDayInput');
    const errEl = $('cutoffError');
    if (errEl) errEl.hidden = true;

    const val = Number(input?.value);
    if (!isValidCutoffDay(val)) {
      if (errEl) {
        errEl.textContent = 'Enter a whole number between 1 and 28.';
        errEl.hidden = false;
      }
      return;
    }

    try {
      await saveSetting(activeDb, 'cutoffDay', val);
      const nextPeriodKey = getPeriodKeyForDate(getTodayIso(), val);
      const nextSettings = { ...getState().settings, cutoffDay: val };
      const nextStats = await computeDashboardStats(activeDb, nextPeriodKey, nextSettings.categories);
      setState({
        settings: nextSettings,
        activePeriodKey: nextPeriodKey,
        stats: nextStats
      });
      updateChrome();
      showToast(`Cutoff day saved (${val}).`, 'success');
      renderSettingsView();
    } catch (err) {
      showToast(`Failed to save cutoff day: ${err?.message || err}`, 'danger');
    }
  });

  container.querySelector('#ratesForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('ratesError');
    if (errEl) errEl.hidden = true;

    const currentCats = getState().settings?.categories || cloneDefaultCategories();
    const nextCats = [];

    for (const cat of currentCats) {
      const input = container.querySelector(`[data-rate-id="${cat.id}"]`);
      const raw = String(input?.value ?? '').trim();
      const rate = Number(raw);
      if (raw === '' || !Number.isFinite(rate) || rate < 0) {
        if (errEl) {
          errEl.textContent = `Enter a valid non-negative rate for ${cat.label}.`;
          errEl.hidden = false;
        }
        return;
      }
      nextCats.push({ ...cat, rate: Math.round(rate) });
    }

    try {
      await saveSetting(activeDb, 'categories', nextCats);
      const nextSettings = { ...getState().settings, categories: nextCats };
      const nextStats = await computeDashboardStats(
        activeDb,
        getState().activePeriodKey,
        nextCats
      );
      setState({ settings: nextSettings, stats: nextStats });
      showToast('Category rates saved.', 'success');
      renderSettingsView();
    } catch (err) {
      showToast(`Failed to save rates: ${err?.message || err}`, 'danger');
    }
  });

  container.querySelector('#resetRatesBtn')?.addEventListener('click', async () => {
    const ok = await askConfirm({
      title: 'Reset Category Rates?',
      message: 'Restore default MMK/line rates for all 6 categories?',
      confirmLabel: 'Reset'
    });
    if (!ok) return;

    try {
      const defaults = cloneDefaultCategories();
      await saveSetting(activeDb, 'categories', defaults);
      const nextSettings = { ...getState().settings, categories: defaults };
      const nextStats = await computeDashboardStats(
        activeDb,
        getState().activePeriodKey,
        defaults
      );
      setState({ settings: nextSettings, stats: nextStats });
      showToast('Category rates restored to defaults.', 'success');
      renderSettingsView();
    } catch (err) {
      showToast(`Failed to reset rates: ${err?.message || err}`, 'danger');
    }
  });

  container.querySelector('#openProfilesFromSettings')?.addEventListener('click', () => {
    openProfileModal();
  });

  updateStoragePanel(activeProfile.id);
}

/* -------------------------------------------------------------------------- */
/*  View: Upcoming Phase Placeholders (Phases 3–6)                            */
/* -------------------------------------------------------------------------- */

function renderPhaseModuleView(route) {
  const container = $('viewRoot');
  const { settings, stats, selectedCategoryId, activePeriodKey } = getState();
  if (!container || !settings || !stats) return;

  const categories = Array.isArray(settings.categories) ? settings.categories : [];

  const meta = {
    episodes: {
      phase: 'Phase 3',
      title: 'Episodes & Line Distribution',
      desc: 'Database stores "episodes" and "assignments" are ready in IndexedDB. Episode creation, equal/manual splitting (1–30 translators), overlap/gap detection, and Discord formatting will be added in Phase 3.',
      bullets: [
        `Current period episodes stored: ${formatNumber(stats.totalEpisodes)}`,
        'Supports equal remainder math (e.g. 345 ÷ 4 → 87, 86, 86, 86)',
        'Supports multiple separate ranges per translator in the same episode'
      ]
    },
    payroll: {
      phase: 'Phase 4',
      title: 'Monthly Payroll System',
      desc: 'Database stores "payrollPayments" and "payrollHistory" are initialized. Independent category × rate salary calculation, Paid/Unpaid toggles, payment dates, and locking will be added in Phase 4.',
      bullets: [
        `Active payroll cycle: ${activePeriodKey}`,
        'Computed directly from saved assignments so edits never double-count',
        'Uses rate snapshots so editing future rates never alters past paid months'
      ]
    },
    reports: {
      phase: 'Phase 5 & Phase 6',
      title: 'Excel Export / Import & JSON Backup',
      desc: 'Offline SheetJS 0.20.3 integration (all 9 Excel sheets + single-translator payslips) and full atomic JSON backup/restore will be built in Phases 5 and 6.',
      bullets: [
        '9 sheets: Monthly Summary, Translator Payroll, Episode Records, plus 6 category tabs',
        'Dry-run preview before importing so existing records are never overwritten silently',
        'Full JSON export & restore for moving data between Android and laptop'
      ]
    }
  };

  const info = meta[route] || meta.episodes;

  const chipsHtml = route === 'episodes'
    ? `
      <div class="filter-chips" role="tablist" aria-label="Filter episodes by category">
        <button type="button" class="filter-chip ${selectedCategoryId === 'all' ? 'active' : ''}" data-filter-cat="all">
          All Categories (${formatNumber(stats.totalEpisodes)})
        </button>
        ${categories.map((cat) => {
          const count = stats.byCategory[cat.id]?.episodes || 0;
          return `
            <button type="button" class="filter-chip ${selectedCategoryId === cat.id ? 'active' : ''}" data-filter-cat="${escapeHtml(cat.id)}">
              ${escapeHtml(cat.label)} (${formatNumber(count)})
            </button>
          `;
        }).join('')}
      </div>
    `
    : '';

  container.innerHTML = `
    ${chipsHtml}
    <section class="phase-panel">
      <span class="badge badge-accent">${escapeHtml(info.phase)}</span>
      <h2 class="section-title" style="margin-top: 12px;">${escapeHtml(info.title)}</h2>
      <p class="section-sub" style="margin-top: 8px; max-width: 68ch;">${escapeHtml(info.desc)}</p>
      <ul class="phase-list">
        ${info.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}
      </ul>
      <button type="button" class="btn btn-secondary" data-go-dashboard>Back to Dashboard</button>
    </section>
  `;

  container.querySelectorAll('[data-filter-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setState({ selectedCategoryId: btn.dataset.filterCat });
      renderPhaseModuleView('episodes');
    });
  });

  container.querySelector('[data-go-dashboard]')?.addEventListener('click', () => {
    navigate('dashboard');
  });
}

/* -------------------------------------------------------------------------- */
/*  Route Dispatcher                                                          */
/* -------------------------------------------------------------------------- */

function renderCurrentView() {
  updateChrome();
  const { route } = getState();
  if (route === 'dashboard') {
    renderDashboardView();
  } else if (route === 'translators') {
    renderTranslatorsRoute();
  } else if (route === 'settings') {
    renderSettingsView();
  } else {
    renderPhaseModuleView(route);
  }
}

/* -------------------------------------------------------------------------- */
/*  Profile Switcher & Rename Modals                                          */
/* -------------------------------------------------------------------------- */

function renderProfileList() {
  const listEl = $('profileList');
  if (!listEl) return;

  const { profiles, activeProfile } = getState();
  const canDelete = profiles.length > 1;

  listEl.innerHTML = profiles
    .map((profile) => {
      const isActive = activeProfile && profile.id === activeProfile.id;
      return `
        <div class="profile-item ${isActive ? 'is-active' : ''}">
          <div class="profile-item-main" data-profile-action="switch" data-profile-id="${escapeHtml(profile.id)}" role="button" tabindex="0">
            <span class="profile-avatar">${escapeHtml(getInitial(profile.name))}</span>
            <div class="profile-item-text">
              <div class="profile-item-name">
                ${escapeHtml(profile.name)}
                ${isActive ? '<span class="badge badge-accent">Active</span>' : ''}
              </div>
              <div class="profile-item-sub">${escapeHtml(getProfileDbName(profile.id))}</div>
            </div>
          </div>
          <div class="profile-item-actions">
            ${!isActive ? `<button type="button" class="btn btn-primary btn-sm" data-profile-action="switch" data-profile-id="${escapeHtml(profile.id)}">Switch</button>` : ''}
            <button type="button" class="btn btn-secondary btn-sm" data-profile-action="rename" data-profile-id="${escapeHtml(profile.id)}">Rename</button>
            ${canDelete ? `<button type="button" class="btn btn-danger btn-sm" data-profile-action="delete" data-profile-id="${escapeHtml(profile.id)}">Delete</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

async function openProfileModal() {
  const errEl = $('profileFormError');
  if (errEl) errEl.hidden = true;
  const profiles = await listProfiles();
  setState({ profiles });
  renderProfileList();
  openModal('profileModal');
}

function openRenameProfileModal(profile) {
  const idInput = $('renameProfileId');
  const nameInput = $('renameProfileInput');
  const errEl = $('renameProfileError');
  if (idInput) idInput.value = profile.id;
  if (nameInput) nameInput.value = profile.name;
  if (errEl) errEl.hidden = true;
  openModal('renameProfileModal');
  setTimeout(() => nameInput?.focus(), 40);
}

/* -------------------------------------------------------------------------- */
/*  Static Event Bindings                                                     */
/* -------------------------------------------------------------------------- */

async function handleThemeChange(nextTheme) {
  const safeTheme = nextTheme === 'light' ? 'light' : 'dark';
  applyTheme(safeTheme);

  const currentSettings = getState().settings;
  if (currentSettings) {
    setState({ settings: { ...currentSettings, theme: safeTheme } });
  }

  if (activeDb) {
    try {
      await saveSetting(activeDb, 'theme', safeTheme);
    } catch (err) {
      showToast(`Could not persist theme: ${err?.message || err}`, 'danger');
    }
  }
}

function bindStaticEvents() {
  document.querySelectorAll('[data-route]').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.route));
  });

  $('themeToggleBtn')?.addEventListener('click', async () => {
    const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    await handleThemeChange(current === 'light' ? 'dark' : 'light');
    if (getState().route === 'settings') renderSettingsView();
  });

  $('prevPeriodBtn')?.addEventListener('click', async () => {
    const { activePeriodKey } = getState();
    if (!activePeriodKey) return;
    await refreshStatsForActivePeriod(shiftPeriodKey(activePeriodKey, -1));
    renderCurrentView();
  });

  $('nextPeriodBtn')?.addEventListener('click', async () => {
    const { activePeriodKey } = getState();
    if (!activePeriodKey) return;
    await refreshStatsForActivePeriod(shiftPeriodKey(activePeriodKey, 1));
    renderCurrentView();
  });

  $('currentPeriodBtn')?.addEventListener('click', async () => {
    const cutoff = getState().settings?.cutoffDay ?? 25;
    await refreshStatsForActivePeriod(getPeriodKeyForDate(getTodayIso(), cutoff));
    renderCurrentView();
  });

  $('profileBtn')?.addEventListener('click', () => {
    openProfileModal().catch((err) => showToast(err?.message || String(err), 'danger'));
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.closeModal;
      if (target === 'confirmModal') {
        resolveConfirm(false);
      } else {
        closeModal(target);
      }
    });
  });

  ['profileModal', 'renameProfileModal', 'confirmModal'].forEach((id) => {
    const backdrop = $(id);
    backdrop?.addEventListener('click', (e) => {
      if (e.target !== backdrop) return;
      if (id === 'confirmModal') resolveConfirm(false);
      else closeModal(id);
    });
  });

  $('confirmCancelBtn')?.addEventListener('click', () => resolveConfirm(false));
  $('confirmOkBtn')?.addEventListener('click', () => resolveConfirm(true));

  $('profileList')?.addEventListener('click', async (e) => {
    const trigger = e.target.closest('[data-profile-action]');
    if (!trigger) return;

    const action = trigger.dataset.profileAction;
    const profileId = trigger.dataset.profileId;
    const { profiles, activeProfile } = getState();
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;

    if (action === 'switch') {
      if (activeProfile && target.id === activeProfile.id) {
        closeModal('profileModal');
        return;
      }
      try {
        await setActiveProfileId(target.id);
        await activateProfile(target);
        closeModal('profileModal');
        showToast(`Switched to "${target.name}".`, 'success');
      } catch (err) {
        showToast(`Could not switch profile: ${err?.message || err}`, 'danger');
      }
      return;
    }

    if (action === 'rename') {
      openRenameProfileModal(target);
      return;
    }

    if (action === 'delete') {
      const ok = await askConfirm({
        title: 'Delete Profile?',
        message: `Permanently delete profile "${target.name}" and all IndexedDB data stored inside it? This cannot be undone.`,
        confirmLabel: 'Delete Profile'
      });
      if (!ok) return;

      try {
        const result = await deleteProfile(target.id);
        const remaining = result.remaining || (await listProfiles());
        const nextActive = result.activeProfile || remaining[0];
        if (nextActive) {
          await activateProfile(nextActive);
        }
        renderProfileList();
        showToast(`Deleted profile "${target.name}".`, 'success');
      } catch (err) {
        showToast(`Could not delete profile: ${err?.message || err}`, 'danger');
      }
    }
  });

  $('createProfileForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('newProfileName');
    const errEl = $('profileFormError');
    if (errEl) errEl.hidden = true;

    const rawName = String(input?.value || '').trim();
    if (!rawName) {
      if (errEl) {
        errEl.textContent = 'Enter a profile name.';
        errEl.hidden = false;
      }
      return;
    }

    try {
      const created = await createProfile(rawName);
      if (input) input.value = '';
      await setActiveProfileId(created.id);
      await activateProfile(created);
      renderProfileList();
      showToast(`Created & switched to "${created.name}".`, 'success');
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || 'Could not create profile.';
        errEl.hidden = false;
      }
    }
  });

  const renameForm = $('renameProfileModal')?.querySelector('form');
  renameForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('renameProfileId')?.value;
    const rawName = String($('renameProfileInput')?.value || '').trim();
    const errEl = $('renameProfileError');
    if (errEl) errEl.hidden = true;

    if (!rawName) {
      if (errEl) {
        errEl.textContent = 'Enter a new profile name.';
        errEl.hidden = false;
      }
      return;
    }

    try {
      const updated = await renameProfile(id, rawName);
      const profiles = await listProfiles();
      const currentActive = getState().activeProfile;
      setState({
        profiles,
        activeProfile: currentActive && currentActive.id === updated.id ? updated : currentActive
      });
      closeModal('renameProfileModal');
      renderProfileList();
      updateChrome();
      if (getState().route === 'settings') renderSettingsView();
      showToast(`Renamed to "${updated.name}".`, 'success');
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || 'Could not rename profile.';
        errEl.hidden = false;
      }
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if ($('confirmModal') && !$('confirmModal').hidden) {
      resolveConfirm(false);
    } else if ($('renameProfileModal') && !$('renameProfileModal').hidden) {
      closeModal('renameProfileModal');
    } else if ($('profileModal') && !$('profileModal').hidden) {
      closeModal('profileModal');
    }
  });
}

/* -------------------------------------------------------------------------- */
/*  Startup                                                                   */
/* -------------------------------------------------------------------------- */

async function init() {
  try {
    bindStaticEvents();
    const { activeProfile } = await initProfiles();
    await activateProfile(activeProfile);
  } catch (err) {
    console.error(err);
    const root = $('viewRoot');
    if (root) {
      root.innerHTML = `
        <div class="card empty-state">
          <h2>Could not start local database</h2>
          <p>${escapeHtml(err?.message || 'Please check DevTools Console and refresh.')}</p>
        </div>
      `;
    }
  }
}

init();
