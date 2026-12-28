import {
  idbDelete,
  idbGetAll,
  idbPut
} from '../db.js';
import {
  escapeHtml,
  formatNumber,
  generateId
} from '../utils.js';

const MONTHS_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

// Keep filter/search/sort sticky while navigating away and back during a session
const uiState = {
  search: '',
  statusFilter: 'all', // 'all' | 'active' | 'inactive'
  sortBy: 'name_asc'   // 'name_asc' | 'discord_asc' | 'newest' | 'status'
};

let activeEscHandler = null;

function normalizeSpaces(raw) {
  return String(raw || '').trim().replace(/\s{2,}/g, ' ');
}

function normalizeDiscordDisplay(raw) {
  return normalizeSpaces(raw).replace(/^@+/, '');
}

function normalizeDiscordLower(raw) {
  return normalizeDiscordDisplay(raw).toLowerCase();
}

function formatShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]} ${d.getFullYear()}`;
}

function getInitials(name, fallback = 'T') {
  const clean = normalizeSpaces(name) || normalizeDiscordDisplay(fallback);
  if (!clean) return 'T';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (Array.from(parts[0])[0] + Array.from(parts[1])[0]).toUpperCase();
  }
  return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
}

function shortId(id) {
  const str = String(id || '');
  return str.length <= 12 ? str : `${str.slice(0, 11)}…`;
}

function copyText(text, toast) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).then(
      () => toast(`Copied ${text}`, 'success'),
      () => fallbackCopy(text, toast)
    );
    return;
  }
  fallbackCopy(text, toast);
}

function fallbackCopy(text, toast) {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    document.body.removeChild(area);
    toast(`Copied ${text}`, 'success');
  } catch (_) {
    toast('Could not copy automatically.', 'warning');
  }
}

function removeEscListener() {
  if (activeEscHandler) {
    document.removeEventListener('keydown', activeEscHandler);
    activeEscHandler = null;
  }
}

function ensureModalHost(id) {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'modal-backdrop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.hidden = true;
    document.body.appendChild(el);
  }
  return el;
}

function closeModal(el) {
  if (!el) return;
  el.hidden = true;
  el.innerHTML = '';
  removeEscListener();
}

function bindModalDismiss(el) {
  removeEscListener();
  activeEscHandler = (e) => {
    if (e.key === 'Escape' && !el.hidden) closeModal(el);
  };
  document.addEventListener('keydown', activeEscHandler);
  el.onclick = (e) => {
    if (e.target === el) closeModal(el);
  };
}

/**
 * Load all translators plus assignment counts (total & current period)
 * in just two fast IndexedDB reads.
 */
async function loadTranslatorData(db, activePeriodKey) {
  const [translators, assignments] = await Promise.all([
    idbGetAll(db, 'translators'),
    idbGetAll(db, 'assignments')
  ]);

  const totalAssignments = new Map();
  const periodAssignments = new Map();

  for (const a of assignments) {
    if (!a || !a.translatorId) continue;
    totalAssignments.set(a.translatorId, (totalAssignments.get(a.translatorId) || 0) + 1);
    if (activePeriodKey && a.periodKey === activePeriodKey) {
      periodAssignments.set(a.translatorId, (periodAssignments.get(a.translatorId) || 0) + 1);
    }
  }

  return { translators, totalAssignments, periodAssignments };
}

function filterAndSortTranslators(list) {
  const q = uiState.search.trim().toLowerCase().replace(/^@+/, '');

  const filtered = list.filter((tr) => {
    if (uiState.statusFilter !== 'all' && tr.status !== uiState.statusFilter) {
      return false;
    }
    if (!q) return true;
    const historyMatch = Array.isArray(tr.discordHistory) &&
      tr.discordHistory.some((h) => String(h.username || '').toLowerCase().includes(q));

    return (
      String(tr.realName || '').toLowerCase().includes(q) ||
      String(tr.discordUsername || '').toLowerCase().includes(q) ||
      String(tr.paymentInfo || '').toLowerCase().includes(q) ||
      String(tr.notes || '').toLowerCase().includes(q) ||
      String(tr.id || '').toLowerCase().includes(q) ||
      historyMatch
    );
  });

  filtered.sort((a, b) => {
    if (uiState.sortBy === 'discord_asc') {
      return String(a.discordLower || '').localeCompare(String(b.discordLower || ''));
    }
    if (uiState.sortBy === 'newest') {
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    }
    if (uiState.sortBy === 'status') {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
      return String(a.realName || '').localeCompare(String(b.realName || ''));
    }
    return String(a.realName || '').localeCompare(String(b.realName || ''));
  });

  return filtered;
}

/**
 * Create a new translator record with a permanent ID.
 */
export async function createTranslatorRecord(db, payload) {
  const realName = normalizeSpaces(payload.realName);
  const discordUsername = normalizeDiscordDisplay(payload.discordUsername);
  const discordLower = normalizeDiscordLower(payload.discordUsername);
  const status = payload.status === 'inactive' ? 'inactive' : 'active';
  const paymentInfo = normalizeSpaces(payload.paymentInfo || '');
  const notes = String(payload.notes || '').trim();
  const now = new Date().toISOString();

  const record = {
    id: generateId('tr'),
    realName,
    discordUsername,
    discordLower,
    status,
    discordHistory: [],
    paymentInfo,
    notes,
    createdAt: now,
    updatedAt: now
  };

  await idbPut(db, 'translators', record);
  return record;
}

/**
 * Update an existing translator while preserving its permanent ID
 * and recording any changed Discord username in discordHistory.
 */
export async function updateTranslatorRecord(db, existing, payload) {
  const realName = normalizeSpaces(payload.realName);
  const nextDiscordDisplay = normalizeDiscordDisplay(payload.discordUsername);
  const nextDiscordLower = normalizeDiscordLower(payload.discordUsername);
  const status = payload.status === 'inactive' ? 'inactive' : 'active';
  const paymentInfo = normalizeSpaces(payload.paymentInfo || '');
  const notes = String(payload.notes || '').trim();
  const now = new Date().toISOString();

  const discordHistory = Array.isArray(existing.discordHistory)
    ? [...existing.discordHistory]
    : [];

  let historyAdded = false;
  if (existing.discordLower && existing.discordLower !== nextDiscordLower) {
    discordHistory.push({
      username: existing.discordUsername,
      changedAt: now
    });
    historyAdded = true;
  }

  const updated = {
    ...existing,
    realName,
    discordUsername: nextDiscordDisplay,
    discordLower: nextDiscordLower,
    status,
    discordHistory,
    paymentInfo,
    notes,
    updatedAt: now
  };

  await idbPut(db, 'translators', updated);
  return { record: updated, historyAdded };
}

function openTranslatorFormModal({ existing, allTranslators, db, toast, onSaved }) {
  const isEdit = Boolean(existing);
  const modalBackdrop = ensureModalHost('translatorModal');

  const historyItems = isEdit && Array.isArray(existing.discordHistory)
    ? [...existing.discordHistory].reverse()
    : [];

  const historyHtml = historyItems.length > 0
    ? `
      <div class="tr-history-box">
        <div class="tr-history-title">Previous Discord Handles (${historyItems.length})</div>
        <ul class="tr-history-list">
          ${historyItems.map((h) => `
            <li>
              <span class="tr-mono">@${escapeHtml(h.username)}</span>
              <span class="tr-muted-sm">saved ${escapeHtml(formatShortDate(h.changedAt))}</span>
            </li>
          `).join('')}
        </ul>
      </div>
    `
    : '';

  modalBackdrop.innerHTML = `
    <div class="modal" role="document">
      <div class="modal-head">
        <div>
          <h3>${isEdit ? 'Edit Translator' : 'Add Translator'}</h3>
          ${isEdit ? `<div class="tr-muted-sm tr-mono">ID: ${escapeHtml(existing.id)}</div>` : ''}
        </div>
        <button type="button" class="btn btn-secondary tr-icon-btn" data-action="close" aria-label="Close modal">✕</button>
      </div>
      <form id="translatorForm" novalidate>
        <div class="modal-body tr-form-stack">
          <div>
            <label class="field-label" for="trRealName">Real Name / Display Name *</label>
            <input
              id="trRealName"
              class="input"
              type="text"
              maxlength="80"
              placeholder="e.g., Ko Min / Aye Chan"
              value="${isEdit ? escapeHtml(existing.realName) : ''}"
              required
            />
            <div class="field-error" id="trRealNameErr" hidden></div>
          </div>

          <div>
            <label class="field-label" for="trDiscord">Discord Username *</label>
            <input
              id="trDiscord"
              class="input tr-mono"
              type="text"
              maxlength="64"
              placeholder="e.g., alice_sub (leading @ optional)"
              value="${isEdit ? escapeHtml(existing.discordUsername) : ''}"
              required
            />
            <div class="field-hint">
              ${isEdit
                ? 'Changing this keeps the same permanent Translator ID and saves the old handle to history.'
                : 'Used for matching & Discord line distribution tags in Phase 3.'}
            </div>
            <div class="field-error" id="trDiscordErr" hidden></div>
            ${historyHtml}
          </div>

          <div>
            <label class="field-label" for="trStatus">Status</label>
            <select id="trStatus" class="input">
              <option value="active" ${(!isEdit || existing.status === 'active') ? 'selected' : ''}>Active (available for new episodes)</option>
              <option value="inactive" ${(isEdit && existing.status === 'inactive') ? 'selected' : ''}>Inactive (hidden from new splits, history kept)</option>
            </select>
          </div>

          <div>
            <label class="field-label" for="trPayment">Payment Info (Optional)</label>
            <input
              id="trPayment"
              class="input"
              type="text"
              maxlength="120"
              placeholder="e.g., KBZPay 09xxxxxxxxx / WavePay / Bank"
              value="${isEdit ? escapeHtml(existing.paymentInfo || '') : ''}"
            />
          </div>

          <div>
            <label class="field-label" for="trNotes">Notes (Optional)</label>
            <textarea
              id="trNotes"
              class="input tr-textarea"
              rows="2"
              maxlength="300"
              placeholder="e.g., J Urgent specialist, prefers late-night drops"
            >${isEdit ? escapeHtml(existing.notes || '') : ''}</textarea>
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-secondary" data-action="close">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Add Translator'}</button>
        </div>
      </form>
    </div>
  `;

  modalBackdrop.hidden = false;
  bindModalDismiss(modalBackdrop);

  modalBackdrop.querySelectorAll('[data-action="close"]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(modalBackdrop));
  });

  const nameInput = modalBackdrop.querySelector('#trRealName');
  const discordInput = modalBackdrop.querySelector('#trDiscord');
  const nameErr = modalBackdrop.querySelector('#trRealNameErr');
  const discordErr = modalBackdrop.querySelector('#trDiscordErr');

  setTimeout(() => nameInput.focus(), 40);

  modalBackdrop.querySelector('#translatorForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    nameErr.hidden = true;
    discordErr.hidden = true;

    const realName = normalizeSpaces(nameInput.value);
    const discordUsername = normalizeDiscordDisplay(discordInput.value);
    const discordLower = normalizeDiscordLower(discordInput.value);
    const status = modalBackdrop.querySelector('#trStatus').value;
    const paymentInfo = modalBackdrop.querySelector('#trPayment').value;
    const notes = modalBackdrop.querySelector('#trNotes').value;

    let hasError = false;
    if (!realName) {
      nameErr.textContent = 'Enter a display name.';
      nameErr.hidden = false;
      hasError = true;
    }

    if (!discordUsername) {
      discordErr.textContent = 'Enter a Discord username.';
      discordErr.hidden = false;
      hasError = true;
    } else {
      const duplicate = allTranslators.find(
        (tr) => tr.discordLower === discordLower && (!isEdit || tr.id !== existing.id)
      );
      if (duplicate) {
        const statusText = duplicate.status === 'inactive' ? ' (Inactive — reactivate instead)' : '';
        discordErr.textContent = `@${duplicate.discordUsername} already belongs to "${duplicate.realName}"${statusText}.`;
        discordErr.hidden = false;
        hasError = true;
      }
    }

    if (hasError) return;

    try {
      if (isEdit) {
        const { historyAdded } = await updateTranslatorRecord(db, existing, {
          realName,
          discordUsername,
          status,
          paymentInfo,
          notes
        });
        toast(
          historyAdded
            ? `Updated ${realName} (old Discord handle saved to history)`
            : `Updated ${realName}`,
          'success'
        );
      } else {
        await createTranslatorRecord(db, {
          realName,
          discordUsername,
          status,
          paymentInfo,
          notes
        });
        toast(`Added ${realName} (@${discordUsername})`, 'success');
      }

      closeModal(modalBackdrop);
      await onSaved();
    } catch (err) {
      toast(`Could not save translator: ${err?.message || err}`, 'danger');
    }
  });
}

function openBulkAddModal({ allTranslators, db, toast, onSaved }) {
  const modalBackdrop = ensureModalHost('translatorBulkModal');

  modalBackdrop.innerHTML = `
    <div class="modal" role="document">
      <div class="modal-head">
        <h3>Bulk Add Translators</h3>
        <button type="button" class="btn btn-secondary tr-icon-btn" data-action="close" aria-label="Close modal">✕</button>
      </div>
      <form id="translatorBulkForm" novalidate>
        <div class="modal-body tr-form-stack">
          <div>
            <label class="field-label" for="trBulkInput">Paste one translator per line</label>
            <textarea
              id="trBulkInput"
              class="input tr-textarea tr-mono"
              rows="8"
              placeholder="Aye Chan | @ayechan_sub | KBZPay 0912345678
Ko Min, @komin_tl
@su_myat"
            ></textarea>
            <div class="field-hint">
              Formats supported: <code>Name | @discord | Payment</code>, <code>Name, @discord</code>, or just <code>@discord</code>. Duplicates are skipped automatically.
            </div>
            <div class="field-error" id="trBulkErr" hidden></div>
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-secondary" data-action="close">Cancel</button>
          <button type="submit" class="btn btn-primary">Import Translators</button>
        </div>
      </form>
    </div>
  `;

  modalBackdrop.hidden = false;
  bindModalDismiss(modalBackdrop);

  modalBackdrop.querySelectorAll('[data-action="close"]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(modalBackdrop));
  });

  const textarea = modalBackdrop.querySelector('#trBulkInput');
  const errEl = modalBackdrop.querySelector('#trBulkErr');
  setTimeout(() => textarea.focus(), 40);

  modalBackdrop.querySelector('#translatorBulkForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;

    const lines = textarea.value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));

    if (lines.length === 0) {
      errEl.textContent = 'Paste at least one translator line.';
      errEl.hidden = false;
      return;
    }

    const seenHandles = new Set(allTranslators.map((tr) => tr.discordLower));
    let added = 0;
    let skipped = 0;

    try {
      for (const line of lines) {
        const parts = line.includes('|')
          ? line.split('|').map((p) => p.trim())
          : line.split(',').map((p) => p.trim());

        let realName = '';
        let discordRaw = '';
        let paymentInfo = '';

        if (parts.length === 1) {
          discordRaw = parts[0];
          realName = normalizeDiscordDisplay(parts[0]);
        } else {
          realName = normalizeSpaces(parts[0]);
          discordRaw = parts[1] || '';
          paymentInfo = parts.slice(2).join(' | ').trim();
          if (!realName && discordRaw) realName = normalizeDiscordDisplay(discordRaw);
        }

        const discordUsername = normalizeDiscordDisplay(discordRaw);
        const discordLower = normalizeDiscordLower(discordRaw);

        if (!discordUsername || !realName || seenHandles.has(discordLower)) {
          skipped += 1;
          continue;
        }

        await createTranslatorRecord(db, {
          realName,
          discordUsername,
          status: 'active',
          paymentInfo,
          notes: ''
        });
        seenHandles.add(discordLower);
        added += 1;
      }

      if (added === 0) {
        toast(`No new translators added (${skipped} skipped/duplicate).`, 'warning');
      } else {
        const skipNote = skipped > 0 ? ` (${skipped} skipped)` : '';
        toast(`Added ${added} translator${added === 1 ? '' : 's'}${skipNote}.`, 'success');
      }

      closeModal(modalBackdrop);
      await onSaved();
    } catch (err) {
      toast(`Bulk import failed: ${err?.message || err}`, 'danger');
    }
  });
}

function buildRowsHtml(filtered, totalAssignments, periodAssignments, activePeriodKey) {
  const desktopRows = filtered.map((tr) => {
    const isActive = tr.status === 'active';
    const totalCount = totalAssignments.get(tr.id) || 0;
    const periodCount = periodAssignments.get(tr.id) || 0;
    const histCount = Array.isArray(tr.discordHistory) ? tr.discordHistory.length : 0;

    return `
      <tr>
        <td>
          <div class="tr-name-cell">
            <span class="tr-avatar ${isActive ? '' : 'is-inactive'}" aria-hidden="true">
              ${escapeHtml(getInitials(tr.realName, tr.discordUsername))}
            </span>
            <div class="tr-name-meta">
              <div class="tr-real-name">${escapeHtml(tr.realName)}</div>
              <div class="tr-muted-sm tr-mono" title="${escapeHtml(tr.id)}">${escapeHtml(shortId(tr.id))}</div>
            </div>
          </div>
        </td>
        <td>
          <div class="tr-discord-cell">
            <button
              type="button"
              class="tr-discord-btn"
              data-action="copy"
              data-handle="@${escapeHtml(tr.discordUsername)}"
              title="Click to copy @${escapeHtml(tr.discordUsername)}"
            >@${escapeHtml(tr.discordUsername)}</button>
            ${histCount > 0 ? `<span class="badge" title="Renamed ${histCount} time${histCount === 1 ? '' : 's'} — open Edit to view old handles">${histCount} old</span>` : ''}
          </div>
        </td>
        <td>
          <span class="badge ${isActive ? 'tr-status-active' : 'tr-status-inactive'}">
            ${isActive ? 'Active' : 'Inactive'}
          </span>
        </td>
        <td class="tr-payment-cell">
          ${tr.paymentInfo ? escapeHtml(tr.paymentInfo) : '<span class="tr-muted-sm">—</span>'}
          ${tr.notes ? `<div class="tr-muted-sm tr-note-clamp">${escapeHtml(tr.notes)}</div>` : ''}
        </td>
        <td class="tr-count-cell">
          <div class="tr-mono">${formatNumber(periodCount)} <span class="tr-muted-sm">(${escapeHtml(activePeriodKey || 'cycle')})</span></div>
          <div class="tr-muted-sm">${formatNumber(totalCount)} total</div>
        </td>
        <td>
          <div class="tr-actions">
            <button type="button" class="btn btn-secondary tr-btn-sm" data-action="edit" data-id="${escapeHtml(tr.id)}">Edit</button>
            <button type="button" class="btn btn-secondary tr-btn-sm" data-action="toggle" data-id="${escapeHtml(tr.id)}">
              ${isActive ? 'Deactivate' : 'Activate'}
            </button>
            <button type="button" class="btn btn-danger tr-btn-sm" data-action="delete" data-id="${escapeHtml(tr.id)}" title="Delete translator">Delete</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  const mobileCards = filtered.map((tr) => {
    const isActive = tr.status === 'active';
    const totalCount = totalAssignments.get(tr.id) || 0;
    const periodCount = periodAssignments.get(tr.id) || 0;
    const histCount = Array.isArray(tr.discordHistory) ? tr.discordHistory.length : 0;

    return `
      <div class="card tr-mobile-card">
        <div class="tr-mobile-top">
          <div class="tr-name-cell">
            <span class="tr-avatar ${isActive ? '' : 'is-inactive'}" aria-hidden="true">
              ${escapeHtml(getInitials(tr.realName, tr.discordUsername))}
            </span>
            <div class="tr-name-meta">
              <div class="tr-real-name">${escapeHtml(tr.realName)}</div>
              <button
                type="button"
                class="tr-discord-btn"
                data-action="copy"
                data-handle="@${escapeHtml(tr.discordUsername)}"
              >@${escapeHtml(tr.discordUsername)}</button>
            </div>
          </div>
          <span class="badge ${isActive ? 'tr-status-active' : 'tr-status-inactive'}">
            ${isActive ? 'Active' : 'Inactive'}
          </span>
        </div>

        <div class="tr-mobile-details">
          <div><span class="tr-muted-sm">ID:</span> <span class="tr-mono tr-muted-sm">${escapeHtml(shortId(tr.id))}</span></div>
          <div><span class="tr-muted-sm">Assignments:</span> <span class="tr-mono">${formatNumber(periodCount)}</span> cycle • <span class="tr-mono">${formatNumber(totalCount)}</span> total</div>
          ${tr.paymentInfo ? `<div><span class="tr-muted-sm">Payment:</span> ${escapeHtml(tr.paymentInfo)}</div>` : ''}
          ${tr.notes ? `<div class="tr-muted-sm">${escapeHtml(tr.notes)}</div>` : ''}
          ${histCount > 0 ? `<div class="tr-muted-sm">${histCount} previous Discord handle${histCount === 1 ? '' : 's'} saved (tap Edit to view)</div>` : ''}
        </div>

        <div class="tr-actions tr-mobile-actions">
          <button type="button" class="btn btn-secondary tr-btn-sm" data-action="edit" data-id="${escapeHtml(tr.id)}">Edit</button>
          <button type="button" class="btn btn-secondary tr-btn-sm" data-action="toggle" data-id="${escapeHtml(tr.id)}">
            ${isActive ? 'Deactivate' : 'Activate'}
          </button>
          <button type="button" class="btn btn-danger tr-btn-sm" data-action="delete" data-id="${escapeHtml(tr.id)}">Delete</button>
        </div>
      </div>
    `;
  }).join('');

  return { desktopRows, mobileCards };
}

/**
 * Main Phase 2 entry point called by app.js when route === 'translators'.
 */
export async function renderTranslatorsView({
  container,
  db,
  activePeriodKey,
  toast = () => {},
  confirm = ({ message }) => Promise.resolve(window.confirm(message)),
  onDataChange = async () => {}
}) {
  if (!container) return;

  const data = await loadTranslatorData(db, activePeriodKey);
  const { translators, totalAssignments, periodAssignments } = data;

  const totalCount = translators.length;
  const activeCount = translators.filter((t) => t.status === 'active').length;
  const inactiveCount = totalCount - activeCount;

  const refresh = async () => {
    await onDataChange();
    await renderTranslatorsView({
      container,
      db,
      activePeriodKey,
      toast,
      confirm,
      onDataChange
    });
  };

  container.innerHTML = `
    <section class="tr-view">
      <div class="tr-summary-strip">
        <div class="card tr-stat-card">
          <div class="tr-stat-label">Total Roster</div>
          <div class="tr-stat-value">${formatNumber(totalCount)}</div>
        </div>
        <div class="card tr-stat-card">
          <div class="tr-stat-label">Active</div>
          <div class="tr-stat-value tr-text-success">${formatNumber(activeCount)}</div>
        </div>
        <div class="card tr-stat-card">
          <div class="tr-stat-label">Inactive</div>
          <div class="tr-stat-value tr-text-muted">${formatNumber(inactiveCount)}</div>
        </div>
      </div>

      <div class="card tr-toolbar-card">
        <div class="tr-toolbar">
          <input
            id="trSearchInput"
            class="input tr-search"
            type="search"
            placeholder="Search name, @discord, old handle, payment..."
            value="${escapeHtml(uiState.search)}"
            aria-label="Search translators"
          />
          <select id="trSortSelect" class="input tr-sort" aria-label="Sort translators">
            <option value="name_asc" ${uiState.sortBy === 'name_asc' ? 'selected' : ''}>Sort: Name (A–Z)</option>
            <option value="discord_asc" ${uiState.sortBy === 'discord_asc' ? 'selected' : ''}>Sort: Discord (A–Z)</option>
            <option value="status" ${uiState.sortBy === 'status' ? 'selected' : ''}>Sort: Active first</option>
            <option value="newest" ${uiState.sortBy === 'newest' ? 'selected' : ''}>Sort: Newest first</option>
          </select>
          <div class="tr-toolbar-btns">
            <button type="button" class="btn btn-secondary" id="trBulkAddBtn">Bulk Add</button>
            <button type="button" class="btn btn-primary" id="trAddBtn">+ Add Translator</button>
          </div>
        </div>

        <div class="tr-filter-row" role="tablist" aria-label="Filter by status">
          <button type="button" class="tr-pill ${uiState.statusFilter === 'all' ? 'is-active' : ''}" data-filter="all">
            All (${formatNumber(totalCount)})
          </button>
          <button type="button" class="tr-pill ${uiState.statusFilter === 'active' ? 'is-active' : ''}" data-filter="active">
            Active (${formatNumber(activeCount)})
          </button>
          <button type="button" class="tr-pill ${uiState.statusFilter === 'inactive' ? 'is-active' : ''}" data-filter="inactive">
            Inactive (${formatNumber(inactiveCount)})
          </button>
        </div>
      </div>

      <div id="trListRegion"></div>
    </section>
  `;

  const listRegion = container.querySelector('#trListRegion');

  const paintList = () => {
    const filtered = filterAndSortTranslators(translators);

    if (translators.length === 0) {
      listRegion.innerHTML = `
        <div class="card empty-state">
          <h3>No translators yet</h3>
          <p>Add your translation team members here. Each translator receives a permanent ID so renaming their Discord username later never breaks payroll history.</p>
          <div class="tr-empty-actions">
            <button type="button" class="btn btn-primary" data-empty="add">+ Add First Translator</button>
            <button type="button" class="btn btn-secondary" data-empty="bulk">Bulk Paste Team</button>
          </div>
        </div>
      `;
      listRegion.querySelector('[data-empty="add"]')?.addEventListener('click', () => {
        openTranslatorFormModal({ existing: null, allTranslators: translators, db, toast, onSaved: refresh });
      });
      listRegion.querySelector('[data-empty="bulk"]')?.addEventListener('click', () => {
        openBulkAddModal({ allTranslators: translators, db, toast, onSaved: refresh });
      });
      return;
    }

    if (filtered.length === 0) {
      listRegion.innerHTML = `
        <div class="card empty-state">
          <h3>No matching translators</h3>
          <p>Try clearing your search or switching the status filter.</p>
          <button type="button" class="btn btn-secondary" id="trClearFiltersBtn">Clear Filters</button>
        </div>
      `;
      listRegion.querySelector('#trClearFiltersBtn')?.addEventListener('click', () => {
        uiState.search = '';
        uiState.statusFilter = 'all';
        container.querySelector('#trSearchInput').value = '';
        container.querySelectorAll('.tr-pill').forEach((p) => {
          p.classList.toggle('is-active', p.dataset.filter === 'all');
        });
        paintList();
      });
      return;
    }

    const { desktopRows, mobileCards } = buildRowsHtml(
      filtered,
      totalAssignments,
      periodAssignments,
      activePeriodKey
    );

    listRegion.innerHTML = `
      <div class="card tr-table-wrap">
        <table class="records-table tr-table">
          <thead>
            <tr>
              <th>Translator</th>
              <th>Discord Handle</th>
              <th>Status</th>
              <th>Payment / Notes</th>
              <th>Assignments</th>
              <th style="text-align:right;">Actions</th>
            </tr>
          </thead>
          <tbody>${desktopRows}</tbody>
        </table>
      </div>
      <div class="tr-mobile-list">${mobileCards}</div>
    `;

    // Delegated row/card actions
    listRegion.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.action;

        if (action === 'copy') {
          copyText(btn.dataset.handle, toast);
          return;
        }

        const tr = translators.find((t) => t.id === btn.dataset.id);
        if (!tr) return;

        if (action === 'edit') {
          openTranslatorFormModal({
            existing: tr,
            allTranslators: translators,
            db,
            toast,
            onSaved: refresh
          });
          return;
        }

        if (action === 'toggle') {
          const nextStatus = tr.status === 'active' ? 'inactive' : 'active';
          try {
            await updateTranslatorRecord(db, tr, {
              realName: tr.realName,
              discordUsername: tr.discordUsername,
              status: nextStatus,
              paymentInfo: tr.paymentInfo || '',
              notes: tr.notes || ''
            });
            toast(
              nextStatus === 'active'
                ? `${tr.realName} is now Active`
                : `${tr.realName} marked Inactive (history preserved)`,
              'success'
            );
            await refresh();
          } catch (err) {
            toast(`Status update failed: ${err?.message || err}`, 'danger');
          }
          return;
        }

        if (action === 'delete') {
          const assignedCount = totalAssignments.get(tr.id) || 0;
          if (assignedCount > 0) {
            const deactivateInstead = await confirm({
              title: 'Cannot Delete Assigned Translator',
              message: `${tr.realName} has ${formatNumber(assignedCount)} saved assignment(s). Deleting would break historical payroll records. Set them to Inactive instead?`,
              confirmLabel: 'Set Inactive'
            });
            if (deactivateInstead && tr.status !== 'inactive') {
              await updateTranslatorRecord(db, tr, {
                realName: tr.realName,
                discordUsername: tr.discordUsername,
                status: 'inactive',
                paymentInfo: tr.paymentInfo || '',
                notes: tr.notes || ''
              });
              toast(`${tr.realName} marked Inactive.`, 'success');
              await refresh();
            }
            return;
          }

          const ok = await confirm({
            title: 'Delete Translator?',
            message: `Permanently delete ${tr.realName} (@${tr.discordUsername})? They have no saved assignments, so past payroll is unaffected.`,
            confirmLabel: 'Delete'
          });
          if (!ok) return;

          try {
            await idbDelete(db, 'translators', tr.id);
            toast(`Deleted ${tr.realName}`, 'success');
            await refresh();
          } catch (err) {
            toast(`Delete failed: ${err?.message || err}`, 'danger');
          }
        }
      });
    });
  };

  // Wire toolbar controls
  const searchInput = container.querySelector('#trSearchInput');
  searchInput.addEventListener('input', () => {
    uiState.search = searchInput.value;
    paintList();
  });

  const sortSelect = container.querySelector('#trSortSelect');
  sortSelect.addEventListener('change', () => {
    uiState.sortBy = sortSelect.value;
    paintList();
  });

  container.querySelectorAll('.tr-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      uiState.statusFilter = pill.dataset.filter;
      container.querySelectorAll('.tr-pill').forEach((p) => {
        p.classList.toggle('is-active', p === pill);
      });
      paintList();
    });
  });

  container.querySelector('#trAddBtn').addEventListener('click', () => {
    openTranslatorFormModal({
      existing: null,
      allTranslators: translators,
      db,
      toast,
      onSaved: refresh
    });
  });

  container.querySelector('#trBulkAddBtn').addEventListener('click', () => {
    openBulkAddModal({
      allTranslators: translators,
      db,
      toast,
      onSaved: refresh
    });
  });

  paintList();
}
