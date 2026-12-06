import { HttpError } from './security.mjs';

export const HISTORY_TIMEZONE = 'America/Los_Angeles';
const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: HISTORY_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
export function pacificDate(now = new Date()) {
  const parts = Object.fromEntries(dateFormat.formatToParts(now).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function addDays(date, count) { return new Date(Date.parse(`${date}T00:00:00Z`) + count * 86400000).toISOString().slice(0, 10); }
function validDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= '1970-01-01' && date <= '9998-12-31' && Number.isFinite(Date.parse(`${date}T00:00:00Z`)) && addDays(date, 0) === date;
}
// Pacific midnight is UTC+8 in winter and UTC+7 in summer. Resolve against the
// actual timezone instead of assuming every local day is 24 hours long.
export function pacificMidnight(date) {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  for (const offset of [7, 8]) {
    const candidate = new Date(midnight + offset * 3600000);
    const hour = new Intl.DateTimeFormat('en-US', { timeZone: HISTORY_TIMEZONE, hour: '2-digit', hourCycle: 'h23' }).format(candidate);
    if (pacificDate(candidate) === date && hour === '00') return candidate.toISOString();
  }
  throw new HttpError(400, 'INVALID_FILTER', 'Choose a supported date.');
}

export function historyFilters(params, now = new Date()) {
  const untilDate = params.get('to') || pacificDate(now);
  if (!validDate(untilDate)) throw new HttpError(400, 'INVALID_FILTER', 'Choose valid dates.');
  const fromDate = params.get('from') || addDays(untilDate, -13);
  const pageText = params.get('page') || '1';
  const eventType = params.get('eventType') || '';
  const deliveryStatus = params.get('deliveryStatus') || '';
  const personId = params.get('personId') || '';
  if (!validDate(fromDate) || !validDate(untilDate) || fromDate > untilDate ||
      !/^[1-9]\d{0,5}$/.test(pageText) ||
      !['', 'check_in', 'check_out'].includes(eventType) ||
      !['', 'queued', 'retrying', 'accepted', 'blocked', 'disabled'].includes(deliveryStatus) ||
      (personId && !/^[a-zA-Z0-9_-]{1,64}$/.test(personId))) {
    throw new HttpError(400, 'INVALID_FILTER', 'Choose valid people, dates and filters.');
  }
  return {
    personId, eventType, deliveryStatus, page: Number(pageText),
    from: pacificMidnight(fromDate), until: pacificMidnight(addDays(untilDate, 1)),
    fromDate, toDate: untilDate, timeZone: HISTORY_TIMEZONE,
  };
}
