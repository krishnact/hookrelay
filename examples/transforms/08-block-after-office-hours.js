// @label: Defer Outside Office Hours
// @routerOnly: true
// @order: 80
// Holds events received outside configured office hours and delivers them
// when the next business hour starts (instead of dropping them).
// Uses Intl.DateTimeFormat so it works reliably with any IANA timezone
// and handles DST transitions without needing extra Day.js plugins.
const TIME_ZONE = 'America/New_York';
const START_HOUR = 9;  // 09:00 inclusive
const END_HOUR = 17;   // 17:00 exclusive
const WORK_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

function getLocalParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    weekday: map.weekday,
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

function localWallTimeToUtc(year, month, day, hour, minute) {
  const desiredUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = desiredUtc;
  // Two-pass adjustment guarantees exact wall-clock time across DST changes.
  for (let i = 0; i < 2; i++) {
    const p = getLocalParts(new Date(candidate));
    const representedUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    candidate += desiredUtc - representedUtc;
  }
  return new Date(candidate);
}

function nextOfficeHourStart(refDate) {
  const current = getLocalParts(refDate);
  let cursor = new Date(Date.UTC(current.year, current.month - 1, current.day));

  const isWorkDay = WORK_DAYS.includes(current.weekday);
  if (!(isWorkDay && current.hour < START_HOUR)) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  for (let i = 0; i < 7; i++) {
    const dayName = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      weekday: 'short',
    }).format(cursor);
    if (WORK_DAYS.includes(dayName)) {
      return localWallTimeToUtc(
        cursor.getUTCFullYear(),
        cursor.getUTCMonth() + 1,
        cursor.getUTCDate(),
        START_HOUR,
        0,
      );
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return refDate;
}

const eventTime = event.received_at ? new Date(event.received_at) : new Date();
const validDate = Number.isNaN(eventTime.getTime()) ? new Date() : eventTime;
const local = getLocalParts(validDate);
const isWorkDay = WORK_DAYS.includes(local.weekday);
const isWithinHours = local.hour >= START_HOUR && local.hour < END_HOUR;

if (isWorkDay && isWithinHours) {
  return { payload };
}

const deliverAt = nextOfficeHourStart(validDate);
const deferUntil = deliverAt.toISOString();

return {
  payload,
  headers: {
    ...headers,
    'x-deferred-until': deferUntil,
    'x-office-hours-tz': TIME_ZONE,
  },
  decisions: {
    defer_until: deferUntil,
  },
};
