const MONTHS_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

const NUMBER_FMT = new Intl.NumberFormat('en-US');

export function generateId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatNumber(value) {
  const num = Number(value) || 0;
  return NUMBER_FMT.format(num);
}

export function formatMMK(value) {
  return `${formatNumber(value)} MMK`;
}

export function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function isValidCutoffDay(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 && num <= 28;
}

export function pad2(num) {
  return String(num).padStart(2, '0');
}

export function getTodayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function parseIsoDate(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

export function getPeriodKeyForDate(isoDate, cutoffDay = 25) {
  const parsed = parseIsoDate(isoDate);
  if (!parsed) return null;
  const safeCutoff = isValidCutoffDay(cutoffDay) ? Number(cutoffDay) : 25;
  const currentKey = `${parsed.year}-${pad2(parsed.month)}`;

  if (safeCutoff === 1) return currentKey;
  return parsed.day >= safeCutoff ? shiftPeriodKey(currentKey, 1) : currentKey;
}

export function shiftPeriodKey(periodKey, deltaMonths) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(periodKey || ''));
  if (!match) return periodKey;
  const totalMonths = Number(match[1]) * 12 + (Number(match[2]) - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  return `${nextYear}-${pad2(nextMonth)}`;
}

export function getPeriodBounds(periodKey, cutoffDay = 25) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(periodKey || ''));
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const safeCutoff = isValidCutoffDay(cutoffDay) ? Number(cutoffDay) : 25;

  if (safeCutoff === 1) {
    const lastDay = new Date(year, month, 0).getDate();
    const startDate = `${year}-${pad2(month)}-01`;
    const endDate = `${year}-${pad2(month)}-${pad2(lastDay)}`;
    return {
      periodKey,
      startDate,
      endDate,
      label: `1–${lastDay} ${MONTHS_SHORT[month - 1]} ${year}`
    };
  }

  const prevKey = shiftPeriodKey(periodKey, -1);
  const [prevYear, prevMonth] = prevKey.split('-').map(Number);
  const startDate = `${prevYear}-${pad2(prevMonth)}-${pad2(safeCutoff)}`;
  const endDate = `${year}-${pad2(month)}-${pad2(safeCutoff - 1)}`;
  const yearSuffix = prevYear === year ? '' : ` ${prevYear}`;

  return {
    periodKey,
    startDate,
    endDate,
    label: `${safeCutoff} ${MONTHS_SHORT[prevMonth - 1]}${yearSuffix} – ${safeCutoff - 1} ${MONTHS_SHORT[month - 1]} ${year}`
  };
}
