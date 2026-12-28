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

const $ = (id) => document.getElementById(id);

let activeDb = null;
let confirmResolver = null;

function showToast(message, type = 'info') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3200);
}

function applyTheme(theme) {
  const safeTheme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = safeTheme;

  try {
    localStorage.setItem(THEME_CACHE_KEY, safeTheme);
  } catch (_) {}

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = safeTheme === 'light' ? '#f3f5f8' : '#0b1120';

  $('themeIconMoon').hidden = safeTheme === 'light';
  $('themeIconSun').hidden = safeTheme === 'dark';
}

function askConfirm({ title, message, confirmLabel = 'Confirm' }) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  $('confirmOkBtn').textContent = confirmLabel;
  $('confirmModal').hidden = false;

  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

function finishConfirm(result) {
  $('confirmModal').hidden = true;
  if (confirmResolver) {
    const resolve = confirmResolver;
    confirmResolver = null;
    resolve(result);
  }
}

async function computeDashboardStats(db, periodKey, categories) {
  const [episodes, assignments, payments, activeTranslators, totalTranslators, totalEpisodesAllTime] =
    await Promise.all([
      idbGetAllByIndex(db, 'episodes', 'periodKey', periodKey),
      idbGetAllByIndex(db, 'assignments', 'periodKey', periodKey),
      idbGetAllByIndex(db, 'payrollPayments', 'periodKey', periodKey),
      idbCountByIndex(db, 'translators', 'status', 'active'),
      idbCount(db, 'translators'),
      idbCount(db, 'episodes')
    ]);

  const byCategory = {};
  for (const cat of categories) {
    byCategory[cat.id] = { episodes: 0, lines: 0, salary: 0 };
  }

  for (const ep of episodes) {
    if (!byCategory[ep.categoryId]) {
      byCategory[ep.categoryId] = { episodes: 0, lines: 0, salary: 0 };
    }
    byCategory[ep.categoryId].episodes += 1;
  }

  let totalLines = 0;
  let totalSalary = 0;
  const salaryByTranslator = new Map();

  for (const asg of assignments) {
    const lines = Number(asg.lineCount) || 0;
    const rate = Number(asg.rateSnapshot) || 0;
    const salary = lines * rate;

    totalLines += lines;
    totalSalary += salary;

    if (!byCategory[asg.categoryId]) {
      byCategory[asg.categoryId] = { episodes: 0, lines: 0, salary: 0 };
    }
    byCategory[asg.categoryId].lines += lines;
    byCategory[asg.categoryId].salary += salary;

    salaryByTranslator.set(
      asg.translatorId,
      (salaryByTranslator.get(asg.translatorId) || 0) + salary
    );
  }

  let paidSalary = 0;
  for (const pay of payments) {
    if (pay.status === 'paid') {
      paidSalary += Number(pay.amountPaid ?? salaryByTranslator.get(pay.translatorId) ?? 0);
    }
  }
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

function updateChrome() {
  const { activeProfile, activePeriodKey, settings, route } = getState();
  $('pageTitle').textContent = ROUTE_TITLES[route] || 'Dashboard';

  if (activeProfile) {
    $('activeProfileName').textContent = activeProfile.name;
    $('activeProfileInitial').textContent = activeProfile.name.charAt(0).toUpperCase() || 'P';
  }

  if (activePeriodKey && settings) {
    const bounds = getPeriodBounds(activePeriodKey, settings.cutoffDay);
    $('periodKeyText').textContent = bounds ? bounds.periodKey : activePeriodKey;
    $('currentPeriodBtn').title = bounds
      ? `${bounds.label} — click to jump to today's period`
      : 'Jump to current period';
  }

  document.querySelectorAll('[data-route]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.route === route);
  });
}

function renderDashboardView() {
  const { settings, activePeriodKey, stats } = getState();
  const bounds = getPeriodBounds(activePeriodKey, settings.cutoffDay);
  const maxCatLines = Math.max(
    1,
    ...settings.categories.map((c) => stats.byCategory[c.id]?.lines || 0)
  );

  const categoryCardsHtml = settings.categories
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

  const barsHtml = settings.categories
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

  $('viewRoot').innerHTML = `
    <section class="period-banner" aria-label="Active payroll period">
      <div>
        <div class="period-banner-title">Active Payroll Cycle</div>
        <div class="period-banner-dates">${escapeHtml(bounds ? bounds.label : activePeriodKey)}</div>
      </div>
      <span class="badge badge-accent">Cutoff day: ${settings.cutoffDay}</span>
    </section>

    <section aria-label="Key metrics">
      <div class="kpi-grid">
        <div class="kpi-card">
          <span class="kpi-label">Total Episodes</span>
          <strong class="kpi-value">${formatNumber(stats.totalEpisodes)}</strong>
          <span class="kpi-foot">${formatNumber(stats.totalEpisodesAllTime)} stored all-time</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Total Translated Lines</span>
          <strong class="kpi-value accent">${formatNumber(stats.totalLines)}</strong>
          <span class="kpi-foot">This payroll period</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Active Translators</span>
          <strong class="kpi-value">${formatNumber(stats.activeTranslators)}</strong>
          <span class="kpi-foot">${formatNumber(stats.totalTranslators)} total in roster</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Total Monthly Salary</span>
          <strong class="kpi-value">${formatMMK(stats.totalSalary)}</strong>
          <span class="kpi-foot">All 6 categories combined</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Unpaid Salary</span>
          <strong class="kpi-value warning">${formatMMK(stats.unpaidSalary)}</strong>
          <span class="kpi-foot">Pending payout</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Paid Salary</span>
          <strong class="kpi-value success">${formatMMK(stats.paidSalary)}</strong>
          <span class="kpi-foot">Marked paid</span>
        </div>
      </div>
    </section>

    <section aria-labelledby="categoriesHeading">
      <div class="section-head">
        <div>
          <h2 id="categoriesHeading" class="section-title">Categories</h2>
          <p class="section-sub">Tap a category to filter its episodes. Edit rates anytime in Settings.</p>
        </div>
      </div>
      <div class="category-grid">${categoryCardsHtml}</div>
    </section>

    <section class="card" aria-labelledby="monthlyStatsHeading">
      <div class="section-head">
        <div>
          <h2 id="monthlyStatsHeading" class="section-title">Monthly Statistics</h2>
          <p class="section-sub">Translated lines distributed by category for ${escapeHtml(activePeriodKey)}.</p>
        </div>
        <span class="badge">${formatNumber(stats.totalLines)} lines total</span>
      </div>
      <div class="stats-list">${barsHtml}</div>
    </section>
  `;

  $('viewRoot').querySelectorAll('[data-open-category]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setState({ selectedCategoryId: btn.dataset.openCategory, route: 'episodes' });
      renderCurrentView();
    });
  });
}

function renderPhaseModuleView(route) {
  const { settings, selectedCategoryId, activePeriodKey, stats } = getState();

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
    translators: {
      phase: 'Phase 2',
      title: 'Translator Management',
      desc: 'Database store "translators" with permanent IDs and Discord username indexes is initialized. Full CRUD, search, and Active/Inactive status switching will be added next in Phase 2.',
      bullets: [
        `Current translators stored: ${formatNumber(stats.totalTranslators)} (${formatNumber(stats.activeTranslators)} active)`,
        'Permanent translator ID protects historical records when Discord names change',
        'Supports 1–50+ translators per profile'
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
  }[route];

  let filterBar = '';
  if (route === 'episodes') {
    const allBtn = `
      <button type="button" class="filter-chip ${selectedCategoryId === 'all' ? 'active' : ''}" data-filter-cat="all">
        All Categories (${formatNumber(stats.totalEpisodes)})
      </button>
    `;
    const catBtns = settings.categories
      .map((cat) => {
        const count = stats.byCategory[cat.id]?.episodes || 0;
        return `
          <button
            type="button"
            class="filter-chip ${selectedCategoryId === cat.id ? 'active' : ''}"
            style="--cat-color: ${escapeHtml(cat.color)}"
            data-filter-cat="${escapeHtml(cat.id)}"
          >
            ${escapeHtml(cat.label)} (${formatNumber(count)})
          </button>
        `;
      })
      .join('');
    filterBar = `<div class="filter-chips" aria-label="Category filter">${allBtn}${catBtns}</div>`;
  }

  const activeCat =
    route === 'episodes' && selectedCategoryId !== 'all'
      ? settings.categories.find((c) => c.id === selectedCategoryId)
      : null;

  $('viewRoot').innerHTML = `
    ${filterBar}
    <section class="phase-panel">
      <div>
        <span class="badge badge-accent">${escapeHtml(meta.phase)}</span>
        ${activeCat ? `<span class="badge" style="margin-left: 6px;">Filtered: ${escapeHtml(activeCat.label)} (${formatNumber(activeCat.rate)} MMK/line)</span>` : ''}
      </div>
      <h2>${escapeHtml(meta.title)}</h2>
      <p>${escapeHtml(meta.desc)}</p>
      <ul class="phase-list">
        ${meta.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}
      </ul>
      <div style="margin-top: 8px;">
        <button type="button" class="btn btn-secondary" id="backToDashboardBtn">Back to Dashboard</button>
      </div>
    </section>
  `;

  $('backToDashboardBtn')?.addEventListener('click', () => {
    setState({ route: 'dashboard' });
    renderCurrentView();
  });

  $('viewRoot').querySelectorAll('[data-filter-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setState({ selectedCategoryId: btn.dataset.filterCat });
      renderCurrentView();
    });
  });
}

async function loadStorageInfo() {
  const host = $('storageInfoHost');
  if (!host) return;

  const { activeProfile } = getState();
  const dbName = getProfileDbName(activeProfile.id);

  if (!navigator.storage || typeof navigator.storage.estimate !== 'function') {
    host.innerHTML = `<p class="field-hint">This browser does not report storage quota details. Database: <code>${escapeHtml(dbName)}</code></p>`;
    return;
  }

  try {
    const estimate = await navigator.storage.estimate();
    if (!document.body.contains(host)) return;

    const usage = estimate.usage || 0;
    const quota = estimate.quota || 0;
    const pct = quota > 0 ? Math.min(100, Math.round((usage / quota) * 1000) / 10) : 0;
    const isPersisted =
      typeof navigator.storage.persisted === 'function'
        ? await navigator.storage.persisted()
        : false;
    if (!document.body.contains(host)) return;

    host.innerHTML = `
      <div class="storage-bar-track" aria-hidden="true">
        <div class="storage-bar-fill" style="width: ${pct > 0 ? Math.max(2, pct) : 0}%"></div>
      </div>
      <div class="kv-grid">
        <div class="kv-box">
          <div class="kv-key">Browser Usage</div>
          <div class="kv-val tabular">${escapeHtml(formatBytes(usage))} / ${escapeHtml(formatBytes(quota))}</div>
        </div>
        <div class="kv-box">
          <div class="kv-key">Active IndexedDB</div>
          <div class="kv-val" style="font-family: var(--font-mono); font-size: 0.78rem;">${escapeHtml(dbName)}</div>
        </div>
        <div class="kv-box">
          <div class="kv-key">Persistent Storage</div>
          <div class="kv-val">${isPersisted ? 'Granted' : 'Best-effort (default)'}</div>
        </div>
        <div class="kv-box">
          <div class="kv-key">App Build</div>
          <div class="kv-val">${escapeHtml(APP_VERSION)}</div>
        </div>
      </div>
      ${isPersisted
        ? ''
        : `<div class="form-actions"><button type="button" class="btn btn-secondary btn-sm" id="requestPersistBtn">Request Persistent Storage</button></div>`
      }
    `;

    $('requestPersistBtn')?.addEventListener('click', async () => {
      if (typeof navigator.storage.persist !== 'function') return;
      const granted = await navigator.storage.persist();
      showToast(
        granted
          ? 'Persistent storage granted by browser.'
          : 'Browser kept default storage policy. Use backups regularly.',
        granted ? 'success' : 'warning'
      );
      loadStorageInfo();
    });
  } catch (err) {
    host.innerHTML = `<p class="field-error">Could not inspect storage quota: ${escapeHtml(err.message)}</p>`;
  }
}

function renderSettingsView() {
  const { settings, activeProfile } = getState();
  const sampleBounds = getPeriodBounds(getPeriodKeyForDate(getTodayIso(), settings.cutoffDay), settings.cutoffDay);

  const rateRows = settings.categories
    .map(
      (cat) => `
        <div class="rate-row">
          <div class="stats-cat" style="--cat-color: ${escapeHtml(cat.color)}">
            <span class="cat-dot" aria-hidden="true"></span>
            <span>${escapeHtml(cat.label)}</span>
          </div>
          <div class="rate-input-wrap">
            <input
              type="number"
              class="input tabular"
              min="1"
              step="1"
              inputmode="numeric"
              data-rate-id="${escapeHtml(cat.id)}"
              value="${escapeHtml(cat.rate)}"
            />
            <span class="rate-unit">MMK</span>
          </div>
        </div>
      `
    )
    .join('');

  $('viewRoot').innerHTML = `
    <div class="settings-grid">
      <section class="card">
        <div class="section-head">
          <div>
            <h2 class="section-title">Appearance</h2>
            <p class="section-sub">Saved inside your active profile in IndexedDB.</p>
          </div>
        </div>
        <div class="segment-row">
          <button type="button" class="segment-btn ${settings.theme === 'dark' ? 'active' : ''}" data-set-theme="dark">Dark Theme</button>
          <button type="button" class="segment-btn ${settings.theme === 'light' ? 'active' : ''}" data-set-theme="light">Light Theme</button>
        </div>
      </section>

      <section class="card">
        <div class="section-head">
          <div>
            <h2 class="section-title">Payroll Cutoff Day</h2>
            <p class="section-sub">Default is 25 (25th of previous month through 24th of current month). Use 1 for calendar months.</p>
          </div>
        </div>
        <form id="cutoffForm" novalidate>
          <div class="input-row" style="max-width: 300px;">
            <input type="number" id="cutoffDayInput" class="input tabular" min="1" max="28" step="1" inputmode="numeric" value="${escapeHtml(settings.cutoffDay)}" />
            <button type="submit" class="btn btn-primary">Save</button>
          </div>
          <p class="field-hint">Current cycle preview: <strong>${escapeHtml(sampleBounds.label)}</strong></p>
          <p id="cutoffError" class="field-error" hidden></p>
        </form>
      </section>

      <section class="card">
        <div class="section-head">
          <div>
            <h2 class="section-title">Category Rates (MMK per line)</h2>
            <p class="section-sub">Changes apply to new episodes created after saving. Existing episode snapshots remain unchanged.</p>
          </div>
        </div>
        <form id="ratesForm" novalidate>
          ${rateRows}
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
            <h2 class="section-title">Operator Profile & Local Storage</h2>
            <p class="section-sub">Active profile: <strong>${escapeHtml(activeProfile.name)}</strong></p>
          </div>
          <button type="button" id="settingsManageProfilesBtn" class="btn btn-secondary btn-sm">Manage Profiles</button>
        </div>
        <div id="storageInfoHost"><p class="field-hint">Checking storage usage…</p></div>
        <div class="info-callout">
          <strong>Important:</strong> All data in this app is stored locally on this specific device and browser. Different devices do not automatically sync.
        </div>
      </section>
    </div>
  `;

  $('viewRoot').querySelectorAll('[data-set-theme]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextTheme = btn.dataset.setTheme;
      await saveSetting(activeDb, 'theme', nextTheme);
      applyTheme(nextTheme);
      setState({ settings: { ...getState().settings, theme: nextTheme } });
      renderSettingsView();
      showToast(`Switched to ${nextTheme} theme.`, 'success');
    });
  });

  $('cutoffForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('cutoffError');
    errEl.hidden = true;
    const value = Number($('cutoffDayInput').value);

    if (!isValidCutoffDay(value)) {
      errEl.textContent = 'Enter a whole number between 1 and 28.';
      errEl.hidden = false;
      return;
    }

    await saveSetting(activeDb, 'cutoffDay', value);
    const nextSettings = { ...getState().settings, cutoffDay: value };
    const nextPeriodKey = getPeriodKeyForDate(getTodayIso(), value);
    const stats = await computeDashboardStats(activeDb, nextPeriodKey, nextSettings.categories);
    setState({ settings: nextSettings, activePeriodKey: nextPeriodKey, stats });
    updateChrome();
    renderSettingsView();
    showToast(`Payroll cutoff updated to day ${value}.`, 'success');
  });

  $('ratesForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('ratesError');
    errEl.hidden = true;

    const updatedCategories = getState().settings.categories.map((cat) => {
      const input = $('viewRoot').querySelector(`[data-rate-id="${cat.id}"]`);
      const nextRate = Number(input ? input.value : cat.rate);
      return { ...cat, rate: nextRate };
    });

    if (updatedCategories.some((c) => !Number.isFinite(c.rate) || c.rate <= 0)) {
      errEl.textContent = 'Every category rate must be a positive number.';
      errEl.hidden = false;
      return;
    }

    await saveSetting(activeDb, 'categories', updatedCategories);
    const nextSettings = { ...getState().settings, categories: updatedCategories };
    const stats = await computeDashboardStats(activeDb, getState().activePeriodKey, updatedCategories);
    setState({ settings: nextSettings, stats });
    renderSettingsView();
    showToast('Category rates saved to IndexedDB.', 'success');
  });

  $('resetRatesBtn').addEventListener('click', async () => {
    const ok = await askConfirm({
      title: 'Reset Category Rates?',
      message: 'Restore default MMK rates (J Urgent 22, J Normal 17, Drama/BL/Movie/Other 16)? Existing episode snapshots will not be altered.',
      confirmLabel: 'Reset Rates'
    });
    if (!ok) return;

    const defaults = cloneDefaultCategories();
    await saveSetting(activeDb, 'categories', defaults);
    const nextSettings = { ...getState().settings, categories: defaults };
    const stats = await computeDashboardStats(activeDb, getState().activePeriodKey, defaults);
    setState({ settings: nextSettings, stats });
    renderSettingsView();
    showToast('Default category rates restored.', 'success');
  });

  $('settingsManageProfilesBtn').addEventListener('click', openProfileModal);
  loadStorageInfo();
}

function renderCurrentView() {
  updateChrome();
  const { route } = getState();
  if (route === 'dashboard') {
    renderDashboardView();
  } else if (route === 'settings') {
    renderSettingsView();
  } else {
    renderPhaseModuleView(route);
  }
}

async function activateProfile(profile) {
  activeDb = await openProfileDB(profile.id);
  const settings = await readProfileSettings(activeDb);
  const activePeriodKey = getPeriodKeyForDate(getTodayIso(), settings.cutoffDay);
  const stats = await computeDashboardStats(activeDb, activePeriodKey, settings.categories);
  const profiles = await listProfiles();

  applyTheme(settings.theme);
  setState({
    activeProfile: profile,
    profiles,
    settings,
    activePeriodKey,
    stats,
    selectedCategoryId: 'all'
  });
  renderCurrentView();
}

async function renderProfileModalList() {
  const { activeProfile } = getState();
  const profiles = await listProfiles();
  setState({ profiles });

  const canDelete = profiles.length > 1;
  $('profileList').innerHTML = profiles
    .map((p) => {
      const isActive = p.id === activeProfile.id;
      return `
        <div class="profile-item ${isActive ? 'active' : ''}">
          <div class="profile-item-main">
            <span class="profile-avatar">${escapeHtml(p.name.charAt(0).toUpperCase() || 'P')}</span>
            <div class="profile-item-text">
              <div class="profile-item-name">${escapeHtml(p.name)} ${isActive ? '<span class="badge badge-accent">Active</span>' : ''}</div>
              <div class="profile-item-sub">${escapeHtml(getProfileDbName(p.id))}</div>
            </div>
          </div>
          <div class="profile-item-actions">
            ${isActive ? '' : `<button type="button" class="btn btn-primary btn-sm" data-switch-prof="${escapeHtml(p.id)}">Open</button>`}
            <button type="button" class="btn btn-secondary btn-sm" data-rename-prof="${escapeHtml(p.id)}" data-rename-name="${escapeHtml(p.name)}">Rename</button>
            ${canDelete ? `<button type="button" class="btn btn-danger btn-sm" data-delete-prof="${escapeHtml(p.id)}" data-delete-name="${escapeHtml(p.name)}">Delete</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  $('profileList').querySelectorAll('[data-switch-prof]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = getState().profiles.find((p) => p.id === btn.dataset.switchProf);
      if (!target) return;
      await setActiveProfileId(target.id);
      await activateProfile(target);
      $('profileModal').hidden = true;
      showToast(`Switched to profile "${target.name}".`, 'success');
    });
  });

  $('profileList').querySelectorAll('[data-rename-prof]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('renameProfileId').value = btn.dataset.renameProf;
      $('renameProfileInput').value = btn.dataset.renameName;
      $('renameProfileError').hidden = true;
      $('renameProfileModal').hidden = false;
      setTimeout(() => $('renameProfileInput').focus(), 20);
    });
  });

  $('profileList').querySelectorAll('[data-delete-prof]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const profId = btn.dataset.deleteProf;
      const profName = btn.dataset.deleteName;
      const ok = await askConfirm({
        title: `Delete "${profName}"?`,
        message: `This permanently deletes the local IndexedDB database (${getProfileDbName(profId)}) and all records inside it on this device. This cannot be undone.`,
        confirmLabel: 'Delete Profile'
      });
      if (!ok) return;

      try {
        const result = await deleteProfile(profId);
        if (getState().activeProfile.id === profId) {
          await activateProfile(result.activeProfile);
        }
        await renderProfileModalList();
        showToast(`Deleted profile "${profName}".`, 'warning');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

async function openProfileModal() {
  $('profileFormError').hidden = true;
  $('newProfileName').value = '';
  await renderProfileModalList();
  $('profileModal').hidden = false;
}

async function changePeriod(nextKey) {
  const { settings } = getState();
  const stats = await computeDashboardStats(activeDb, nextKey, settings.categories);
  setState({ activePeriodKey: nextKey, stats });
  renderCurrentView();
}

function bindStaticEvents() {
  document.querySelectorAll('[data-route]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setState({ route: btn.dataset.route });
      renderCurrentView();
    });
  });

  $('prevPeriodBtn').addEventListener('click', () => {
    changePeriod(shiftPeriodKey(getState().activePeriodKey, -1));
  });

  $('nextPeriodBtn').addEventListener('click', () => {
    changePeriod(shiftPeriodKey(getState().activePeriodKey, 1));
  });

  $('currentPeriodBtn').addEventListener('click', () => {
    const todayPeriod = getPeriodKeyForDate(getTodayIso(), getState().settings.cutoffDay);
    if (todayPeriod !== getState().activePeriodKey) {
      changePeriod(todayPeriod);
      showToast(`Jumped to current cycle (${todayPeriod}).`, 'info');
    }
  });

  $('profileBtn').addEventListener('click', openProfileModal);

  $('themeToggleBtn').addEventListener('click', async () => {
    const nextTheme = getState().settings.theme === 'dark' ? 'light' : 'dark';
    await saveSetting(activeDb, 'theme', nextTheme);
    applyTheme(nextTheme);
    setState({ settings: { ...getState().settings, theme: nextTheme } });
    if (getState().route === 'settings') renderSettingsView();
  });

  $('createProfileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('profileFormError');
    errEl.hidden = true;

    try {
      const created = await createProfile($('newProfileName').value);
      $('newProfileName').value = '';
      await setActiveProfileId(created.id);
      await activateProfile(created);
      await renderProfileModalList();
      showToast(`Created and opened "${created.name}".`, 'success');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });

  $('renameProfileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('renameProfileError');
    errEl.hidden = true;

    try {
      const updated = await renameProfile($('renameProfileId').value, $('renameProfileInput').value);
      if (getState().activeProfile.id === updated.id) {
        setState({ activeProfile: updated });
        updateChrome();
        if (getState().route === 'settings') renderSettingsView();
      }
      $('renameProfileModal').hidden = true;
      await renderProfileModalList();
      showToast(`Profile renamed to "${updated.name}".`, 'success');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(btn.dataset.closeModal).hidden = true;
    });
  });

  $('confirmCancelBtn').addEventListener('click', () => finishConfirm(false));
  $('confirmOkBtn').addEventListener('click', () => finishConfirm(true));

  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target !== backdrop) return;
      if (backdrop.id === 'confirmModal') {
        finishConfirm(false);
      } else {
        backdrop.hidden = true;
      }
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('confirmModal').hidden) {
      finishConfirm(false);
      return;
    }
    ['renameProfileModal', 'profileModal'].forEach((id) => {
      $(id).hidden = true;
    });
  });
}

async function init() {
  try {
    bindStaticEvents();
    const { activeProfile } = await initProfiles();
    await activateProfile(activeProfile);
  } catch (err) {
    console.error(err);
    $('viewRoot').innerHTML = `
      <section class="phase-panel" style="border-color: var(--danger);">
        <h2>Could not start local database</h2>
        <p>${escapeHtml(err.message || 'Unknown IndexedDB error.')}</p>
        <p class="field-hint">Make sure you opened this app over <code>http://</code> or <code>https://</code> (not <code>file://</code>) and that private browsing has not blocked IndexedDB.</p>
      </section>
    `;
  }
}

init();